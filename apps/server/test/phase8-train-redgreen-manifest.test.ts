import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeVerificationSpecHash,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type IntegrationTrain,
  type RepositoryVerificationSpec,
  type VerificationCommandSpec,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTrainPrHeadRefName,
  buildTrainRefName,
  buildTrainRemoteBranchName,
  type CommandRunner,
  computeLiveWorkspaceManifest,
  createIsolatedGitEnv,
  createLinkedPullRequests,
  defaultExecFileRunner,
  GitCheckpointService,
  GitHubPrService,
  GitWorktreeService,
  IntegrationTrainService,
  RepoSemaphorePool,
  runWorkspaceManifestVerification,
  VerificationAdoptGateError,
} from "../src/git/index.js";
import {
  computeTestDeltaSummary,
  isOsSandboxAvailable,
  type RunVerificationOptions,
  VerificationRunner,
} from "../src/verification/index.js";
import { materializeMergedTree } from "../src/verification/sandbox.js";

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

function createRepoWithBareRemote(initialFiles: Record<string, string> = {}): {
  repoPath: string;
  bareRemotePath: string;
  baseSha: string;
} {
  const bareRemotePath = makeTempDir("anyprojects-p8-remote-");
  runGitSync(bareRemotePath, ["init", "--bare", "-b", "main"]);

  const repoPath = makeTempDir("anyprojects-p8-repo-");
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

/**
 * Exact-reason `os_sandbox_unavailable` snapshot-bound approval helper so non-Darwin CI
 * runs execute cleanly without weakening production `isOsSandboxAvailable()`.
 */
async function runWithLinuxSandboxApproval(
  runner: VerificationRunner,
  options: RunVerificationOptions,
  sandboxAvailable = isOsSandboxAvailable(options.osSandboxAvailableOverride),
) {
  let observedReason: string | null = null;
  const first = await runner.run({
    ...options,
    onApprovalRequired: async (info) => {
      observedReason = info.reason;
      await options.onApprovalRequired?.(info);
    },
  });
  if (
    !sandboxAvailable &&
    first.status === "awaiting_approval" &&
    first.sandboxMode === "human_approved_unsandboxed" &&
    first.mergedTreeHash &&
    observedReason === "os_sandbox_unavailable"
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

async function verifyTrainWithLinuxSandboxApproval(
  trainService: IntegrationTrainService,
  input: Parameters<IntegrationTrainService["verifyIntegrationTrain"]>[0],
  sandboxAvailable = isOsSandboxAvailable(input.osSandboxAvailableOverride),
) {
  let observedReason: string | null = null;
  const first = await trainService.verifyIntegrationTrain({
    ...input,
    onApprovalRequired: async (info) => {
      observedReason = info.reason;
      await input.onApprovalRequired?.(info);
    },
  });
  if (
    !sandboxAvailable &&
    first.status === "awaiting_approval" &&
    first.combinedTreeHash &&
    observedReason === "os_sandbox_unavailable"
  ) {
    return trainService.verifyIntegrationTrain({
      ...input,
      humanApproved: true,
      approvedSnapshot: {
        mergedTreeHash: first.combinedTreeHash,
        baseSha: first.baseSha,
        specHash: input.spec.specHash,
        sandboxMode: "human_approved_unsandboxed",
        requestedScope: "full_adoptable",
        reasons: "os_sandbox_unavailable",
      },
    });
  }
  return first;
}

async function runWorkspaceWithLinuxSandboxApproval(
  options: Parameters<typeof runWorkspaceManifestVerification>[0],
  sandboxAvailable = isOsSandboxAvailable(options.osSandboxAvailableOverride),
) {
  let observedReason: string | null = null;
  const first = await runWorkspaceManifestVerification({
    ...options,
    onApprovalRequired: async (info) => {
      observedReason = info.reason;
      await options.onApprovalRequired?.(info);
    },
  });
  if (
    !sandboxAvailable &&
    first.status === "awaiting_approval" &&
    first.sandboxMode === "human_approved_unsandboxed" &&
    observedReason === "os_sandbox_unavailable"
  ) {
    return runWorkspaceManifestVerification({
      ...options,
      humanApproved: true,
      approvedSnapshot: {
        manifestSha256: first.manifestSha256,
        sandboxMode: "human_approved_unsandboxed",
        reasons: "os_sandbox_unavailable",
      },
    });
  }
  return first;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 8 Integration Train, Linked PRs, Red->Green Proof, and Non-Git Workspace Manifest", () => {
  it("populates sorted unique added/modified touchedTestPaths in TestDeltaSummary while excluding deleted tests", async () => {
    const { repoPath, baseSha } = createRepoWithBareRemote({
      "tests/deleted.test.ts": "export const d = true;\n",
      "tests/existing.test.ts": "export const e = 1;\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p8-wt-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-delta",
      slug: "delta",
      baseBranch: "main",
    });

    rmSync(join(wt.worktreePath, "tests/deleted.test.ts"));
    writeFileSync(join(wt.worktreePath, "tests/existing.test.ts"), "export const e = 2;\n");
    writeFileSync(join(wt.worktreePath, "tests/alpha.test.ts"), "export const a = 1;\n");
    writeFileSync(join(wt.worktreePath, "app.ts"), "export const value = 2;\n");

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      threadId: "th-delta",
      turnId: "t1",
    });

    const delta = await computeTestDeltaSummary({
      repoPath,
      repoId: "repo-1",
      baseSha,
      mergedTreeHash: cp.treeSha,
      semaphores,
    });
    expect(delta.ok).toBe(true);
    if (delta.ok) {
      expect(delta.testDelta.testFilesAdded).toBe(1);
      expect(delta.testDelta.testFilesModified).toBe(1);
      expect(delta.testDelta.testFilesDeleted).toBe(1);
      expect(delta.testDelta.touchedTestPaths).toEqual([
        "tests/alpha.test.ts",
        "tests/existing.test.ts",
      ]);
    }
  });

  it("AC-801: verifies IntegrationTrain multi-member fold, enforces gates on adopt & PR, preserves worker branches, and detects conflicts", async () => {
    const { repoPath, bareRemotePath, baseSha } = createRepoWithBareRemote({
      "shared.txt": "base\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p8-wt-");
    const dataDir = makeTempDir("anyprojects-p8-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });
    const runner = new VerificationRunner({ semaphores, checkpoints });

    // Contract parent shared by m1 and m2
    const wtContract = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-contract",
      slug: "contract",
      baseBranch: "main",
    });
    writeFileSync(join(wtContract.worktreePath, "contract.ts"), "export const contractV = 1;\n");
    const cpContract = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtContract.worktreePath,
      threadId: "th-contract",
      turnId: "tc",
    });

    const wt1 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-m1",
      slug: "m1",
      baseBranch: "main",
      fromCommit: cpContract.commitSha,
    });
    writeFileSync(join(wt1.worktreePath, "m1.ts"), "export const m1 = 10;\n");
    const cp1 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt1.worktreePath,
      threadId: "th-m1",
      turnId: "t1",
    });

    const wt2 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-m2",
      slug: "m2",
      baseBranch: "main",
      fromCommit: cpContract.commitSha,
    });
    writeFileSync(join(wt2.worktreePath, "contract.ts"), "export const contractV = 2;\n");
    writeFileSync(join(wt2.worktreePath, "m2.ts"), "export const m2 = 20;\n");
    const cp2 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt2.worktreePath,
      threadId: "th-m2",
      turnId: "t1",
    });

    const spec = makeSpec("repo-1", [
      {
        id: "combined-check",
        label: "combined check",
        executable: process.execPath,
        args: [
          "-e",
          "const fs = require('fs'); if (!fs.existsSync('contract.ts')) process.exit(1); if (!fs.existsSync('m1.ts') && !fs.existsSync('m2.ts')) process.exit(1);",
        ],
      },
    ]);

    const run1 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-m1",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-m1",
      worktreePath: wt1.worktreePath,
      checkpointRef: cp1.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });
    const run2 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-m2",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-m2",
      worktreePath: wt2.worktreePath,
      checkpointRef: cp2.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });
    expect(run1.adoptable).toBe(true);
    expect(run2.adoptable).toBe(true);

    const ghCalls: string[][] = [];
    let openTrainPrExists = false;
    let pushedTrainPrCommit = "";
    const ghRunner: CommandRunner = async (file, args, opts) => {
      if (file === "gh") {
        ghCalls.push([...args]);
        if (args[0] === "pr" && args[1] === "list") {
          return {
            stdout: openTrainPrExists
              ? JSON.stringify([
                  {
                    url: "https://github.com/org/repo/pull/501",
                    headRefOid: pushedTrainPrCommit,
                  },
                ])
              : "[]",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "pr" && args[1] === "create") {
          openTrainPrExists = true;
          return {
            stdout: "https://github.com/org/repo/pull/501",
            stderr: "",
            exitCode: 0,
          };
        }
      }
      if (file === "git" && args[0] === "push" && typeof args[2] === "string") {
        pushedTrainPrCommit = args[2].split(":")[0] ?? "";
      }
      return defaultExecFileRunner(file, args, opts);
    };

    const trainService = new IntegrationTrainService({
      semaphores,
      runner: ghRunner,
      now: () => 1_700_000_000_000,
    });

    const protectedMember = await trainService.verifyIntegrationTrain({
      trainId: "protected",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      baseBranch: "main",
      spec,
      members: [
        {
          threadId: "th-m1",
          checkpointRef: cp1.refName,
          worktreePath: join(dataDir, "secrets"),
          verificationRun: run1,
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });
    expect(protectedMember).toMatchObject({
      status: "error",
      errorKind: "protected_secret_path",
      detail: expect.stringContaining("control.key"),
    });

    const verified = await verifyTrainWithLinuxSandboxApproval(trainService, {
      trainId: "train-1",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      baseBranch: "main",
      spec,
      members: [
        {
          threadId: "th-m1",
          checkpointRef: cp1.refName,
          headTreeHash: cp1.treeSha,
          worktreePath: wt1.worktreePath,
          verificationRun: run1,
        },
        {
          threadId: "th-m2",
          checkpointRef: cp2.refName,
          headTreeHash: cp2.treeSha,
          worktreePath: wt2.worktreePath,
          verificationRun: run2,
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });

    expect(verified.status).toBe("passed");
    expect(verified.adoptable).toBe(true);
    expect(verified.baseSha).toBe(baseSha);
    expect(verified.combinedTreeHash).toMatch(/^[0-9a-f]{40}$/);
    expect(verified.verifiedCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(runGitSync(repoPath, ["cat-file", "-e", `${verified.combinedTreeHash}:m1.ts`])).toBe("");
    expect(runGitSync(repoPath, ["cat-file", "-e", `${verified.combinedTreeHash}:m2.ts`])).toBe("");
    expect(verified.verificationRun?.adoptable).toBe(true);
    expect(runGitSync(repoPath, ["rev-parse", buildTrainRefName("proj-1", "train-1")])).toBe(
      verified.verifiedCommitSha,
    );
    const trainParents = runGitSync(repoPath, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      verified.verifiedCommitSha as string,
    ])
      .split(/\s+/)
      .slice(1);
    expect(trainParents).toEqual([baseSha, cp1.commitSha, cp2.commitSha]);

    const trainRecord: IntegrationTrain = {
      id: "train-1",
      projectId: "proj-1",
      repoId: "repo-1",
      planId: null,
      targetNodeId: null,
      members: [
        { threadId: "th-m1", checkpointRef: cp1.refName, headTreeHash: cp1.treeSha },
        { threadId: "th-m2", checkpointRef: cp2.refName, headTreeHash: cp2.treeSha },
      ],
      baseRef: verified.baseRef,
      baseSha: verified.baseSha,
      combinedTreeHash: verified.combinedTreeHash,
      verifiedCommitSha: verified.verifiedCommitSha,
      verificationRunId: verified.verificationRun?.id ?? null,
      specHash: spec.specHash,
      adoptable: verified.adoptable,
      conflictingThreadId: null,
      conflictingFiles: [],
      prUrl: null,
      adoptedCommit: null,
      status: "passed",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };

    // Member live edit invalidates both PR and adopt until restored
    const m1LocalBranchBefore = runGitSync(repoPath, ["rev-parse", `refs/heads/${wt1.branchName}`]);
    const m2LocalBranchBefore = runGitSync(repoPath, ["rev-parse", `refs/heads/${wt2.branchName}`]);
    writeFileSync(join(wt1.worktreePath, "m1.ts"), "export const m1 = 999;\n");

    await expect(
      trainService.adoptIntegrationTrainMerge({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        train: trainRecord,
        members: [
          {
            threadId: "th-m1",
            checkpointRef: cp1.refName,
            headTreeHash: cp1.treeSha,
            worktreePath: wt1.worktreePath,
          },
          {
            threadId: "th-m2",
            checkpointRef: cp2.refName,
            headTreeHash: cp2.treeSha,
            worktreePath: wt2.worktreePath,
          },
        ],
        verificationSpec: spec,
      }),
    ).rejects.toMatchObject({ code: "STALE_HEAD_TREE" });

    await expect(
      trainService.createIntegrationTrainPullRequest({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        train: trainRecord,
        members: [
          {
            threadId: "th-m1",
            checkpointRef: cp1.refName,
            headTreeHash: cp1.treeSha,
            worktreePath: wt1.worktreePath,
          },
          {
            threadId: "th-m2",
            checkpointRef: cp2.refName,
            headTreeHash: cp2.treeSha,
            worktreePath: wt2.worktreePath,
          },
        ],
        verificationSpec: spec,
        title: "Train PR",
        body: "Combined changes",
      }),
    ).rejects.toMatchObject({ code: "STALE_HEAD_TREE" });

    // Restore m1.ts and create integrated PR without moving local worker branches
    writeFileSync(join(wt1.worktreePath, "m1.ts"), "export const m1 = 10;\n");

    const pr1 = await trainService.createIntegrationTrainPullRequest({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      train: trainRecord,
      members: [
        {
          threadId: "th-m1",
          checkpointRef: cp1.refName,
          headTreeHash: cp1.treeSha,
          worktreePath: wt1.worktreePath,
        },
        {
          threadId: "th-m2",
          checkpointRef: cp2.refName,
          headTreeHash: cp2.treeSha,
          worktreePath: wt2.worktreePath,
        },
      ],
      verificationSpec: spec,
      title: "Train PR",
      body: "Combined changes",
    });
    expect(pr1.prUrl).toBe("https://github.com/org/repo/pull/501");
    expect(pr1.branchName).toBe(buildTrainRemoteBranchName("train-1"));
    expect(pr1.updated).toBe(false);
    expect(runGitSync(repoPath, ["rev-parse", `refs/heads/${wt1.branchName}`])).toBe(
      m1LocalBranchBefore,
    );
    expect(runGitSync(repoPath, ["rev-parse", `refs/heads/${wt2.branchName}`])).toBe(
      m2LocalBranchBefore,
    );
    expect(runGitSync(repoPath, ["rev-parse", buildTrainPrHeadRefName("train-1")])).toBe(
      pr1.verifiedPrCommit,
    );
    expect(
      runGitSync(bareRemotePath, [
        "rev-parse",
        `refs/heads/${buildTrainRemoteBranchName("train-1")}`,
      ]),
    ).toBe(pr1.verifiedPrCommit);

    // Second PR call updates existing open PR without re-running `gh pr create`
    const pr2 = await trainService.createIntegrationTrainPullRequest({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      train: trainRecord,
      members: [
        {
          threadId: "th-m1",
          checkpointRef: cp1.refName,
          headTreeHash: cp1.treeSha,
          worktreePath: wt1.worktreePath,
        },
        {
          threadId: "th-m2",
          checkpointRef: cp2.refName,
          headTreeHash: cp2.treeSha,
          worktreePath: wt2.worktreePath,
        },
      ],
      verificationSpec: spec,
      title: "Train PR",
      body: "Combined changes",
    });
    expect(pr2.updated).toBe(true);
    expect(ghCalls.filter((c) => c[0] === "pr" && c[1] === "create")).toHaveLength(1);

    // Adopt train merge atomically into checked-out `main` with Write-Ahead receipt
    const adopted = await trainService.adoptIntegrationTrainMerge({
      adoptionId: "train-adopt-1",
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      train: trainRecord,
      members: [
        {
          threadId: "th-m1",
          checkpointRef: cp1.refName,
          headTreeHash: cp1.treeSha,
          worktreePath: wt1.worktreePath,
        },
        {
          threadId: "th-m2",
          checkpointRef: cp2.refName,
          headTreeHash: cp2.treeSha,
          worktreePath: wt2.worktreePath,
        },
      ],
      verificationSpec: spec,
    });
    expect(adopted.combinedTreeHash).toBe(verified.combinedTreeHash);
    expect(runGitSync(repoPath, ["rev-parse", `${adopted.adoptedCommit}^{tree}`])).toBe(
      verified.combinedTreeHash,
    );
    expect(readFileSync(join(repoPath, "m1.ts"), "utf8")).toBe("export const m1 = 10;\n");
    expect(readFileSync(join(repoPath, "m2.ts"), "utf8")).toBe("export const m2 = 20;\n");

    // Idempotent retry succeeds with same adoptionId even after main moved
    const retried = await trainService.adoptIntegrationTrainMerge({
      adoptionId: "train-adopt-1",
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      train: trainRecord,
      verificationSpec: spec,
    });
    expect(retried.adoptedCommit).toBe(adopted.adoptedCommit);

    // Conflict scenario: new members editing `shared.txt` differently -> status: "conflict"
    const newBase = runGitSync(repoPath, ["rev-parse", "HEAD"]);
    const wtc1 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-c1",
      slug: "c1",
      baseBranch: "main",
      fromCommit: newBase,
    });
    writeFileSync(join(wtc1.worktreePath, "shared.txt"), "c1 edit\n");
    const cpc1 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtc1.worktreePath,
      threadId: "th-c1",
      turnId: "t1",
    });

    const wtc2 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-c2",
      slug: "c2",
      baseBranch: "main",
      fromCommit: newBase,
    });
    writeFileSync(join(wtc2.worktreePath, "shared.txt"), "c2 conflicting edit\n");
    const cpc2 = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtc2.worktreePath,
      threadId: "th-c2",
      turnId: "t1",
    });

    const conflictSpec = makeSpec("repo-1", [
      { id: "ok", label: "ok", executable: process.execPath, args: ["-e", "process.exit(0)"] },
    ]);
    const rc1 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-c1",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-c1",
      worktreePath: wtc1.worktreePath,
      checkpointRef: cpc1.refName,
      baseBranch: "main",
      spec: conflictSpec,
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });
    const rc2 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-c2",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-c2",
      worktreePath: wtc2.worktreePath,
      checkpointRef: cpc2.refName,
      baseBranch: "main",
      spec: conflictSpec,
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });

    const conflictedTrain = await verifyTrainWithLinuxSandboxApproval(trainService, {
      trainId: "train-conflict",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      baseBranch: "main",
      spec: conflictSpec,
      members: [
        {
          threadId: "th-c1",
          checkpointRef: cpc1.refName,
          headTreeHash: cpc1.treeSha,
          worktreePath: wtc1.worktreePath,
          verificationRun: rc1,
        },
        {
          threadId: "th-c2",
          checkpointRef: cpc2.refName,
          headTreeHash: cpc2.treeSha,
          worktreePath: wtc2.worktreePath,
          verificationRun: rc2,
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "p8-train",
    });
    expect(conflictedTrain.status).toBe("conflict");
    expect(conflictedTrain.conflictingThreadId).toBe("th-c2");
    expect(conflictedTrain.conflictingFiles).toEqual(["shared.txt"]);
    expect(conflictedTrain.adoptable).toBe(false);
  }, 30_000);

  it("AC-802: createLinkedPullRequests fails closed in Phase 1 preflight before pushing any repo, and cross-links all sibling PR URLs", async () => {
    const repoA = createRepoWithBareRemote();
    const repoB = createRepoWithBareRemote();
    const worktreesRoot = makeTempDir("anyprojects-p8-linked-wt-");
    const dataDir = makeTempDir("anyprojects-p8-linked-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-linked-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });
    const runner = new VerificationRunner({ semaphores, checkpoints });

    const wtA = await worktrees.createWorktree({
      repoPath: repoA.repoPath,
      repoId: "repo-api",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-api",
      slug: "api",
      baseBranch: "main",
    });
    writeFileSync(join(wtA.worktreePath, "app.ts"), "export const api = 1;\n");
    const cpA = await checkpoints.createCheckpoint({
      repoId: "repo-api",
      worktreePath: wtA.worktreePath,
      threadId: "th-api",
      turnId: "t1",
    });

    const wtB = await worktrees.createWorktree({
      repoPath: repoB.repoPath,
      repoId: "repo-web",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-web",
      slug: "web",
      baseBranch: "main",
    });
    writeFileSync(join(wtB.worktreePath, "app.ts"), "export const web = 1;\n");
    const cpB = await checkpoints.createCheckpoint({
      repoId: "repo-web",
      worktreePath: wtB.worktreePath,
      threadId: "th-web",
      turnId: "t1",
    });

    const specA = makeSpec("repo-api", [
      { id: "ok", label: "ok", executable: process.execPath, args: ["-e", "process.exit(0)"] },
    ]);
    const specB = makeSpec("repo-web", [
      { id: "ok", label: "ok", executable: process.execPath, args: ["-e", "process.exit(0)"] },
    ]);

    const runA = await runWithLinuxSandboxApproval(runner, {
      runId: "run-api",
      projectId: "proj-1",
      repoId: "repo-api",
      repoPath: repoA.repoPath,
      threadId: "th-api",
      worktreePath: wtA.worktreePath,
      checkpointRef: cpA.refName,
      baseBranch: "main",
      spec: specA,
      dataDir,
      verifyRoot,
      processScope: "p8-linked",
    });
    const runB = await runWithLinuxSandboxApproval(runner, {
      runId: "run-web",
      projectId: "proj-1",
      repoId: "repo-web",
      repoPath: repoB.repoPath,
      threadId: "th-web",
      worktreePath: wtB.worktreePath,
      checkpointRef: cpB.refName,
      baseBranch: "main",
      spec: specB,
      dataDir,
      verifyRoot,
      processScope: "p8-linked",
    });

    const ghEdits: Array<{ url: string; body: string }> = [];
    const ghCreates: string[] = [];
    let prCounter = 0;

    const mockRunner: CommandRunner = async (file, args, opts) => {
      if (file === "gh") {
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "[]", stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "create") {
          prCounter += 1;
          const url = `https://github.com/org/${opts.cwd.includes("api") ? "api" : "web"}/pull/${100 + prCounter}`;
          ghCreates.push(url);
          return { stdout: url, stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "edit") {
          const url = args[2] ?? "";
          const bodyIdx = args.indexOf("--body");
          const body = bodyIdx >= 0 ? (args[bodyIdx + 1] ?? "") : "";
          ghEdits.push({ url, body });
          return { stdout: url, stderr: "", exitCode: 0 };
        }
      }
      return defaultExecFileRunner(file, args, opts);
    };

    // Dirty repo-web worktree after verification -> Phase 1 MUST reject BEFORE pushing repo-api!
    writeFileSync(join(wtB.worktreePath, "app.ts"), "export const web = 999;\n");

    await expect(
      createLinkedPullRequests({
        semaphores,
        runner: mockRunner,
        items: [
          {
            threadId: "th-api",
            repoId: "repo-api",
            worktreePath: wtA.worktreePath,
            baseBranch: "main",
            branchName: wtA.branchName,
            title: "API changes",
            body: "API summary",
            verificationSpec: specA,
            verificationRun: runA,
          },
          {
            threadId: "th-web",
            repoId: "repo-web",
            worktreePath: wtB.worktreePath,
            baseBranch: "main",
            branchName: wtB.branchName,
            title: "Web changes",
            body: "Web summary",
            verificationSpec: specB,
            verificationRun: runB,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_HEAD_TREE" });

    // Confirm ZERO branches were pushed to repoA bare remote and ZERO gh pr create calls fired
    expect(ghCreates).toHaveLength(0);
    expect(() =>
      runGitSync(repoA.bareRemotePath, ["rev-parse", `refs/heads/${wtA.branchName}`]),
    ).toThrow();

    // Restore repo-web worktree -> Phase 1 passes and Phase 2 creates both PRs + cross-links sibling URLs
    writeFileSync(join(wtB.worktreePath, "app.ts"), "export const web = 1;\n");

    let lastCreatedBody = "";
    const mockRunner2: CommandRunner = async (file, args, opts) => {
      if (file === "gh" && args[0] === "pr" && args[1] === "create") {
        const bodyIdx = args.indexOf("--body");
        if (bodyIdx >= 0) {
          lastCreatedBody = args[bodyIdx + 1] ?? "";
        }
      }
      return mockRunner(file, args, opts);
    };

    const linked = await createLinkedPullRequests({
      semaphores,
      runner: mockRunner2,
      items: [
        {
          threadId: "th-api",
          repoId: "repo-api",
          worktreePath: wtA.worktreePath,
          baseBranch: "main",
          branchName: wtA.branchName,
          title: "API changes",
          body: "API summary",
          verificationSpec: specA,
          verificationRun: runA,
        },
        {
          threadId: "th-web",
          repoId: "repo-web",
          worktreePath: wtB.worktreePath,
          baseBranch: "main",
          branchName: wtB.branchName,
          title: "Web changes",
          body: "Web summary",
          verificationSpec: specB,
          verificationRun: runB,
        },
      ],
    });

    const apiUrl = linked.prUrlsByRepoId["repo-api"];
    const webUrl = linked.prUrlsByRepoId["repo-web"];
    expect(apiUrl).toMatch(/\/pull\/101$/);
    expect(webUrl).toMatch(/\/pull\/102$/);
    expect(linked.results).toHaveLength(2);
    expect(ghEdits).toHaveLength(1);
    expect(ghEdits[0]?.url).toBe(apiUrl);
    expect(ghEdits[0]?.body).toContain("## Linked Pull Requests");
    expect(ghEdits[0]?.body).toContain(`- repo-web: ${webUrl}`);
    expect(lastCreatedBody).toContain("## Linked Pull Requests");
    expect(lastCreatedBody).toContain(`- repo-api: ${apiUrl}`);
  }, 30_000);

  it("AC-804 (Red->Green): enforces missing_repro_test_paths, red_passed_on_base, full Red->Green proof, and adopt/PR gates", async () => {
    const { repoPath, baseSha } = createRepoWithBareRemote({
      "buggy.js": "module.exports = { add: (a, b) => a - b };\n",
      "tests/add.test.js":
        "const { add } = require('../buggy.js'); if (add(2, 3) !== 5) process.exit(1);\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p8-rg-wt-");
    const dataDir = makeTempDir("anyprojects-p8-rg-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-rg-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });
    const runner = new VerificationRunner({ semaphores, checkpoints });
    const prService = new GitHubPrService({ semaphores });

    const spec = makeSpec("repo-1", [
      {
        id: "test",
        label: "run test",
        executable: process.execPath,
        args: ["tests/add.test.js"],
      },
      {
        id: "lint",
        label: "lint check",
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
      },
    ]);

    // Case 1: Only production file changed (no touched test paths) -> missing_repro_test_paths
    const wtNoTest = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-rg-notest",
      slug: "notest",
      baseBranch: "main",
    });
    writeFileSync(
      join(wtNoTest.worktreePath, "buggy.js"),
      "module.exports = { add: (a, b) => a + b };\n",
    );
    const cpNoTest = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtNoTest.worktreePath,
      threadId: "th-rg-notest",
      turnId: "t1",
    });
    const runNoTest = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-notest",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-notest",
      worktreePath: wtNoTest.worktreePath,
      checkpointRef: cpNoTest.refName,
      baseBranch: "main",
      spec,
      proofMode: "red_green",
      reproCommandIds: ["test"],
      dataDir,
      verifyRoot,
      processScope: "p8-rg",
    });
    expect(runNoTest.status).toBe("failed");
    expect(runNoTest.adoptable).toBe(false);
    expect(runNoTest.redGreenProof).toMatchObject({
      required: true,
      satisfied: false,
      failureReason: "missing_repro_test_paths",
      reproTestPaths: [],
    });

    // Gate rejects unsatisfied Red-Green proof in adopt & PR
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wtNoTest.branchName,
        winnerCheckpointRef: cpNoTest.refName,
        worktreePath: wtNoTest.worktreePath,
        verificationSpec: spec,
        verificationRun: runNoTest,
      }),
    ).rejects.toThrow(VerificationAdoptGateError);
    await expect(
      prService.createPullRequest({
        threadId: "th-rg-notest",
        repoId: "repo-1",
        worktreePath: wtNoTest.worktreePath,
        baseBranch: "main",
        branchName: wtNoTest.branchName,
        title: "Unsatisfied RG",
        body: "Should reject",
        verificationSpec: spec,
        verificationRun: runNoTest,
      }),
    ).rejects.toThrow(VerificationAdoptGateError);

    // Case 2: Added test passes even on buggy baseSha -> red_passed_on_base
    const wtPassOnBase = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-rg-passbase",
      slug: "passbase",
      baseBranch: "main",
    });
    writeFileSync(
      join(wtPassOnBase.worktreePath, "buggy.js"),
      "module.exports = { add: (a, b) => a + b };\n",
    );
    writeFileSync(
      join(wtPassOnBase.worktreePath, "tests/add.test.js"),
      "const { add } = require('../buggy.js'); if (typeof add !== 'function') process.exit(1);\n",
    );
    const cpPassOnBase = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtPassOnBase.worktreePath,
      threadId: "th-rg-passbase",
      turnId: "t1",
    });
    const runPassOnBase = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-passbase",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-passbase",
      worktreePath: wtPassOnBase.worktreePath,
      checkpointRef: cpPassOnBase.refName,
      baseBranch: "main",
      spec,
      proofMode: "red_green",
      reproCommandIds: ["test"],
      dataDir,
      verifyRoot,
      processScope: "p8-rg",
    });
    expect(runPassOnBase.status).toBe("failed");
    expect(runPassOnBase.adoptable).toBe(false);
    expect(runPassOnBase.redGreenProof).toMatchObject({
      required: true,
      satisfied: false,
      failureReason: "red_passed_on_base",
      redExitCode: 0,
    });

    // Case 3: Genuine Red->Green: repro test fails on base buggy.js (redExitCode !== 0) and passes on fixed mergedTreeHash
    const wtValid = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-rg-valid",
      slug: "valid",
      baseBranch: "main",
    });
    writeFileSync(
      join(wtValid.worktreePath, "buggy.js"),
      "module.exports = { add: (a, b) => a + b };\n",
    );
    writeFileSync(
      join(wtValid.worktreePath, "tests/add.test.js"),
      "const { add } = require('../buggy.js'); if (add(2, 3) !== 5 || add(10, 5) !== 15) process.exit(2);\n",
    );
    const cpValid = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtValid.worktreePath,
      threadId: "th-rg-valid",
      turnId: "t1",
    });

    const runValid = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-valid",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-valid",
      worktreePath: wtValid.worktreePath,
      checkpointRef: cpValid.refName,
      baseBranch: "main",
      spec,
      proofMode: "red_green",
      reproCommandIds: ["test"],
      dataDir,
      verifyRoot,
      processScope: "p8-rg",
    });
    expect(runValid.status).toBe("passed");
    expect(runValid.adoptable).toBe(true);
    expect(runValid.executedCommandIds).toEqual(["test", "lint"]);
    expect(runValid.redGreenProof).toMatchObject({
      required: true,
      satisfied: true,
      reproCommandIds: ["test"],
      reproTestPaths: ["tests/add.test.js"],
      baseSha,
      mergedTreeHash: runValid.mergedTreeHash,
      redExitCode: 2,
      greenExitCode: 0,
      failureReason: null,
    });
    expect(runValid.redGreenProof?.redTreeHash).toMatch(/^[0-9a-f]{40}$/);
    // Confirm redTreeHash kept buggy.js at baseSha while overlaying tests/add.test.js
    expect(
      runGitSync(repoPath, ["cat-file", "-p", `${runValid.redGreenProof?.redTreeHash}:buggy.js`]),
    ).toContain("a - b");

    // Partial reproCommandIds with a missing ID fails closed instead of silently filtering it out
    const runPartialMissingCmd = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-partial-missing",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-valid",
      worktreePath: wtValid.worktreePath,
      checkpointRef: cpValid.refName,
      baseBranch: "main",
      spec,
      proofMode: "red_green",
      reproCommandIds: ["test", "nonexistent-repro"],
      dataDir,
      verifyRoot,
      processScope: "p8-rg",
    });
    expect(runPartialMissingCmd.status).toBe("failed");
    expect(runPartialMissingCmd.errorKind).toBe("missing_repro_commands");
    expect(runPartialMissingCmd.redGreenProof?.failureReason).toBe(
      "missing_repro_commands:nonexistent-repro",
    );

    // Passing run with satisfied=false is still rejected by adopt & PR gates
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: wtValid.branchName,
        winnerCheckpointRef: cpValid.refName,
        worktreePath: wtValid.worktreePath,
        verificationSpec: spec,
        verificationRun: {
          ...runValid,
          redGreenProof: {
            ...(runValid.redGreenProof as NonNullable<typeof runValid.redGreenProof>),
            satisfied: false,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_RUN" });
  }, 30_000);

  it("AC-804 (Non-Git Manifest): excludes .git/node_modules/.anyprojects*, enforces approval snapshots, and runs in sandbox outside dataDir", async () => {
    const workspaceDir = makeTempDir("anyprojects-p8-nongit-ws-");
    const dataDir = makeTempDir("anyprojects-p8-nongit-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-nongit-verify-");
    writeFileSync(join(dataDir, "local-ws.token"), "apl_secret");

    mkdirSync(join(workspaceDir, "src"), { recursive: true });
    mkdirSync(join(workspaceDir, ".git"), { recursive: true });
    mkdirSync(join(workspaceDir, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(workspaceDir, ".anyprojects-cache"), { recursive: true });

    writeFileSync(join(workspaceDir, "src/main.js"), "console.log('ok');\n");
    writeFileSync(join(workspaceDir, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(workspaceDir, "run.sh"), 0o755);
    writeFileSync(join(workspaceDir, ".git/HEAD"), "ignored\n");
    writeFileSync(join(workspaceDir, "node_modules/pkg/index.js"), "ignored\n");
    writeFileSync(join(workspaceDir, ".anyprojects-cache/state.json"), "ignored\n");

    const m1 = await computeLiveWorkspaceManifest(workspaceDir);
    expect(m1.fileCount).toBe(2);
    expect(m1.entries.map((e) => e.path)).toEqual(["run.sh", "src/main.js"]);
    expect(m1.entries.find((e) => e.path === "run.sh")?.executable).toBe(true);
    expect(m1.entries.find((e) => e.path === "src/main.js")?.executable).toBe(false);

    const commands: readonly VerificationCommandSpec[] = [
      {
        id: "check-ws",
        label: "check workspace",
        executable: process.execPath,
        args: [
          "-e",
          "const fs = require('fs'); if (!fs.existsSync('src/main.js') || fs.existsSync('node_modules') || fs.existsSync('.git')) process.exit(1);",
        ],
      },
    ];

    // Gates untrusted thread before running
    const untrustedRun = await runWorkspaceManifestVerification({
      runId: "ws-untrusted",
      projectId: "proj-1",
      threadId: "th-nongit",
      workspaceDir,
      commands,
      trustLevel: "untrusted",
      dataDir,
      verifyRoot,
      processScope: "p8-ws",
    });
    expect(untrustedRun.status).toBe("awaiting_approval");
    expect(untrustedRun.manifestSha256).toBe(m1.manifestSha256);

    // Gates networkMode: "full" before running
    const checkWsCmd = commands[0];
    if (!checkWsCmd) {
      throw new Error("missing check-ws command");
    }
    const fullNetRun = await runWorkspaceManifestVerification({
      runId: "ws-fullnet",
      projectId: "proj-1",
      threadId: "th-nongit",
      workspaceDir,
      commands: [{ ...checkWsCmd, networkMode: "full" }],
      dataDir,
      verifyRoot,
      processScope: "p8-ws",
    });
    expect(fullNetRun.status).toBe("awaiting_approval");

    // Passes cleanly when approved (or inside macOS sandbox)
    const passedRun = await runWorkspaceWithLinuxSandboxApproval({
      runId: "ws-pass",
      projectId: "proj-1",
      threadId: "th-nongit",
      workspaceDir,
      commands,
      dataDir,
      verifyRoot,
      processScope: "p8-ws",
    });
    expect(passedRun.status).toBe("passed");
    expect(passedRun.manifestSha256).toBe(m1.manifestSha256);
    expect(passedRun.fileCount).toBe(2);
    expect(passedRun.executedCommandIds).toEqual(["check-ws"]);

    // Editing a file changes manifestSha256 -> previous snapshot no longer matches
    writeFileSync(join(workspaceDir, "src/main.js"), "console.log('edited');\n");
    const m2 = await computeLiveWorkspaceManifest(workspaceDir);
    expect(m2.manifestSha256).not.toBe(m1.manifestSha256);

    const staleSnapRun = await runWorkspaceManifestVerification({
      runId: "ws-stale-snap",
      projectId: "proj-1",
      threadId: "th-nongit",
      workspaceDir,
      commands,
      osSandboxAvailableOverride: false,
      humanApproved: true,
      approvedSnapshot: {
        manifestSha256: m1.manifestSha256,
        sandboxMode: "human_approved_unsandboxed",
        reasons: "os_sandbox_unavailable",
      },
      dataDir,
      verifyRoot,
      processScope: "p8-ws",
    });
    expect(staleSnapRun.status).toBe("awaiting_approval");
    expect(staleSnapRun.manifestSha256).toBe(m2.manifestSha256);
  }, 30_000);

  it("AC-804 (Red->Green): runs prerequisite spec commands before reproCommandIds in Red phase and rejects non-repro prerequisite failures", async () => {
    // 1. Sequential build -> test spec with NO bug: Red MUST run build before test so test passes on base -> red_passed_on_base
    const { repoPath } = createRepoWithBareRemote({
      "src.js": "module.exports = { val: 42 };\n",
      "tests/val.test.js":
        "const fs = require('node:fs'); const { val } = JSON.parse(fs.readFileSync('dist.json', 'utf8')); if (val !== 42) process.exit(1);\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p8-rg-order-wt-");
    const dataDir = makeTempDir("anyprojects-p8-rg-order-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-rg-order-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });
    const runner = new VerificationRunner({ semaphores, checkpoints });

    const buildTestSpec = makeSpec("repo-1", [
      {
        id: "build",
        label: "build dist artifact",
        executable: process.execPath,
        args: [
          "-e",
          "const fs=require('node:fs'); const s=require('./src.js'); fs.writeFileSync('dist.json', JSON.stringify(s));",
        ],
      },
      {
        id: "test",
        label: "run test",
        executable: process.execPath,
        args: ["tests/val.test.js"],
      },
    ]);

    const wtNoBug = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-rg-prereq-nobug",
      slug: "nobug",
      baseBranch: "main",
    });
    writeFileSync(
      join(wtNoBug.worktreePath, "tests/val.test.js"),
      "const fs = require('node:fs'); const { val } = JSON.parse(fs.readFileSync('dist.json', 'utf8')); if (val !== 42) process.exit(1); // added comment\n",
    );
    const cpNoBug = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtNoBug.worktreePath,
      threadId: "th-rg-prereq-nobug",
      turnId: "t1",
    });
    const noBugRun = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-prereq-nobug",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-prereq-nobug",
      worktreePath: wtNoBug.worktreePath,
      checkpointRef: cpNoBug.refName,
      baseBranch: "main",
      spec: buildTestSpec,
      proofMode: "red_green",
      reproCommandIds: ["test"],
      dataDir,
      verifyRoot,
      processScope: "p8-rg-order",
    });
    expect(noBugRun.status).toBe("failed");
    expect(noBugRun.adoptable).toBe(false);
    expect(noBugRun.redGreenProof?.failureReason).toBe("red_passed_on_base");

    // 2. If non-repro prerequisite ("lint") fails before "test" runs, Red MUST fail closed as red_prerequisite_failed:lint
    const lintTestSpec = makeSpec("repo-1", [
      {
        id: "lint",
        label: "lint check",
        executable: process.execPath,
        args: ["-e", "process.exit(1)"],
      },
      {
        id: "test",
        label: "run test",
        executable: process.execPath,
        args: ["tests/val.test.js"],
      },
    ]);
    const prereqFailRun = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-prereq-fail",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-prereq-nobug",
      worktreePath: wtNoBug.worktreePath,
      checkpointRef: cpNoBug.refName,
      baseBranch: "main",
      spec: lintTestSpec,
      proofMode: "red_green",
      reproCommandIds: ["test"],
      dataDir,
      verifyRoot,
      processScope: "p8-rg-order",
    });
    expect(prereqFailRun.status).toBe("failed");
    expect(prereqFailRun.adoptable).toBe(false);
    expect(prereqFailRun.errorKind).toBe("red_prerequisite_failed");
    expect(prereqFailRun.redGreenProof?.failureReason).toBe("red_prerequisite_failed:lint");

    // 3. proofMode: "red_green" WITHOUT explicit reproCommandIds MUST fail closed (cannot fall back to all commands
    //    and misclassify a failing prerequisite like build/lint as a Red proof).
    const missingReproDefault = await runWithLinuxSandboxApproval(runner, {
      runId: "run-rg-omitted-repro",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-rg-prereq-nobug",
      worktreePath: wtNoBug.worktreePath,
      checkpointRef: cpNoBug.refName,
      baseBranch: "main",
      spec: lintTestSpec,
      proofMode: "red_green",
      dataDir,
      verifyRoot,
      processScope: "p8-rg-order",
    });
    expect(missingReproDefault.status).toBe("failed");
    expect(missingReproDefault.adoptable).toBe(false);
    expect(missingReproDefault.errorKind).toBe("missing_repro_commands");
    expect(missingReproDefault.redGreenProof?.satisfied).toBe(false);
    expect(missingReproDefault.redGreenProof?.failureReason).toBe("missing_repro_commands");
  }, 30_000);

  it("AC-804 (Non-Git): preserves byte-exact LF file contents even when .gitattributes specifies eol=crlf", async () => {
    const dataDir = makeTempDir("anyprojects-p8-ws-crlf-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-ws-crlf-verify-");
    const workspaceDir = makeTempDir("anyprojects-p8-ws-crlf-dir-");
    writeFileSync(join(workspaceDir, ".gitattributes"), "* text eol=crlf\n", "utf8");
    writeFileSync(
      join(workspaceDir, "script.js"),
      "const fs = require('node:fs');\nconst self = fs.readFileSync(__filename, 'utf8');\nif (self.includes('\\r')) process.exit(1);\n",
      "utf8",
    );
    const run = await runWorkspaceWithLinuxSandboxApproval({
      runId: "ws-crlf-exact",
      projectId: "proj-1",
      threadId: "th-ws-crlf",
      workspaceDir,
      commands: [
        {
          id: "check-lf",
          label: "Verify exact LF bytes",
          executable: process.execPath,
          args: ["script.js"],
          networkMode: "none",
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "p8-ws-crlf",
    });
    expect(run.status).toBe("passed");
    expect(run.executedCommandIds).toEqual(["check-lf"]);
  }, 30_000);

  it("rejects tampered checkpoint trees even when live worktree matches headTreeHash, and matches train PRs by headRepositoryOwner/headRefOid (Codex P1/P2)", async () => {
    const { repoPath } = createRepoWithBareRemote({
      "base.txt": "base\n",
    });
    const worktreesRoot = makeTempDir("anyprojects-p8-r5-wt-");
    const dataDir = makeTempDir("anyprojects-p8-r5-data-");
    const verifyRoot = makeTempDir("anyprojects-p8-r5-verify-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const gitWt = new GitWorktreeService({ semaphores });

    const wt1 = await gitWt.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "th-r5-m1",
      slug: "r5m1",
      baseBranch: "main",
    });
    writeFileSync(join(wt1.worktreePath, "m1.ts"), "export const m1 = 1;\n");
    const cpVerified = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt1.worktreePath,
      threadId: "th-r5-m1",
      turnId: "turn-1",
    });

    const spec = makeSpec("repo-1", [
      {
        id: "ok",
        label: "OK",
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        networkMode: "none",
      },
    ]);
    const runner = new VerificationRunner({
      semaphores,
      checkpoints,
    });
    const run1 = await runWithLinuxSandboxApproval(runner, {
      runId: "run-r5-m1",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      threadId: "th-r5-m1",
      worktreePath: wt1.worktreePath,
      checkpointRef: cpVerified.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "p8-r5",
    });
    expect(run1.status).toBe("passed");

    // Tamper: overwrite checkpointRef with a different tree, then restore live worktree to match headTreeHash!
    writeFileSync(join(wt1.worktreePath, "m1.ts"), "export const m1 = 999;\n");
    await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt1.worktreePath,
      threadId: "th-r5-m1",
      turnId: "turn-1",
    });
    writeFileSync(join(wt1.worktreePath, "m1.ts"), "export const m1 = 1;\n");

    const trainServiceNoGh = new IntegrationTrainService({
      semaphores,
      now: () => 1_700_000_000_000,
    });
    const tamperedTrain = await verifyTrainWithLinuxSandboxApproval(trainServiceNoGh, {
      trainId: "train-tampered",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      baseBranch: "main",
      spec,
      members: [
        {
          threadId: "th-r5-m1",
          checkpointRef: cpVerified.refName,
          headTreeHash: cpVerified.treeSha,
          worktreePath: wt1.worktreePath,
          verificationRun: run1,
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "p8-r5",
    });
    expect(tamperedTrain.status).toBe("error");
    expect(tamperedTrain.errorKind).toBe("stale_head_tree");

    // Codex P1 in verifyMembersLiveTreesLocked (preflightAdoptIntegrationTrainMerge):
    await expect(
      trainServiceNoGh.preflightAdoptIntegrationTrainMerge({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        train: {
          id: "train-r5-adopt",
          projectId: "proj-1",
          repoId: "repo-1",
          planId: null,
          targetNodeId: null,
          members: [
            {
              threadId: "th-r5-m1",
              checkpointRef: cpVerified.refName,
              headTreeHash: cpVerified.treeSha,
              verificationRunId: run1.id,
              nodeId: null,
              baseSha: run1.baseSha,
            },
          ],
          baseRef: "refs/heads/main",
          baseSha: run1.baseSha,
          combinedTreeHash: cpVerified.treeSha,
          verifiedCommitSha: cpVerified.commitSha,
          verificationRunId: run1.id,
          specHash: spec.specHash,
          adoptable: true,
          conflictingThreadId: null,
          conflictingFiles: [],
          prUrl: null,
          adoptedCommit: null,
          status: "passed",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
        members: [
          {
            threadId: "th-r5-m1",
            checkpointRef: cpVerified.refName,
            headTreeHash: cpVerified.treeSha,
            worktreePath: wt1.worktreePath,
          },
        ],
        verificationSpec: spec,
        verificationRun: run1,
      }),
    ).rejects.toThrow(/checkpoint tree/i);

    // Codex P2: restore valid checkpoint and verify gh pr list skips foreign fork PRs and stale headRefOid
    await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wt1.worktreePath,
      threadId: "th-r5-m1",
      turnId: "turn-1",
    });
    const validTrain = await verifyTrainWithLinuxSandboxApproval(trainServiceNoGh, {
      trainId: "train-r5-prmatch",
      projectId: "proj-1",
      repoId: "repo-1",
      repoPath,
      baseBranch: "main",
      spec,
      members: [
        {
          threadId: "th-r5-m1",
          checkpointRef: cpVerified.refName,
          headTreeHash: cpVerified.treeSha,
          worktreePath: wt1.worktreePath,
          verificationRun: run1,
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "p8-r5",
    });
    expect(validTrain.status).toBe("passed");

    let pushedSha = "";
    const forkAwareRunner: CommandRunner = async (file, args, opts) => {
      if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
        if (args[2] === "origin") {
          return { stdout: "https://github.com/myfork/repo.git\n", stderr: "", exitCode: 0 };
        }
        if (args[2] === "upstream") {
          return { stdout: "https://github.com/upstreamorg/repo.git\n", stderr: "", exitCode: 0 };
        }
      }
      if (file === "git" && args[0] === "push" && typeof args[2] === "string") {
        pushedSha = args[2].split(":")[0] ?? "";
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (file === "gh" && args[0] === "pr" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              url: "https://github.com/upstreamorg/repo/pull/99",
              headRepositoryOwner: { login: "other-fork" },
              headRepository: { name: "repo" },
              headRefOid: pushedSha,
            },
            {
              url: "https://github.com/upstreamorg/repo/pull/100",
              headRepositoryOwner: { login: "myfork" },
              headRepository: { name: "repo" },
              headRefOid: "0000000000000000000000000000000000000000",
            },
            {
              url: "https://github.com/upstreamorg/repo/pull/101",
              headRepositoryOwner: { login: "myfork" },
              headRepository: { name: "repo" },
              headRefOid: pushedSha,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return defaultExecFileRunner(file, args, opts);
    };

    const trainPrService = new IntegrationTrainService({
      semaphores,
      runner: forkAwareRunner,
      now: () => 1_700_000_000_000,
    });
    const prRes = await trainPrService.createIntegrationTrainPullRequest({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      train: {
        id: "train-r5-prmatch",
        projectId: "proj-1",
        repoId: "repo-1",
        planId: null,
        targetNodeId: null,
        members: [
          {
            threadId: "th-r5-m1",
            checkpointRef: cpVerified.refName,
            headTreeHash: cpVerified.treeSha,
            verificationRunId: run1.id,
            nodeId: null,
            baseSha: run1.baseSha,
          },
        ],
        baseRef: validTrain.baseRef,
        baseSha: validTrain.baseSha,
        combinedTreeHash: validTrain.combinedTreeHash,
        verifiedCommitSha: validTrain.verifiedCommitSha,
        verificationRunId: validTrain.verificationRun?.id ?? run1.id,
        specHash: spec.specHash,
        adoptable: true,
        conflictingThreadId: null,
        conflictingFiles: [],
        prUrl: null,
        adoptedCommit: null,
        status: "passed",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
      members: [
        {
          threadId: "th-r5-m1",
          checkpointRef: cpVerified.refName,
          headTreeHash: cpVerified.treeSha,
          worktreePath: wt1.worktreePath,
        },
      ],
      verificationSpec: spec,
      verificationRun: run1,
      title: "Match fork + commit PR",
      body: "Body",
    });
    expect(prRes.prUrl).toBe("https://github.com/upstreamorg/repo/pull/101");
    expect(prRes.updated).toBe(true);
  }, 30_000);
});

it("統合ツリーを展開する前に鍵のパスを拒否する", async () => {
  const repoPath = makeTempDir("ap-key-repo-");
  const targetWorkspaceDir = makeTempDir("ap-key-stage-");
  runGitSync(repoPath, ["init", "-q"]);
  mkdirSync(join(repoPath, "secrets"));
  writeFileSync(join(repoPath, "secrets/control.key"), "fixture");
  runGitSync(repoPath, ["add", "-f", "secrets/control.key"]);
  const mergedTreeHash = runGitSync(repoPath, ["write-tree"]);
  await expect(
    materializeMergedTree({ repoPath, mergedTreeHash, targetWorkspaceDir }),
  ).rejects.toThrow("control.key");
  expect(() => readFileSync(join(targetWorkspaceDir, "secrets/control.key"))).toThrow();
});
