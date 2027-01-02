import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import {
  computeVerificationSpecHash,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type RepositoryVerificationSpec,
  type VerificationCommandSpec,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPrHeadRefName,
  buildVerifiedRefName,
  cleanupThreadVerificationRefs,
  computeLiveWorktreeTreeHash,
  createIsolatedGitEnv,
  fetchRemoteBaseBranch,
  GitCheckpointService,
  GitHubPrService,
  GitWorktreeService,
  MERGE_PARENT_MARKER,
  prepareWorktreeBaseMerge,
  RepoSemaphorePool,
  stageCleanWorktreeTree,
  VerificationAdoptGateError,
} from "../src/git/index.js";
import {
  buildVerifyScopeRoot,
  cleanupStaleVerificationSandboxes,
  isOsSandboxAvailable,
  normalizeVerificationLogDigest,
  type RunVerificationOptions,
  runCommandsInVerificationSandbox,
  SandboxConfigurationError,
  VerificationRunner,
  validateSandboxWorkspaceSymlinks,
} from "../src/verification/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: createIsolatedGitEnv(),
  }).trim();
}

/**
 * On hosts without macOS `sandbox-exec`, `VerificationRunner` intentionally fails closed with
 * `awaiting_approval` (`os_sandbox_unavailable`). Re-run with an exact snapshot-bound approval
 * only when `os_sandbox_unavailable` is the sole approval reason so non-sandbox-isolation tests
 * keep exercising adopt/PR/delta gates on Linux CI without weakening production behavior.
 */
async function runWithLinuxSandboxApproval(
  runner: VerificationRunner,
  options: RunVerificationOptions,
  sandboxAvailable = isOsSandboxAvailable(options.osSandboxAvailableOverride),
) {
  let observedApprovalReason: string | null = null;
  const first = await runner.run({
    ...options,
    onApprovalRequired: async (info) => {
      observedApprovalReason = info.reason;
      await options.onApprovalRequired?.(info);
    },
  });
  if (
    !sandboxAvailable &&
    first.status === "awaiting_approval" &&
    first.sandboxMode === "human_approved_unsandboxed" &&
    first.mergedTreeHash &&
    observedApprovalReason === "os_sandbox_unavailable"
  ) {
    return runner.run({
      ...options,
      checkpointRef: first.checkpointRef,
      captureManualCheckpointIfChanged: false,
      humanApproved: true,
      approvedSnapshot: {
        mergedTreeHash: first.mergedTreeHash,
        baseSha: first.baseSha,
        specHash: options.spec.specHash,
        sandboxMode: "human_approved_unsandboxed",
        requestedScope: first.requestedScope,
        reasons: "os_sandbox_unavailable",
      },
    });
  }
  return first;
}

function createRepoWithBareRemote(initialFiles: Record<string, string> = {}): {
  repoPath: string;
  bareRemotePath: string;
  baseSha: string;
} {
  const bareRemotePath = makeTempDir("anyprojects-p7-remote-");
  runGitSync(bareRemotePath, ["init", "--bare", "-b", "main"]);

  const repoPath = makeTempDir("anyprojects-p7-repo-");
  runGitSync(repoPath, ["init", "-b", "main"]);
  runGitSync(repoPath, ["config", "user.name", "AnyProjects Test"]);
  runGitSync(repoPath, ["config", "user.email", "test@anyprojects.local"]);

  writeFileSync(join(repoPath, "app.ts"), "export const value = 1;\n");
  for (const [relPath, content] of Object.entries(initialFiles)) {
    const abs = join(repoPath, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }

  runGitSync(repoPath, ["add", "."]);
  runGitSync(repoPath, ["commit", "-m", "initial commit"]);
  runGitSync(repoPath, ["remote", "add", "origin", bareRemotePath]);
  runGitSync(repoPath, ["push", "-u", "origin", "main"]);

  const baseSha = runGitSync(repoPath, ["rev-parse", "HEAD"]);
  return { repoPath, bareRemotePath, baseSha };
}

function makeSpec(
  repoId: string,
  commands: readonly VerificationCommandSpec[],
): RepositoryVerificationSpec {
  const base = {
    commands,
    surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
    testGlobs: DEFAULT_TEST_FILE_GLOBS,
  };
  return {
    repoId,
    projectId: "proj-1",
    ...base,
    specHash: computeVerificationSpecHash(base),
    updatedAt: 1_700_000_000_000,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 7 Git Verification, Adopt/PR Gates, and OS Sandbox Runner", () => {
  it("チェックポイントの保持指定は対象 Worker に限り、他の検証 ref には適用しない", async () => {
    const { repoPath, baseSha } = createRepoWithBareRemote();
    const prefix = "refs/anyprojects/checkpoints/w/";
    const latest = `${prefix}latest`;
    const archive = `${prefix}archive-1`;
    const old = `${prefix}old`;
    const other = "refs/anyprojects/checkpoints/w2/old";
    const verified = buildVerifiedRefName("w", "run");
    for (const ref of [old, latest, archive, other, verified])
      runGitSync(repoPath, ["update-ref", ref, baseSha]);
    const options = { repoPath, threadId: "w", includeCheckpoints: true };
    const result = await cleanupThreadVerificationRefs({
      ...options,
      keepCheckpointRefs: [archive, latest, verified],
    });
    expect(result.deletedRefs.toSorted()).toEqual([old, verified]);
    expect((await cleanupThreadVerificationRefs(options)).deletedRefs.toSorted()).toEqual([
      archive,
      latest,
    ]);
    expect((await cleanupThreadVerificationRefs(options)).deletedRefs).toEqual([]);
    expect(runGitSync(repoPath, ["rev-parse", other])).toBe(baseSha);
  });

  it("gc.auto=0 で閾値に達した時だけ圧縮し、直近の未参照オブジェクトとクールダウンを守る", async () => {
    const { repoPath } = createRepoWithBareRemote();
    const git = (...args: string[]) => runGitSync(repoPath, args);
    git("config", "gc.auto", "0");
    const loose = () => Number.parseInt(git("count-objects"), 10);
    const orphan = (name: string) => {
      writeFileSync(join(repoPath, name), name);
      const oid = git("hash-object", "-w", name);
      return join(repoPath, ".git", "objects", oid.slice(0, 2), oid.slice(2));
    };
    const recent = orphan("recent");
    const old = orphan("old");
    const expired = new Date(Date.now() - 21 * 86400000);
    utimesSync(old, expired, expired);
    const cleanup = (looseObjectThreshold: number, idle = true, repoId = "repo") =>
      cleanupThreadVerificationRefs({
        repoPath,
        repoId,
        threadId: "w",
        includeCheckpoints: true,
        maintenance: { isIdle: () => idle, looseObjectThreshold },
      });
    const before = loose();
    await cleanup(before + 1);
    await cleanup(before, false);
    git("config", "gc.auto", "6700");
    await cleanup(before);
    expect(loose()).toBe(before);
    git("config", "gc.auto", "0");
    await cleanup(before);
    expect(loose()).toBe(1);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(git("count-objects", "-v")).toMatch(/in-pack: [1-9]/);
    git("commit", "--allow-empty", "-m", "次のコミット");
    const after = loose();
    expect(after).toBeGreaterThan(1);
    await cleanup(1, true, "alias");
    expect(loose()).toBe(after);
  });

  it("computes live tree hash with setup-artifact exclusion and captures manual checkpoint only on change", async () => {
    const { repoPath } = createRepoWithBareRemote();
    const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-manual",
      slug: "manual",
      baseBranch: "main",
      setupScript: "mkdir -p .setup && echo generated > .setup/cache.txt",
    });

    const cp1 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-manual",
      turnId: "turn-1",
    });

    const liveSame = await computeLiveWorktreeTreeHash({
      worktreePath: wt.worktreePath,
      repoId: "repo-1",
      semaphores,
    });
    expect(liveSame).toBe(cp1.treeSha);

    const stagedSame = await stageCleanWorktreeTree({
      worktreePath: wt.worktreePath,
      repoId: "repo-1",
      semaphores,
    });
    expect(stagedSame.treeSha).toBe(cp1.treeSha);

    // Unchanged live tree must NOT create a manual checkpoint
    const manualUnchanged = await checkpoints.captureManualCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-manual",
      runId: "run-unchanged",
      latestCheckpointRef: cp1.refName,
    });
    expect(manualUnchanged.ok).toBe(true);
    if (manualUnchanged.ok) {
      expect(manualUnchanged.captured).toBe(false);
      expect(manualUnchanged.checkpointRef).toBe(cp1.refName);
    }

    // Manual edit in worktree -> captures refs/anyprojects/checkpoints/<threadId>/manual-<runId>
    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 42;\n");
    const manualChanged = await checkpoints.captureManualCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-manual",
      runId: "run-edited",
      latestCheckpointRef: cp1.refName,
    });
    expect(manualChanged.ok).toBe(true);
    if (manualChanged.ok) {
      expect(manualChanged.captured).toBe(true);
      expect(manualChanged.checkpointRef).toBe(
        "refs/anyprojects/checkpoints/th-manual/manual-run-edited",
      );
      expect(manualChanged.treeSha).not.toBe(cp1.treeSha);
      // Setup artifact remains excluded from manual checkpoint tree
      expect(() =>
        runGitSync(repoPath, ["cat-file", "-e", `${manualChanged.checkpointRef}:.setup/cache.txt`]),
      ).toThrow();
    }
  });

  it("handles 2-parent conflict resolution: blocks unresolved markers, finalizes 2-parent checkpoint when clean, and resets real index", async () => {
    const { repoPath } = createRepoWithBareRemote({
      "shared.txt": "line-1\nbase-line\nline-3\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-conflict",
      slug: "conflict",
      baseBranch: "main",
      setupScript: "echo setup-artifact > setup-only.txt",
    });

    // Worker modifies shared.txt (uncommitted)
    writeFileSync(join(wt.worktreePath, "shared.txt"), "line-1\nworker-edit\nline-3\n");
    const cp1 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-conflict",
      turnId: "turn-1",
    });

    // Base branch advances with conflicting change to shared.txt
    writeFileSync(join(repoPath, "shared.txt"), "line-1\nbase-conflict\nline-3\n");
    runGitSync(repoPath, ["add", "shared.txt"]);
    runGitSync(repoPath, ["commit", "-m", "advance base"]);
    const newBaseSha = runGitSync(repoPath, ["rev-parse", "HEAD"]);

    // Worker adds another uncommitted edit before merge prep
    writeFileSync(join(wt.worktreePath, "worker-extra.txt"), "kept\n");

    const prep = await prepareWorktreeBaseMerge({
      repoId: "repo-1",
      repoPath,
      worktreePath: wt.worktreePath,
      threadId: "th-conflict",
      newBaseSha,
      latestCheckpointRef: cp1.refName,
      checkpointTurnId: "pre-merge-1",
      semaphores,
    });
    expect(prep.ok).toBe(true);
    expect(prep.capturedNewCheckpoint).toBe(true);
    expect(prep.hasConflicts).toBe(true);
    expect(prep.conflictedPaths).toEqual(["shared.txt"]);

    const wtGitDir = runGitSync(wt.worktreePath, ["rev-parse", "--git-dir"]);
    expect(readFileSync(join(wtGitDir, MERGE_PARENT_MARKER), "utf8").trim()).toBe(newBaseSha);
    expect(existsSync(join(wtGitDir, "MERGE_HEAD"))).toBe(true);
    expect(readFileSync(join(wt.worktreePath, "worker-extra.txt"), "utf8")).toBe("kept\n");

    // Checkpoint while conflict markers still exist MUST fail without deleting MERGE_HEAD
    const blocked = await checkpoints.createCheckpointChecked({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-conflict",
      turnId: "turn-resolve-1",
    });
    expect(blocked).toEqual({
      ok: false,
      reason: "merge_conflict_unresolved",
      conflictedPaths: ["shared.txt"],
    });
    expect(existsSync(join(wtGitDir, "MERGE_HEAD"))).toBe(true);
    expect(existsSync(join(wtGitDir, MERGE_PARENT_MARKER))).toBe(true);

    // Resolve conflict markers on disk WITHOUT running `git add`
    writeFileSync(join(wt.worktreePath, "shared.txt"), "line-1\nresolved-together\nline-3\n");

    const resolved = await checkpoints.createCheckpointChecked({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-conflict",
      turnId: "turn-resolve-2",
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.secondParentSha).toBe(newBaseSha);
      const parents = runGitSync(repoPath, ["rev-list", "--parents", "-n", "1", resolved.commitSha])
        .split(/\s+/)
        .slice(1);
      expect(parents).toEqual([prep.checkpointCommitSha, newBaseSha]);
      // MERGE_HEAD and anyprojects-merge-parent cleaned; branch HEAD advanced; real index has 0 unmerged stages
      expect(existsSync(join(wtGitDir, "MERGE_HEAD"))).toBe(false);
      expect(existsSync(join(wtGitDir, MERGE_PARENT_MARKER))).toBe(false);
      expect(runGitSync(wt.worktreePath, ["rev-parse", "HEAD"])).toBe(resolved.commitSha);
      expect(runGitSync(wt.worktreePath, ["ls-files", "--unmerged"])).toBe("");
      // Setup artifact remains untracked / excluded from 2-parent checkpoint tree
      expect(() =>
        runGitSync(repoPath, ["cat-file", "-e", `${resolved.refName}:setup-only.txt`]),
      ).toThrow();
    }
  });

  it("enforces all 5 §2.4 gate conditions in adoptWorktreeBranch and cleans verified/pr-heads refs", async () => {
    const { repoPath, baseSha } = createRepoWithBareRemote();
    const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
    const dataDir = makeTempDir("anyprojects-p7-data-");
    const verifyRoot = makeTempDir("anyprojects-p7-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-adopt",
      slug: "adopt",
      baseBranch: "main",
    });

    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 99;\n");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-adopt",
      turnId: "turn-1",
    });

    const spec = makeSpec("repo-1", [
      {
        id: "check",
        label: "node check",
        executable: process.execPath,
        args: ["-e", "const fs = require('fs'); if (!fs.existsSync('app.ts')) process.exit(1);"],
        stages: ["contract", "implement"],
      },
    ]);

    const runner = new VerificationRunner({ semaphores, checkpoints });
    const partialRun = await runWithLinuxSandboxApproval(runner, {
      runId: "run-partial",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-adopt",
      worktreePath: wt.worktreePath,
      checkpointRef: cp.refName,
      baseBranch: "main",
      spec,
      requestedScope: "contract_partial",
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(partialRun.status).toBe("passed");
    expect(partialRun.adoptable).toBe(false);

    // Gate rejects contract_partial run
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        verificationSpec: spec,
        verificationRun: partialRun,
      }),
    ).rejects.toMatchObject({ code: "NOT_ADOPTABLE" });

    const fullRun = await runWithLinuxSandboxApproval(runner, {
      runId: "run-full",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-adopt",
      worktreePath: wt.worktreePath,
      checkpointRef: cp.refName,
      baseBranch: "main",
      spec,
      requestedScope: "full_adoptable",
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(fullRun.status).toBe("passed");
    expect(fullRun.adoptable).toBe(true);
    expect(fullRun.baseSha).toBe(baseSha);
    expect(runGitSync(repoPath, ["rev-parse", buildVerifiedRefName("th-adopt", "run-full")])).toBe(
      fullRun.verifiedCommitSha,
    );

    // Gate rejects STALE_SPEC
    const changedSpec = makeSpec("repo-1", [
      ...spec.commands,
      {
        id: "extra",
        label: "extra",
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
    ]);
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        verificationSpec: changedSpec,
        verificationRun: fullRun,
      }),
    ).rejects.toMatchObject({ code: "STALE_SPEC" });

    // Gate rejects STALE_HEAD_TREE when worktree is edited after verification
    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 100;\n");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        verificationSpec: spec,
        verificationRun: fullRun,
      }),
    ).rejects.toMatchObject({ code: "STALE_HEAD_TREE" });

    // Restore worktree to verified headTreeHash
    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 99;\n");

    // Gate rejects LOCKED_TESTS_TOUCHED
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        verificationSpec: spec,
        verificationRun: {
          ...fullRun,
          testDelta: { ...fullRun.testDelta, upstreamLockedTestsTouched: true },
        },
      }),
    ).rejects.toMatchObject({ code: "LOCKED_TESTS_TOUCHED" });

    // Successful adoption commits run.mergedTreeHash and updates checked-out main worktree
    const adoptRes = await worktrees.adoptWorktreeBranch({
      adoptionId: "adopt-1",
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: wt.branchName,
      winnerCheckpointRef: cp.refName,
      worktreePath: wt.worktreePath,
      verificationSpec: spec,
      verificationRun: fullRun,
    });
    expect(runGitSync(repoPath, ["rev-parse", `${adoptRes.adoptedCommit}^{tree}`])).toBe(
      fullRun.mergedTreeHash,
    );
    expect(adoptRes.verificationRunId).toBe(fullRun.id);
    expect(readFileSync(join(repoPath, "app.ts"), "utf8")).toBe("export const value = 99;\n");

    // Idempotent retry with same adoptionId succeeds even though main advanced
    const retryRes = await worktrees.adoptWorktreeBranch({
      adoptionId: "adopt-1",
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: wt.branchName,
      winnerCheckpointRef: cp.refName,
      worktreePath: wt.worktreePath,
      verificationSpec: spec,
      verificationRun: fullRun,
    });
    expect(retryRes.adoptedCommit).toBe(adoptRes.adoptedCommit);
    expect(retryRes.verificationRunId).toBe(fullRun.id);

    // Gate rejects STALE_BASE for a new adoptionId after main moved
    await expect(
      worktrees.adoptWorktreeBranch({
        adoptionId: "adopt-2",
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        verificationSpec: spec,
        verificationRun: fullRun,
      }),
    ).rejects.toThrow(VerificationAdoptGateError);

    // Ref cleanup helper removes verified/* and pr-heads/<threadId>
    runGitSync(repoPath, ["update-ref", buildPrHeadRefName("th-adopt"), cp.commitSha]);
    const cleanupRes = await cleanupThreadVerificationRefs({
      repoPath,
      repoId: "repo-1",
      threadId: "th-adopt",
      semaphores,
    });
    expect(cleanupRes.deletedRefs).toContain(buildVerifiedRefName("th-adopt", "run-full"));
    expect(cleanupRes.deletedRefs).toContain(buildVerifiedRefName("th-adopt", "run-partial"));
    expect(cleanupRes.deletedRefs).toContain(buildPrHeadRefName("th-adopt"));
  });

  it("enforces §2.4 PR gate without staging uncommitted files or moving local workerBranch, and skips gh pr create on updates", async () => {
    const { repoPath, bareRemotePath } = createRepoWithBareRemote();
    const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
    const dataDir = makeTempDir("anyprojects-p7-data-");
    const verifyRoot = makeTempDir("anyprojects-p7-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-pr",
      slug: "pr",
      baseBranch: "main",
    });

    // Leave edits uncommitted in worker worktree
    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 10;\n");
    const localBranchBefore = runGitSync(repoPath, ["rev-parse", `refs/heads/${wt.branchName}`]);
    const cp1 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-pr",
      turnId: "turn-1",
    });

    const spec = makeSpec("repo-1", [
      { id: "ok", label: "ok", executable: process.execPath, args: ["-e", "process.exit(0)"] },
    ]);
    const runner = new VerificationRunner({ semaphores, checkpoints });
    const run1 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-pr-1",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-pr",
      worktreePath: wt.worktreePath,
      checkpointRef: cp1.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(run1.status).toBe("passed");

    const ghCalls: string[][] = [];
    let openPrExists = false;
    const prService = new GitHubPrService({
      semaphores,
      runner: async (file, args, opts) => {
        if (file === "gh") {
          ghCalls.push([...args]);
          if (args[0] === "pr" && args[1] === "list") {
            return {
              stdout: openPrExists
                ? JSON.stringify([{ url: "https://github.com/org/repo/pull/77" }])
                : "[]",
              stderr: "",
              exitCode: 0,
            };
          }
          if (args[0] === "pr" && args[1] === "create") {
            openPrExists = true;
            return {
              stdout: "https://github.com/org/repo/pull/77",
              stderr: "",
              exitCode: 0,
            };
          }
        }
        const { defaultExecFileRunner } = await import("../src/git/pr.js");
        return defaultExecFileRunner(file, args, opts);
      },
    });

    const pr1 = await prService.createPullRequest({
      threadId: "th-pr",
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      baseBranch: "main",
      branchName: wt.branchName,
      title: "Verified PR #1",
      body: "Body 1",
      verificationSpec: spec,
      verificationRun: run1,
    });
    expect(pr1.prUrl).toBe("https://github.com/org/repo/pull/77");
    expect(pr1.committed).toBe(false);
    expect(pr1.updated).toBe(false);
    expect(ghCalls.filter((c) => c[0] === "pr" && c[1] === "create")).toHaveLength(1);
    // Local worker branch NEVER moved and uncommitted changes stayed unstaged
    expect(runGitSync(repoPath, ["rev-parse", `refs/heads/${wt.branchName}`])).toBe(
      localBranchBefore,
    );
    expect(runGitSync(wt.worktreePath, ["status", "--porcelain"])).toContain("M app.ts");
    const remoteSha1 = runGitSync(bareRemotePath, ["rev-parse", `refs/heads/${wt.branchName}`]);
    expect(remoteSha1).toBe(pr1.verifiedPrCommit);
    expect(runGitSync(repoPath, ["rev-parse", buildPrHeadRefName("th-pr")])).toBe(remoteSha1);

    // Edit again, re-verify, and update PR -> skips `gh pr create` and keeps fast-forward parent
    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 20;\n");
    const cp2 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-pr",
      turnId: "turn-2",
    });
    const run2 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-pr-2",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-pr",
      worktreePath: wt.worktreePath,
      checkpointRef: cp2.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(run2.status).toBe("passed");

    const pr2 = await prService.createPullRequest({
      threadId: "th-pr",
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      baseBranch: "main",
      branchName: wt.branchName,
      title: "Verified PR #2",
      body: "Body 2",
      verificationSpec: spec,
      verificationRun: run2,
    });
    expect(pr2.updated).toBe(true);
    expect(ghCalls.filter((c) => c[0] === "pr" && c[1] === "create")).toHaveLength(1);
    const remoteSha2 = runGitSync(bareRemotePath, ["rev-parse", `refs/heads/${wt.branchName}`]);
    expect(remoteSha2).toBe(pr2.verifiedPrCommit);
    const parents2 = runGitSync(bareRemotePath, ["rev-list", "--parents", "-n", "1", remoteSha2])
      .split(/\s+/)
      .slice(1);
    expect(parents2).toContain(remoteSha1);

    // Advance remote main independently -> gate rejects STALE_REMOTE_BASE until fetchRemoteBaseBranch + remote verification
    const peerRepo = makeTempDir("anyprojects-p7-peer-");
    runGitSync(peerRepo, ["clone", bareRemotePath, "."]);
    runGitSync(peerRepo, ["config", "user.name", "Peer"]);
    runGitSync(peerRepo, ["config", "user.email", "peer@anyprojects.local"]);
    writeFileSync(join(peerRepo, "upstream.txt"), "upstream change\n");
    runGitSync(peerRepo, ["add", "upstream.txt"]);
    runGitSync(peerRepo, ["commit", "-m", "upstream"]);
    runGitSync(peerRepo, ["push", "origin", "main"]);
    const remoteNewSha = runGitSync(bareRemotePath, ["rev-parse", "refs/heads/main"]);

    await expect(
      prService.createPullRequest({
        threadId: "th-pr",
        repoId: "repo-1",
        worktreePath: wt.worktreePath,
        baseBranch: "main",
        branchName: wt.branchName,
        title: "Stale remote",
        body: "Should fail",
        verificationSpec: spec,
        verificationRun: run2,
      }),
    ).rejects.toMatchObject({ code: "STALE_REMOTE_BASE" });

    const fetched = await fetchRemoteBaseBranch({
      repoId: "repo-1",
      repoPath,
      baseBranch: "main",
      semaphores,
    });
    expect(fetched.baseSha).toBe(remoteNewSha);

    const runRemote = await runWithLinuxSandboxApproval(runner, {
      runId: "run-pr-remote",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-pr",
      worktreePath: wt.worktreePath,
      checkpointRef: cp2.refName,
      baseBranch: "main",
      baseTarget: "remote",
      spec,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(runRemote.status).toBe("passed");
    expect(runRemote.baseSha).toBe(remoteNewSha);

    const pr3 = await prService.createPullRequest({
      threadId: "th-pr",
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      baseBranch: "main",
      branchName: wt.branchName,
      title: "Verified PR #3",
      body: "After remote fetch",
      verificationSpec: spec,
      verificationRun: runRemote,
      hasExistingOpenPr: true,
      existingPrUrl: "https://github.com/org/repo/pull/77",
    });
    expect(pr3.updated).toBe(true);
    expect(runGitSync(bareRemotePath, ["rev-parse", `refs/heads/${wt.branchName}`])).toBe(
      pr3.verifiedPrCommit,
    );
  });

  it("computes TestDeltaSummary (surface globs, multi-lang skip markers, 3-way locked tests) and gates approval before execution", async () => {
    const { repoPath } = createRepoWithBareRemote({
      "apps/web/package.json": '{"name":"web"}\n',
      "other.ts": "export const x = 1;\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
    const dataDir = makeTempDir("anyprojects-p7-data-");
    const verifyRoot = makeTempDir("anyprojects-p7-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    // Contract stage creates test file
    const wtContract = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-contract",
      slug: "contract",
      baseBranch: "main",
    });
    mkdirSync(join(wtContract.worktreePath, "tests"), { recursive: true });
    writeFileSync(
      join(wtContract.worktreePath, "tests", "feature.test.ts"),
      "it('works', () => {});\n",
    );
    const cpContract = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtContract.worktreePath,
      threadId: "th-contract",
      turnId: "turn-c",
    });

    // Implement stage branches from contract checkpoint
    const wtImpl = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-impl",
      slug: "impl",
      baseBranch: "main",
      fromCommit: cpContract.commitSha,
    });
    writeFileSync(join(wtImpl.worktreePath, "app.ts"), "export const value = 2;\n");
    writeFileSync(
      join(wtImpl.worktreePath, "tests", "extra.test.py"),
      "@pytest.mark.skip\ndef test_extra():\n  pass\n",
    );
    const cpImplClean = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtImpl.worktreePath,
      threadId: "th-impl",
      turnId: "turn-i1",
    });

    // Advance base on unrelated file `other.ts` — 3-way merge-tree must NOT falsely flag locked test!
    writeFileSync(join(repoPath, "other.ts"), "export const x = 2;\n");
    runGitSync(repoPath, ["add", "other.ts"]);
    runGitSync(repoPath, ["commit", "-m", "unrelated base edit"]);

    const markerFile = join(verifyRoot, "should-not-run.txt");
    const spec = makeSpec("repo-1", [
      {
        id: "test",
        label: "test",
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
    ]);
    const runner = new VerificationRunner({ semaphores, checkpoints });

    const runClean = await runWithLinuxSandboxApproval(runner, {
      runId: "run-3way-clean",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplClean.refName,
      baseBranch: "main",
      spec,
      lockUpstreamTests: true,
      lockedTestPaths: ["tests/feature.test.ts"],
      contractCheckpointRef: cpContract.refName,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(runClean.status).toBe("passed");
    expect(runClean.testDelta.upstreamLockedTestsTouched).toBe(false);
    expect(runClean.testDelta.testFilesAdded).toBe(2);
    expect(runClean.testDelta.skipMarkersAdded).toBe(1);

    // Tamper with locked contract test -> immediately fails with locked_tests_touched
    writeFileSync(
      join(wtImpl.worktreePath, "tests", "feature.test.ts"),
      "it.skip('works', () => {});\n",
    );
    const cpImplTampered = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtImpl.worktreePath,
      threadId: "th-impl",
      turnId: "turn-i2",
    });
    const runTampered = await runner.run({
      runId: "run-3way-tampered",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplTampered.refName,
      baseBranch: "main",
      spec,
      lockUpstreamTests: true,
      lockedTestPaths: ["tests/feature.test.ts"],
      contractCheckpointRef: cpContract.refName,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(runTampered.status).toBe("failed");
    expect(runTampered.failureKind).toBe("locked_tests_touched");
    expect(runTampered.adoptable).toBe(false);
    expect(runTampered.testDelta.upstreamLockedTestsTouched).toBe(true);

    // Restore locked test, touch nested verification surface `apps/web/package.json` -> awaiting_approval before command execution
    writeFileSync(
      join(wtImpl.worktreePath, "tests", "feature.test.ts"),
      "it('works', () => {});\n",
    );
    writeFileSync(join(wtImpl.worktreePath, "apps/web/package.json"), '{"name":"web","v":2}\n');
    const cpSurface = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtImpl.worktreePath,
      threadId: "th-impl",
      turnId: "turn-surface",
    });

    const sideEffectSpec = makeSpec("repo-1", [
      {
        id: "side",
        label: "side-effect",
        executable: process.execPath,
        args: ["-e", `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')`],
      },
    ]);
    let approvalCalled = false;
    const runSurface = await runner.run({
      runId: "run-surface-approval",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpSurface.refName,
      baseBranch: "main",
      spec: sideEffectSpec,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      onApprovalRequired: () => {
        approvalCalled = true;
      },
    });
    expect(approvalCalled).toBe(true);
    expect(runSurface.status).toBe("awaiting_approval");
    expect(runSurface.testDelta.verificationSurfaceTouched).toBe(true);
    expect(runSurface.testDelta.touchedSurfacePaths).toEqual(["apps/web/package.json"]);
    expect(existsSync(markerFile)).toBe(false);

    // Untrusted, !osSandboxAvailable, and networkMode === "full" also gate on awaiting_approval
    const runUntrusted = await runner.run({
      runId: "run-untrusted",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplClean.refName,
      baseBranch: "main",
      spec: sideEffectSpec,
      trustLevel: "untrusted",
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(runUntrusted.status).toBe("awaiting_approval");

    const runNoSandbox = await runner.run({
      runId: "run-nosandbox",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplClean.refName,
      baseBranch: "main",
      spec: sideEffectSpec,
      osSandboxAvailableOverride: false,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(runNoSandbox.status).toBe("awaiting_approval");
    expect(runNoSandbox.sandboxMode).toBe("human_approved_unsandboxed");

    const fullNetSpec = makeSpec("repo-1", [
      {
        id: "net",
        label: "full net",
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        networkMode: "full",
      },
    ]);
    const runFullNet = await runner.run({
      runId: "run-fullnet",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplClean.refName,
      baseBranch: "main",
      spec: fullNetSpec,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(runFullNet.status).toBe("awaiting_approval");

    // Verify exact-reason snapshot-bound approval succeeds only for os_sandbox_unavailable alone
    const approvedNoSandbox = await runWithLinuxSandboxApproval(runner, {
      runId: "run-nosandbox-approved",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplClean.refName,
      baseBranch: "main",
      spec,
      osSandboxAvailableOverride: false,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(approvedNoSandbox.status).toBe("passed");
    expect(approvedNoSandbox.sandboxMode).toBe("human_approved_unsandboxed");

    const stillAwaitingFullNet = await runWithLinuxSandboxApproval(runner, {
      runId: "run-nosandbox-fullnet",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-impl",
      checkpointRef: cpImplClean.refName,
      baseBranch: "main",
      spec: fullNetSpec,
      osSandboxAvailableOverride: false,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
    });
    expect(stillAwaitingFullNet.status).toBe("awaiting_approval");
  });

  it.skipIf(!isOsSandboxAvailable())(
    "enforces macOS sandbox-exec isolation (dataDir/token deny, write isolation, daemonPorts block, env stripping), timeout, normalized logDigest, and symlink escape check",
    async () => {
      const { repoPath } = createRepoWithBareRemote();
      const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
      const dataDir = makeTempDir("anyprojects-p7-data-");
      const verifyRoot = makeTempDir("anyprojects-p7-verify-");
      const outsideDir = makeTempDir("anyprojects-p7-outside-");
      writeFileSync(join(dataDir, "local-ws.token"), "apl_super_secret_token");

      const semaphores = new RepoSemaphorePool();
      const checkpoints = new GitCheckpointService(semaphores);
      const worktrees = new GitWorktreeService({ semaphores });
      const wt = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-1",
        worktreesRoot,
        projectId: "proj-1",
        threadId: "th-sbx",
        slug: "sbx",
        baseBranch: "main",
      });
      const cp = await checkpoints.createCheckpoint({
        repoId: "repo-1",
        worktreePath: wt.worktreePath,
        threadId: "th-sbx",
        turnId: "turn-1",
      });

      const runner = new VerificationRunner({ semaphores, checkpoints });
      const tokenPath = join(dataDir, "local-ws.token");

      // 1. Reading <dataDir>/local-ws.token is blocked by sandbox-exec and classified as sandbox_policy_violation
      const readDataRun = await runner.run({
        runId: "run-sbx-data",
        projectId: "proj-1",
        repoId: "repo-1",
        repoPath,
        threadId: "th-sbx",
        checkpointRef: cp.refName,
        baseBranch: "main",
        spec: makeSpec("repo-1", [
          {
            id: "read-token",
            label: "read token",
            executable: process.execPath,
            args: ["-e", `require('fs').readFileSync(${JSON.stringify(tokenPath)})`],
          },
        ]),
        dataDir,
        verifyRoot,
        processScope: "sbx-scope",
      });
      expect(readDataRun.status).toBe("error");
      expect(readDataRun.errorKind).toBe("sandbox_policy_violation");

      // 2. Writing outside <sandboxDir> is blocked by sandbox-exec
      const outsideFile = join(outsideDir, "escaped.txt");
      const writeOutsideRun = await runner.run({
        runId: "run-sbx-write",
        projectId: "proj-1",
        repoId: "repo-1",
        repoPath,
        threadId: "th-sbx",
        checkpointRef: cp.refName,
        baseBranch: "main",
        spec: makeSpec("repo-1", [
          {
            id: "write-out",
            label: "write out",
            executable: process.execPath,
            args: ["-e", `require('fs').writeFileSync(${JSON.stringify(outsideFile)}, 'nope')`],
          },
        ]),
        dataDir,
        verifyRoot,
        processScope: "sbx-scope",
      });
      expect(writeOutsideRun.status).toBe("error");
      expect(writeOutsideRun.errorKind).toBe("sandbox_policy_violation");
      expect(existsSync(outsideFile)).toBe(false);

      // 3. Loopback mode denies daemonPorts while allowing ephemeral localhost server, and strips secrets
      const daemonSrv = createServer((sock) => {
        sock.on("error", () => undefined);
        sock.end("daemon");
      });
      const testSrv = createServer((sock) => {
        sock.on("error", () => undefined);
        sock.end("test-ok");
      });
      await new Promise<void>((res) => daemonSrv.listen(0, "127.0.0.1", () => res()));
      await new Promise<void>((res) => testSrv.listen(0, "127.0.0.1", () => res()));
      const daemonPort = (daemonSrv.address() as { port: number }).port;
      const testPort = (testSrv.address() as { port: number }).port;

      try {
        let capturedLog = "";
        const envAndLoopbackRun = await runner.run({
          runId: "run-sbx-loopback",
          projectId: "proj-1",
          repoId: "repo-1",
          repoPath,
          threadId: "th-sbx",
          checkpointRef: cp.refName,
          baseBranch: "main",
          daemonPorts: [daemonPort],
          onLogOutput: (buf) => {
            capturedLog = buf.toString("utf8");
            return null;
          },
          hostEnv: {
            ...process.env,
            ANYPROJECTS_CONTROL_SECRET: "secret-ctrl",
            ANTHROPIC_API_KEY: "sk-ant-secret",
            OPENAI_API_KEY: "sk-openai-secret",
            GH_TOKEN: "ghp_secret",
            SAFE_CUSTOM_VAR: "allowed-val",
          },
          spec: makeSpec("repo-1", [
            {
              id: "check-env-net",
              label: "check env & loopback",
              networkMode: "loopback",
              envAllowlist: ["SAFE_CUSTOM_VAR", "GH_TOKEN", "OPENAI_API_KEY"],
              executable: process.execPath,
              args: [
                "-e",
                `
              const assert = require('assert');
              const net = require('net');
              assert.strictEqual(process.env.ANYPROJECTS_CONTROL_SECRET, undefined);
              assert.strictEqual(process.env.ANTHROPIC_API_KEY, undefined);
              assert.strictEqual(process.env.OPENAI_API_KEY, undefined);
              assert.strictEqual(process.env.GH_TOKEN, undefined);
              assert.strictEqual(process.env.SAFE_CUSTOM_VAR, 'allowed-val');
              assert(process.env.HOME.endsWith('/.home'));
              assert(process.env.TMPDIR.endsWith('/.tmp'));
              const c1 = net.connect(${daemonPort}, '127.0.0.1');
              c1.on('connect', () => { console.error('daemon connected unexpectedly'); process.exit(2); });
              c1.on('error', () => {
                const c2 = net.connect(${testPort}, '127.0.0.1');
                c2.on('data', (d) => {
                  assert.strictEqual(d.toString(), 'test-ok');
                  c2.end(() => process.exit(0));
                });
                c2.on('error', (e) => { console.error(e); process.exit(3); });
              });
              `,
              ],
            },
          ]),
          dataDir,
          verifyRoot,
          processScope: "sbx-scope",
        });
        if (envAndLoopbackRun.status !== "passed") {
          throw new Error(
            `Unexpected status=${envAndLoopbackRun.status} exitCode=${envAndLoopbackRun.exitCode} errorKind=${envAndLoopbackRun.errorKind} log=${capturedLog}`,
          );
        }
        expect(envAndLoopbackRun.status).toBe("passed");
        expect(envAndLoopbackRun.adoptable).toBe(true);

        // networkMode: "none" blocks loopback connection to testSrv too
        const noneNetRun = await runner.run({
          runId: "run-sbx-none",
          projectId: "proj-1",
          repoId: "repo-1",
          repoPath,
          threadId: "th-sbx",
          checkpointRef: cp.refName,
          baseBranch: "main",
          spec: makeSpec("repo-1", [
            {
              id: "check-none-net",
              label: "check none net",
              networkMode: "none",
              executable: process.execPath,
              args: [
                "-e",
                `
              const net = require('net');
              const c = net.connect(${testPort}, '127.0.0.1');
              c.on('connect', () => process.exit(0));
              c.on('error', (e) => { console.error(e.message); process.exit(1); });
              `,
              ],
            },
          ]),
          dataDir,
          verifyRoot,
          processScope: "sbx-scope",
        });
        expect(noneNetRun.status).toBe("error");
        expect(noneNetRun.errorKind).toBe("sandbox_policy_violation");
      } finally {
        daemonSrv.close();
        testSrv.close();
      }

      // 4. Timeout handling via process-shim
      const timeoutRun = await runner.run({
        runId: "run-sbx-timeout",
        projectId: "proj-1",
        repoId: "repo-1",
        repoPath,
        threadId: "th-sbx",
        checkpointRef: cp.refName,
        baseBranch: "main",
        spec: makeSpec("repo-1", [
          {
            id: "slow",
            label: "slow",
            executable: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            timeoutMs: 250,
          },
        ]),
        dataDir,
        verifyRoot,
        processScope: "sbx-scope",
      });
      expect(timeoutRun.status).toBe("failed");
      expect(timeoutRun.failureKind).toBe("timeout");
      expect(timeoutRun.failedCommandId).toBe("slow");

      // 5. Sandbox directory was cleaned up in finally
      const scopeRoot = buildVerifyScopeRoot(verifyRoot, "sbx-scope");
      expect(existsSync(join(scopeRoot, "run-sbx-timeout"))).toBe(false);

      // 6. Normalized logDigest masks timestamps, elapsed times, PIDs, and sandbox paths
      const d1 = normalizeVerificationLogDigest({
        exitCode: 1,
        failedCommandId: "test",
        sandboxPaths: ["/private/tmp/sbx-1"],
        logBuffer: Buffer.from(
          "2026-12-16T10:00:01.123Z pid=1111 failed in /private/tmp/sbx-1/a.ts after 123ms\n",
        ),
      });
      const d2 = normalizeVerificationLogDigest({
        exitCode: 1,
        failedCommandId: "test",
        sandboxPaths: ["/private/tmp/sbx-2"],
        logBuffer: Buffer.from(
          "2026-12-17T22:59:59Z pid=9999 failed in /private/tmp/sbx-2/a.ts after 987ms\n",
        ),
      });
      expect(d1).toBe(d2);

      // 7. Workspace symlink escape validation & stale sandbox cleanup
      const fakeSandbox = makeTempDir("anyprojects-p7-fakesbx-");
      const fakeWorkspace = join(fakeSandbox, "workspace");
      mkdirSync(join(fakeWorkspace, "node_modules"), { recursive: true });
      symlinkSync(outsideDir, join(fakeWorkspace, "node_modules", "escaped-pkg"));
      expect(() => validateSandboxWorkspaceSymlinks(fakeWorkspace, fakeSandbox)).toThrow(
        /escapes sandbox/,
      );

      const staleDir = join(scopeRoot, "stale-leftover-run");
      mkdirSync(staleDir, { recursive: true });
      const cleaned = await cleanupStaleVerificationSandboxes(scopeRoot);
      expect(cleaned).toContain(staleDir);
      expect(existsSync(staleDir)).toBe(false);
    },
  );

  it("handles merge-tree conflict (unmergeable), clean 2-parent base_advanced_failure sync, dirty base worktree rejection, and unconfigured adopt", async () => {
    const { repoPath } = createRepoWithBareRemote({
      "conflict.txt": "line-1\nbase-v1\nline-3\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p7-wts-");
    const dataDir = makeTempDir("anyprojects-p7-data-");
    const verifyRoot = makeTempDir("anyprojects-p7-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-edge",
      slug: "edge",
      baseBranch: "main",
    });
    writeFileSync(join(wt.worktreePath, "conflict.txt"), "line-1\nworker-v1\nline-3\n");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-edge",
      turnId: "turn-1",
    });

    // Base edits conflict.txt -> runner returns status: "unmergeable" without running commands
    writeFileSync(join(repoPath, "conflict.txt"), "line-1\nbase-v2\nline-3\n");
    runGitSync(repoPath, ["add", "conflict.txt"]);
    runGitSync(repoPath, ["commit", "-m", "conflict on main"]);
    const conflictBaseSha = runGitSync(repoPath, ["rev-parse", "HEAD"]);

    const runner = new VerificationRunner({ semaphores, checkpoints });
    const unmergeableRun = await runner.run({
      runId: "run-unmergeable",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-edge",
      checkpointRef: cp.refName,
      baseBranch: "main",
      spec: makeSpec("repo-1", [
        {
          id: "never",
          label: "never",
          executable: process.execPath,
          args: ["-e", "process.exit(0)"],
        },
      ]),
      dataDir,
      verifyRoot,
      processScope: "edge-scope",
    });
    expect(unmergeableRun.status).toBe("unmergeable");
    expect(unmergeableRun.conflictingFiles).toContain("conflict.txt");
    expect(unmergeableRun.executedCommandIds).toEqual([]);

    // Invalid newBaseSha throws infrastructure error in prepareWorktreeBaseMerge
    await expect(
      prepareWorktreeBaseMerge({
        repoId: "repo-1",
        repoPath,
        worktreePath: wt.worktreePath,
        threadId: "th-edge",
        newBaseSha: "0000000000000000000000000000000000000000",
        latestCheckpointRef: cp.refName,
        semaphores,
      }),
    ).rejects.toThrow(/Failed to resolve newBaseSha/);

    // Clean 2-parent merge prep (base_advanced_failure case: disjoint base commit)
    const wtClean = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-base-adv",
      slug: "base-adv",
      baseBranch: "main",
      fromCommit: conflictBaseSha,
    });
    writeFileSync(join(wtClean.worktreePath, "worker-only.txt"), "from worker\n");
    const cpClean = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtClean.worktreePath,
      threadId: "th-base-adv",
      turnId: "turn-1",
    });
    writeFileSync(join(repoPath, "base-only.txt"), "from base\n");
    runGitSync(repoPath, ["add", "base-only.txt"]);
    runGitSync(repoPath, ["commit", "-m", "disjoint base advance"]);
    const newCleanBaseSha = runGitSync(repoPath, ["rev-parse", "HEAD"]);

    const cleanPrep = await prepareWorktreeBaseMerge({
      repoId: "repo-1",
      repoPath,
      worktreePath: wtClean.worktreePath,
      threadId: "th-base-adv",
      newBaseSha: newCleanBaseSha,
      latestCheckpointRef: cpClean.refName,
      semaphores,
    });
    expect(cleanPrep.hasConflicts).toBe(false);
    const cleanResolved = await checkpoints.createCheckpointChecked({
      repoId: "repo-1",
      worktreePath: wtClean.worktreePath,
      threadId: "th-base-adv",
      turnId: "turn-2",
    });
    expect(cleanResolved.ok).toBe(true);
    if (cleanResolved.ok) {
      expect(cleanResolved.secondParentSha).toBe(newCleanBaseSha);
    }

    // Dirty baseBranch worktree blocks verified adoptWorktreeBranch
    const spec = makeSpec("repo-1", [
      { id: "ok", label: "ok", executable: process.execPath, args: ["-e", "process.exit(0)"] },
    ]);
    const verifiedRun = await runWithLinuxSandboxApproval(runner, {
      runId: "run-dirty-base",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-base-adv",
      checkpointRef: cleanResolved.ok ? cleanResolved.refName : cpClean.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "edge-scope",
    });
    expect(verifiedRun.status).toBe("passed");
    writeFileSync(join(repoPath, "dirty.txt"), "uncommitted on main\n");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wtClean.branchName,
        winnerCheckpointRef: verifiedRun.checkpointRef,
        worktreePath: wtClean.worktreePath,
        verificationSpec: spec,
        verificationRun: verifiedRun,
      }),
    ).rejects.toThrow(/uncommitted changes/);

    // Clean main and verify unconfigured spec (commands: []) keeps legacy adopt working without verificationRun
    rmSync(join(repoPath, "dirty.txt"));
    const unconfiguredSpec = makeSpec("repo-1", []);
    const unconfiguredAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: wtClean.branchName,
      winnerCheckpointRef: verifiedRun.checkpointRef,
      worktreePath: wtClean.worktreePath,
      verificationSpec: unconfiguredSpec,
      verificationRun: null,
    });
    expect(readFileSync(join(repoPath, "worker-only.txt"), "utf8")).toBe("from worker\n");
    expect(unconfiguredAdopt.adoptedCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(unconfiguredAdopt.verificationRunId).toBeUndefined();
  });

  it("cross-review regressions: merge markers/abort, untracked overwrite, symlink escape, runner scopes/approval snapshot, and UDS isolation", async () => {
    const { repoPath, bareRemotePath } = createRepoWithBareRemote({
      "notes.md": "Title\n=====\n\nBody\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p7-cr-wts-");
    const dataDir = makeTempDir("anyprojects-p7-cr-data-");
    const verifyRoot = makeTempDir("anyprojects-p7-cr-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });
    const runner = new VerificationRunner({ semaphores, checkpoints });

    // 1. Standalone Markdown `=======` does NOT falsely block a 2-parent merge checkpoint
    const wtMd = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-cr",
      worktreesRoot,
      projectId: "proj-cr",
      threadId: "th-md",
      slug: "md",
      baseBranch: "main",
    });
    writeFileSync(join(wtMd.worktreePath, "notes.md"), "Title\n=======\n\nWorker body\n");
    const cpMd = await checkpoints.createCheckpoint({
      repoId: "repo-cr",
      worktreePath: wtMd.worktreePath,
      threadId: "th-md",
      turnId: "t1",
    });
    writeFileSync(join(repoPath, "base-md.txt"), "base change\n");
    runGitSync(repoPath, ["add", "base-md.txt"]);
    runGitSync(repoPath, ["commit", "-m", "base md"]);
    const baseAfterMd = runGitSync(repoPath, ["rev-parse", "HEAD"]);
    const prepMd = await prepareWorktreeBaseMerge({
      repoId: "repo-cr",
      repoPath,
      worktreePath: wtMd.worktreePath,
      threadId: "th-md",
      newBaseSha: baseAfterMd,
      latestCheckpointRef: cpMd.refName,
      semaphores,
    });
    expect(prepMd.hasConflicts).toBe(false);
    const mdRes = await checkpoints.createCheckpointChecked({
      repoId: "repo-cr",
      worktreePath: wtMd.worktreePath,
      threadId: "th-md",
      turnId: "t2",
    });
    expect(mdRes.ok).toBe(true);

    // 2. Aborted merge with leftover MERGE_PARENT_MARKER is rejected (never fabricates 2nd parent)
    const wtAbort = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-cr",
      worktreesRoot,
      projectId: "proj-cr",
      threadId: "th-abort",
      slug: "abort",
      baseBranch: "main",
    });
    writeFileSync(join(wtAbort.worktreePath, "app.ts"), "export const value = 'worker';\n");
    const cpAbort = await checkpoints.createCheckpoint({
      repoId: "repo-cr",
      worktreePath: wtAbort.worktreePath,
      threadId: "th-abort",
      turnId: "t1",
    });
    writeFileSync(join(repoPath, "app.ts"), "export const value = 'base';\n");
    runGitSync(repoPath, ["add", "app.ts"]);
    runGitSync(repoPath, ["commit", "-m", "conflict base"]);
    const conflictSha = runGitSync(repoPath, ["rev-parse", "HEAD"]);
    const prepAbort = await prepareWorktreeBaseMerge({
      repoId: "repo-cr",
      repoPath,
      worktreePath: wtAbort.worktreePath,
      threadId: "th-abort",
      newBaseSha: conflictSha,
      latestCheckpointRef: cpAbort.refName,
      semaphores,
    });
    expect(prepAbort.hasConflicts).toBe(true);
    // Simulate user running `git merge --abort` (removes MERGE_HEAD while MERGE_PARENT_MARKER remains)
    runGitSync(wtAbort.worktreePath, ["merge", "--abort"]);
    const abortGitDir = resolvePath(
      wtAbort.worktreePath,
      runGitSync(wtAbort.worktreePath, ["rev-parse", "--git-dir"]),
    );
    expect(existsSync(join(abortGitDir, MERGE_PARENT_MARKER))).toBe(true);
    const abortCheck = await checkpoints.createCheckpointChecked({
      repoId: "repo-cr",
      worktreePath: wtAbort.worktreePath,
      threadId: "th-abort",
      turnId: "t2",
    });
    expect(abortCheck.ok).toBe(false);

    // 2b. prepareWorktreeBaseMerge clears stale aborted marker even after extra edits so sync_and_repair can recover
    writeFileSync(join(wtAbort.worktreePath, "app.ts"), "export const value = 'worker-retry';\n");
    const retryPrep = await prepareWorktreeBaseMerge({
      repoId: "repo-cr",
      repoPath,
      worktreePath: wtAbort.worktreePath,
      threadId: "th-abort",
      newBaseSha: conflictSha,
      latestCheckpointRef: cpAbort.refName,
      semaphores,
    });
    expect(retryPrep.ok).toBe(true);
    expect(retryPrep.hasConflicts).toBe(true);

    // 2c. Re-running prepareWorktreeBaseMerge while MERGE_HEAD is active with conflict markers
    //     keeps the active merge intact and returns hasConflicts=true instead of throwing
    const retryWhileActive = await prepareWorktreeBaseMerge({
      repoId: "repo-cr",
      repoPath,
      worktreePath: wtAbort.worktreePath,
      threadId: "th-abort",
      newBaseSha: conflictSha,
      latestCheckpointRef: cpAbort.refName,
      semaphores,
    });
    expect(retryWhileActive.ok).toBe(true);
    expect(retryWhileActive.hasConflicts).toBe(true);
    expect(retryWhileActive.baseSha).toBe(conflictSha);
    expect(retryWhileActive.conflictedPaths).toEqual(["app.ts"]);
    runGitSync(wtAbort.worktreePath, ["merge", "--abort"]);

    // 3. Stale MERGE_PARENT_MARKER already merged into HEAD is cleaned up (single-parent checkpoint)
    const headShaAbort = runGitSync(wtAbort.worktreePath, ["rev-parse", "HEAD"]);
    writeFileSync(join(abortGitDir, MERGE_PARENT_MARKER), `${headShaAbort}\n`);
    const staleMarkerCheck = await checkpoints.createCheckpointChecked({
      repoId: "repo-cr",
      worktreePath: wtAbort.worktreePath,
      threadId: "th-abort",
      turnId: "t3",
    });
    expect(staleMarkerCheck.ok).toBe(true);
    if (staleMarkerCheck.ok) {
      expect(staleMarkerCheck.secondParentSha).toBeUndefined();
      expect(
        runGitSync(wtAbort.worktreePath, [
          "rev-list",
          "--parents",
          "-n",
          "1",
          staleMarkerCheck.refName,
        ]).split(" "),
      ).toHaveLength(2);
    }
    expect(existsSync(join(abortGitDir, MERGE_PARENT_MARKER))).toBe(false);

    // 4. prepareWorktreeBaseMerge failing with exit != 0 without MERGE_HEAD throws (untracked setup-excluded overwrite)
    const wtUntracked = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-cr",
      worktreesRoot,
      projectId: "proj-cr",
      threadId: "th-untracked",
      slug: "untracked",
      baseBranch: "main",
      setupScript: "echo local-untracked > collide.txt",
    });
    writeFileSync(join(wtUntracked.worktreePath, "other.txt"), "w\n");
    const cpUntracked = await checkpoints.createCheckpoint({
      repoId: "repo-cr",
      worktreePath: wtUntracked.worktreePath,
      threadId: "th-untracked",
      turnId: "t1",
    });
    writeFileSync(join(repoPath, "collide.txt"), "from base\n");
    runGitSync(repoPath, ["add", "collide.txt"]);
    runGitSync(repoPath, ["commit", "-m", "add collide.txt"]);
    const collideSha = runGitSync(repoPath, ["rev-parse", "HEAD"]);
    await expect(
      prepareWorktreeBaseMerge({
        repoId: "repo-cr",
        repoPath,
        worktreePath: wtUntracked.worktreePath,
        threadId: "th-untracked",
        newBaseSha: collideSha,
        latestCheckpointRef: cpUntracked.refName,
        semaphores,
      }),
    ).rejects.toThrow(/aborted before creating MERGE_HEAD|failed|overwritten/);

    // 5. validateSandboxWorkspaceSymlinks catches escaping symlinks outside node_modules and dangling symlinks
    const symWs = makeTempDir("anyprojects-p7-sym-");
    mkdirSync(join(symWs, "src"), { recursive: true });
    symlinkSync("/etc/hosts", join(symWs, "src", "escape.txt"));
    expect(() => validateSandboxWorkspaceSymlinks(symWs, symWs)).toThrow();
    rmSync(join(symWs, "src", "escape.txt"));
    symlinkSync("/nonexistent-outside-target-12345", join(symWs, "src", "dangling.txt"));
    expect(() => validateSandboxWorkspaceSymlinks(symWs, symWs)).toThrow();

    // 6. Runner rejects contradictory planStage/requestedScope, 0-command stage, missing contractCheckpointRef, and mismatched approvedSnapshot
    const implOnlySpec = makeSpec("repo-cr", [
      {
        id: "impl-check",
        label: "impl-check",
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        stages: ["implement"],
        networkMode: "full",
      },
    ]);
    const badScope = await runner.run({
      runId: "run-bad-scope",
      projectId: "proj-cr",
      repoId: "repo-cr",
      repoPath,
      threadId: "th-untracked",
      checkpointRef: cpUntracked.refName,
      baseBranch: "main",
      spec: implOnlySpec,
      planStage: "contract",
      requestedScope: "full_adoptable",
      dataDir,
      verifyRoot,
      processScope: "cr-scope",
    });
    expect(badScope.status).toBe("error");
    expect(badScope.errorKind).toBe("invalid_verification_scope");

    const noCmds = await runner.run({
      runId: "run-no-cmds",
      projectId: "proj-cr",
      repoId: "repo-cr",
      repoPath,
      threadId: "th-untracked",
      checkpointRef: cpUntracked.refName,
      baseBranch: "main",
      spec: implOnlySpec,
      planStage: "contract",
      requestedScope: "contract_partial",
      dataDir,
      verifyRoot,
      processScope: "cr-scope",
    });
    expect(noCmds.status).toBe("error");
    expect(noCmds.errorKind).toBe("no_commands_for_stage");

    const missingContractCp = await runner.run({
      runId: "run-missing-contract-cp",
      projectId: "proj-cr",
      repoId: "repo-cr",
      repoPath,
      threadId: "th-untracked",
      checkpointRef: cpUntracked.refName,
      baseBranch: "main",
      spec: implOnlySpec,
      lockUpstreamTests: true,
      lockedTestPaths: ["tests/a.test.ts"],
      dataDir,
      verifyRoot,
      processScope: "cr-scope",
    });
    expect(missingContractCp.status).toBe("error");
    expect(missingContractCp.errorKind).toBe("missing_contract_checkpoint");

    // First run yields awaiting_approval (full network)
    const awaiting = await runner.run({
      runId: "run-await-snap",
      projectId: "proj-cr",
      repoId: "repo-cr",
      repoPath,
      threadId: "th-untracked",
      checkpointRef: cpUntracked.refName,
      baseBranch: "main",
      spec: implOnlySpec,
      dataDir,
      verifyRoot,
      processScope: "cr-scope",
    });
    expect(awaiting.status).toBe("awaiting_approval");

    // Re-run with mismatched mergedTreeHash stays awaiting_approval
    const mismatchSnap = await runner.run({
      runId: "run-mismatch-snap",
      projectId: "proj-cr",
      repoId: "repo-cr",
      repoPath,
      threadId: "th-untracked",
      checkpointRef: cpUntracked.refName,
      baseBranch: "main",
      spec: implOnlySpec,
      humanApproved: true,
      approvedSnapshot: {
        mergedTreeHash: "0000000000000000000000000000000000000000",
        specHash: implOnlySpec.specHash,
        sandboxMode: awaiting.sandboxMode ?? "os_sandbox",
        requestedScope: "full_adoptable",
      },
      dataDir,
      verifyRoot,
      processScope: "cr-scope",
    });
    expect(mismatchSnap.status).toBe("awaiting_approval");

    // 7. sandboxMode "os_sandbox" throws SandboxConfigurationError when OS sandbox is unavailable
    const headTreeSha = runGitSync(repoPath, ["rev-parse", "HEAD^{tree}"]);
    await expect(
      runCommandsInVerificationSandbox({
        runId: "run-sb-unavail",
        threadId: "th-untracked",
        repoPath,
        mergedTreeHash: headTreeSha,
        dataDir,
        verifyRoot,
        sandboxMode: "os_sandbox",
        osSandboxAvailable: false,
        daemonPorts: [],
        commands: [
          {
            id: "ok",
            label: "ok",
            executable: process.execPath,
            args: ["-e", "process.exit(0)"],
            networkMode: "none",
            stages: ["implement"],
            timeoutMs: 5_000,
          },
        ],
        processScope: "cr-scope",
      }),
    ).rejects.toThrow(SandboxConfigurationError);

    // 8. macOS sandbox-exec blocks connecting to blockedSocketPaths (UDS) even under loopback mode
    if (isOsSandboxAvailable()) {
      const sockDir = realpathSync(mkdtempSync("/tmp/ap7-uds-"));
      tempDirs.push(sockDir);
      const sockPath = join(sockDir, "control.sock");
      const server = createServer((conn) => conn.end("secret"));
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      try {
        const res = await runCommandsInVerificationSandbox({
          runId: "run-sb-uds",
          threadId: "th-untracked",
          repoPath,
          mergedTreeHash: headTreeSha,
          dataDir,
          verifyRoot,
          sandboxMode: "os_sandbox",
          daemonPorts: [],
          blockedSocketPaths: [sockPath],
          commands: [
            {
              id: "probe-uds",
              label: "probe-uds",
              executable: process.execPath,
              args: [
                "-e",
                `const net = require("node:net"); const s = net.connect(${JSON.stringify(sockPath)}, () => { console.log("CONNECTED"); process.exit(0); }); s.on("error", (e) => { console.error(e.code || e.message); process.exit(42); });`,
              ],
              networkMode: "loopback",
              stages: ["implement"],
              timeoutMs: 10_000,
            },
          ],
          processScope: "cr-scope",
        });
        expect(res.exitCode).toBe(42);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    // 9. branch.main.remote = "." is ignored and falls back to `origin`
    runGitSync(repoPath, ["push", "origin", "main"]);
    runGitSync(repoPath, ["config", "branch.main.remote", "."]);
    const fetched = await fetchRemoteBaseBranch({
      repoPath,
      repoId: "repo-cr",
      baseBranch: "main",
      semaphores,
    });
    expect(fetched.remote).toBe("origin");
    expect(fetched.baseSha).toBe(runGitSync(bareRemotePath, ["rev-parse", "refs/heads/main"]));
  }, 30_000);
});
