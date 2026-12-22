import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_VERIFICATION_NETWORK_MODE,
  EMPTY_TEST_DELTA_SUMMARY,
  type IntegrationTrain,
  type IntegrationTrainMember,
  type MediaArtifact,
  type RepositoryVerificationSpec,
  type TestDeltaSummary,
  type TrustLevel,
  type VerificationRun,
  type VerificationSandboxMode,
} from "@anyprojects/contracts";
import { MediaCasStore } from "../media/cas-store.js";
import { overlapsDaemonSecrets, SECRET_PATH_DENIAL } from "../security/secret-paths.js";
import type { ApprovedVerificationSnapshot } from "../verification/runner.js";
import {
  resolveRealpathOrAncestor,
  resolveSandboxBackend,
  runCommandsInVerificationSandbox,
  sandboxApprovalReason,
} from "../verification/sandbox.js";
import { computeTestDeltaSummary } from "../verification/test-delta.js";
import {
  buildPrHeadRefName,
  createIsolatedGitEnv,
  defaultRepoSemaphorePool,
  parseGitUserIdentityConfig,
  type RepoSemaphorePool,
  resolveGitPathsFast,
  resolvePhysicalRepoLockKey,
  stageCleanWorktreeTreeUnlocked,
  VerificationAdoptGateError,
} from "./checkpoint.js";
import {
  type CommandRunner,
  defaultExecFileRunner,
  GitHubPrService,
  parseGitHubRepoTarget,
  parsePullRequestUrl,
} from "./pr.js";
import { assertSafeGitRefArg, assertSafeSegment, normalizeBranchName } from "./worktree.js";

const execFileAsync = promisify(execFile);

export const TRAIN_REF_PREFIX = "refs/anyprojects/trains";

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export function buildTrainRefName(projectId: string, trainId: string): string {
  assertSafeSegment("projectId", projectId);
  assertSafeSegment("trainId", trainId);
  return `${TRAIN_REF_PREFIX}/${projectId}/${trainId}`;
}

export function buildTrainPrHeadRefName(trainId: string): string {
  assertSafeSegment("trainId", trainId);
  return buildPrHeadRefName(`train-${trainId}`);
}

export function buildTrainRemoteBranchName(trainId: string): string {
  assertSafeSegment("trainId", trainId);
  return `anyprojects/train-${trainId}`;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly allowNonZero?: boolean;
    readonly trimOutput?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly execFailed?: boolean;
}> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      env: options?.env ?? createIsolatedGitEnv(),
      maxBuffer: 32 * 1024 * 1024,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    });
    return {
      stdout: options?.trimOutput === false ? stdout : stdout.trimEnd(),
      stderr: stderr.trimEnd(),
      exitCode: 0,
    };
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
    };
    if (
      options?.signal?.aborted ||
      execErr.name === "AbortError" ||
      execErr.code === "ABORT_ERR" ||
      execErr.killed
    ) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    const execFailed = typeof execErr.code !== "number";
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    if (options?.allowNonZero) {
      return {
        stdout:
          options?.trimOutput === false ? (execErr.stdout ?? "") : (execErr.stdout ?? "").trimEnd(),
        stderr: (execErr.stderr ?? "").trimEnd(),
        exitCode,
        ...(execFailed ? { execFailed: true } : {}),
      };
    }
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${exitCode}): ${(execErr.stderr ?? execErr.message).trim()}`,
    );
  }
}

async function buildTrainCommitIdentityEnv(repoPath: string): Promise<NodeJS.ProcessEnv> {
  const env = createIsolatedGitEnv();
  const cfgRes = await runGit(
    repoPath,
    ["config", "--null", "--get-regexp", "^user\\.(name|email)$"],
    { allowNonZero: true, trimOutput: false, env },
  );
  const { hasName, hasEmail } =
    cfgRes.exitCode === 0
      ? parseGitUserIdentityConfig(cfgRes.stdout)
      : { hasName: false, hasEmail: false };
  if (!hasName) {
    env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME ?? "AnyProjects";
    env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME ?? "AnyProjects";
  }
  if (!hasEmail) {
    env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "train@anyprojects.local";
    env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "train@anyprojects.local";
  }
  return env;
}

function parsePorcelainWorktreesForBranch(stdout: string, branchName: string): string[] {
  const targetRef = `refs/heads/${normalizeBranchName(branchName)}`;
  const matched: string[] = [];
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  const flush = () => {
    if (currentPath && currentBranch === targetRef) {
      matched.push(currentPath);
    }
    currentPath = null;
    currentBranch = null;
  };
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim();
    } else if (line.startsWith("branch ")) {
      currentBranch = line.slice("branch ".length).trim();
    }
  }
  flush();
  return matched;
}

function assertNonEmptyFlagSafe(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-": ${JSON.stringify(value)}`);
  }
  return trimmed;
}

export interface IntegrationTrainMemberInput {
  readonly threadId: string;
  readonly checkpointRef: string;
  readonly headTreeHash?: string | null;
  readonly worktreePath?: string | null;
  readonly nodeId?: string | null;
  readonly verificationRun: VerificationRun;
}

export interface IntegrationTrainAdoptMemberInput {
  readonly threadId: string;
  readonly checkpointRef: string;
  readonly headTreeHash?: string | null;
  readonly worktreePath?: string | null;
}

export interface VerifyIntegrationTrainInput {
  readonly trainId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly repoPath: string;
  readonly planId?: string | null;
  readonly targetNodeId?: string | null;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly baseTarget?: "local" | "remote";
  readonly remote?: string;
  readonly spec: RepositoryVerificationSpec;
  readonly members: readonly IntegrationTrainMemberInput[];
  readonly runId?: string;
  readonly trustLevel?: TrustLevel;
  readonly humanApproved?: boolean;
  readonly approvedSnapshot?: ApprovedVerificationSnapshot | null;
  readonly dataDir: string;
  readonly verifyRoot: string;
  readonly processScope: string;
  readonly daemonPorts?: readonly number[];
  readonly blockedSocketPaths?: readonly string[];
  readonly osSandboxAvailableOverride?: boolean;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly shimPath?: string;
  readonly signal?: AbortSignal;
  readonly casStore?: MediaCasStore;
  readonly harvestMedia?: boolean;
  readonly onMediaHarvested?: (
    mediaArtifacts: readonly MediaArtifact[],
    harvestWarnings: readonly string[],
    releaseLeases: () => void,
  ) => void;
  readonly onApprovalRequired?: (info: {
    readonly baseRef: string | null;
    readonly baseSha: string;
    readonly combinedTreeHash: string;
    readonly verifiedCommitSha: string;
    readonly testDelta: TestDeltaSummary;
    readonly sandboxMode: VerificationSandboxMode;
    readonly reason: string;
  }) => Promise<void> | void;
  readonly onLogOutput?: (logBuffer: Buffer) => Promise<string | null> | string | null;
}

export interface VerifyIntegrationTrainResult {
  readonly status: "passed" | "failed" | "conflict" | "error" | "awaiting_approval";
  readonly adoptable: boolean;
  readonly trainRef: string | null;
  readonly baseRef: string | null;
  readonly baseSha: string | null;
  readonly combinedTreeHash: string | null;
  readonly verifiedCommitSha: string | null;
  readonly verificationRun: VerificationRun | null;
  readonly conflictingThreadId: string | null;
  readonly conflictingFiles: readonly string[];
  readonly errorKind: string | null;
  readonly detail?: string;
  readonly harvestedMedia?: readonly MediaArtifact[];
  readonly harvestWarnings?: readonly string[];
}

export interface AdoptIntegrationTrainMergeInput {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly baseBranch: string;
  readonly train: IntegrationTrain;
  readonly members?: readonly IntegrationTrainAdoptMemberInput[];
  readonly verificationSpec: RepositoryVerificationSpec;
  readonly verificationRun?: VerificationRun | null;
  readonly adoptionId?: string;
  readonly commitMessage?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AdoptIntegrationTrainMergeResult {
  readonly adoptedCommit: string;
  readonly mergedIntoBranch: string;
  readonly combinedTreeHash: string;
}

export interface CreateIntegrationTrainPullRequestInput {
  readonly repoPath: string;
  readonly repoId: string;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly remote?: string;
  readonly pushTargetUrl?: string;
  readonly train: IntegrationTrain;
  readonly members?: readonly IntegrationTrainAdoptMemberInput[];
  readonly verificationSpec: RepositoryVerificationSpec;
  readonly verificationRun?: VerificationRun | null;
  readonly title: string;
  readonly body: string;
  readonly draft?: boolean;
  readonly hasExistingOpenPr?: boolean;
  readonly existingPrUrl?: string | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface CreateIntegrationTrainPullRequestResult {
  readonly trainId: string;
  readonly repoId: string;
  readonly prUrl: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly updated: boolean;
  readonly verifiedPrCommit: string;
  readonly createdAt: number;
}

export interface IntegrationTrainServiceOptions {
  readonly semaphores?: RepoSemaphorePool;
  readonly runner?: CommandRunner;
  readonly prs?: GitHubPrService;
  readonly now?: () => number;
}

interface TrainAdoptionReceipt {
  readonly adoptionId: string;
  readonly trainId: string;
  readonly baseBranch: string;
  readonly status: "pending" | "committed";
  readonly previousBaseCommit: string;
  readonly adoptedCommit: string;
  readonly combinedTreeHash: string;
}

export class IntegrationTrainService {
  readonly semaphores: RepoSemaphorePool;
  private readonly runner: CommandRunner;
  private readonly prs: GitHubPrService;
  private readonly now: () => number;

  constructor(options: IntegrationTrainServiceOptions = {}) {
    this.semaphores = options.semaphores ?? defaultRepoSemaphorePool;
    this.runner = options.runner ?? options.prs?.runner ?? defaultExecFileRunner;
    this.prs =
      options.prs ??
      new GitHubPrService({
        semaphores: this.semaphores,
        runner: this.runner,
        ...(options.now ? { now: options.now } : {}),
      });
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Verifies an Ephemeral Integration Train (`AC-801`):
   * 1. Under `Semaphore(1)`, checks every member's `adoptable`, `specHash`, `baseSha`, and live worktree tree hash.
   * 2. Folds `git merge-tree --write-tree` sequentially across `baseSha` and each member checkpoint ref.
   * 3. Pins `refs/anyprojects/trains/<projectId>/<trainId>` to a multi-parent commit of the combined tree.
   * 4. Materializes `combinedTreeHash` and executes full verification inside the OS sandbox (respecting approval gates).
   */
  async verifyIntegrationTrain(
    input: VerifyIntegrationTrainInput,
  ): Promise<VerifyIntegrationTrainResult> {
    const startedAt = this.now();
    const repoPath = resolve(input.repoPath);
    const trainRef = buildTrainRefName(input.projectId, input.trainId);
    const runId = input.runId?.trim() || `train-${input.trainId}`;
    const baseTarget = input.baseTarget ?? "local";
    const trustLevel: TrustLevel = input.trustLevel ?? "trusted";

    if (input.members.length === 0) {
      return {
        status: "error",
        adoptable: false,
        trainRef: null,
        baseRef: null,
        baseSha: null,
        combinedTreeHash: null,
        verifiedCommitSha: null,
        verificationRun: null,
        conflictingThreadId: null,
        conflictingFiles: [],
        errorKind: "empty_train_members",
      };
    }

    if (input.spec.commands.length === 0) {
      return {
        status: "error",
        adoptable: false,
        trainRef: null,
        baseRef: null,
        baseSha: null,
        combinedTreeHash: null,
        verifiedCommitSha: null,
        verificationRun: null,
        conflictingThreadId: null,
        conflictingFiles: [],
        errorKind: "no_commands_for_stage",
      };
    }

    const realDataDir = resolveRealpathOrAncestor(input.dataDir);
    const roots = [repoPath, ...input.members.map((member) => member.worktreePath)];
    if (
      roots.some(
        (root) => root && overlapsDaemonSecrets(resolveRealpathOrAncestor(root), realDataDir),
      )
    ) {
      return {
        status: "error",
        adoptable: false,
        trainRef: null,
        baseRef: null,
        baseSha: null,
        combinedTreeHash: null,
        verifiedCommitSha: null,
        verificationRun: null,
        conflictingThreadId: null,
        conflictingFiles: [],
        errorKind: "protected_secret_path",
        detail: SECRET_PATH_DENIAL,
      };
    }

    const lockKey = await resolvePhysicalRepoLockKey(repoPath, input.repoId, {
      ...(input.signal ? { signal: input.signal } : {}),
    });

    type FoldOutcome =
      | {
          readonly kind: "ready";
          readonly baseRef: string | null;
          readonly baseSha: string;
          readonly combinedTreeHash: string;
          readonly verifiedCommitSha: string;
        }
      | { readonly kind: "terminal"; readonly result: VerifyIntegrationTrainResult };

    const foldOutcome = await this.semaphores.runExclusive<FoldOutcome>(
      lockKey,
      async () => {
        const cmdOpts = input.signal ? { signal: input.signal } : {};
        const cleanBaseBranch = normalizeBranchName(input.baseBranch);

        let baseRef: string | null = null;
        let baseSha: string | null = null;

        if (baseTarget === "remote") {
          try {
            const fetched = await this.prs.fetchRemoteBaseBranchUnlocked({
              repoPath,
              baseBranch: cleanBaseBranch,
              ...(input.remote ? { fallbackRemote: input.remote } : {}),
              ...(input.baseRemoteRef !== undefined ? { baseRemoteRef: input.baseRemoteRef } : {}),
              cmdOpts,
            });
            baseRef = fetched.remoteRef;
            baseSha = fetched.baseSha;
          } catch (err) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef: null,
                baseSha: null,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: null,
                conflictingFiles: [],
                errorKind: "git_fetch_error",
                detail: err instanceof Error ? err.message : String(err),
              },
            };
          }
        } else {
          const localRef = `refs/heads/${cleanBaseBranch}`;
          const localRes = await runGit(
            repoPath,
            ["rev-parse", "--verify", "--quiet", `${localRef}^{commit}`],
            { ...cmdOpts, allowNonZero: true },
          );
          if (localRes.exitCode === 0 && localRes.stdout.trim().length > 0) {
            baseRef = localRef;
            baseSha = localRes.stdout.trim();
          } else if (input.baseRemoteRef?.trim()) {
            const explicitRef = input.baseRemoteRef.trim();
            const remoteRes = await runGit(
              repoPath,
              ["rev-parse", "--verify", "--quiet", `${explicitRef}^{commit}`],
              { ...cmdOpts, allowNonZero: true },
            );
            if (remoteRes.exitCode === 0 && remoteRes.stdout.trim().length > 0) {
              baseRef = explicitRef;
              baseSha = remoteRes.stdout.trim();
            }
          } else {
            const defaultRemoteRef = `refs/remotes/${input.remote ?? "origin"}/${cleanBaseBranch}`;
            const originRes = await runGit(
              repoPath,
              ["rev-parse", "--verify", "--quiet", `${defaultRemoteRef}^{commit}`],
              { ...cmdOpts, allowNonZero: true },
            );
            if (originRes.exitCode === 0 && originRes.stdout.trim().length > 0) {
              baseRef = defaultRemoteRef;
              baseSha = originRes.stdout.trim();
            }
          }
        }

        if (!baseSha) {
          return {
            kind: "terminal",
            result: {
              status: "error",
              adoptable: false,
              trainRef: null,
              baseRef: null,
              baseSha: null,
              combinedTreeHash: null,
              verifiedCommitSha: null,
              verificationRun: null,
              conflictingThreadId: null,
              conflictingFiles: [],
              errorKind: "base_ref_not_found",
            },
          };
        }

        const resolvedCheckpoints: string[] = [];

        for (const member of input.members) {
          const run = member.verificationRun;
          if (
            run.status !== "passed" ||
            !run.adoptable ||
            run.requestedScope !== "full_adoptable" ||
            run.testDelta.upstreamLockedTestsTouched
          ) {
            return {
              kind: "terminal",
              result: {
                status: "failed",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "member_not_adoptable",
              },
            };
          }
          if (run.redGreenProof?.required && !run.redGreenProof.satisfied) {
            return {
              kind: "terminal",
              result: {
                status: "failed",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "red_green_proof_unsatisfied",
              },
            };
          }
          if (run.specHash !== input.spec.specHash) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "stale_spec",
              },
            };
          }
          if (run.baseSha !== baseSha) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "stale_base",
              },
            };
          }

          const cpRef = member.checkpointRef.trim();
          const [cpCommitRes, cpTreeRes] = await Promise.all([
            runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${cpRef}^{commit}`], {
              ...cmdOpts,
              allowNonZero: true,
            }),
            runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${cpRef}^{tree}`], {
              ...cmdOpts,
              allowNonZero: true,
            }),
          ]);
          if (
            cpCommitRes.exitCode !== 0 ||
            cpTreeRes.exitCode !== 0 ||
            !cpCommitRes.stdout.trim() ||
            !cpTreeRes.stdout.trim()
          ) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "checkpoint_unavailable",
              },
            };
          }
          const cpCommitSha = cpCommitRes.stdout.trim();
          const cpTreeSha = cpTreeRes.stdout.trim();

          const expectedHeadTree = member.headTreeHash ?? run.headTreeHash;
          if (!expectedHeadTree) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "stale_head_tree",
              },
            };
          }

          if (cpTreeSha !== expectedHeadTree) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "stale_head_tree",
              },
            };
          }

          if (member.worktreePath) {
            const resolvedWt = resolve(member.worktreePath);
            if (!existsSync(resolvedWt)) {
              return {
                kind: "terminal",
                result: {
                  status: "error",
                  adoptable: false,
                  trainRef: null,
                  baseRef,
                  baseSha,
                  combinedTreeHash: null,
                  verifiedCommitSha: null,
                  verificationRun: null,
                  conflictingThreadId: member.threadId,
                  conflictingFiles: [],
                  errorKind: "stale_head_tree",
                },
              };
            }
            const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
              worktreePath: resolvedWt,
              ...(input.signal ? { signal: input.signal } : {}),
            });
            if (liveSnapshot.treeSha !== expectedHeadTree) {
              return {
                kind: "terminal",
                result: {
                  status: "error",
                  adoptable: false,
                  trainRef: null,
                  baseRef,
                  baseSha,
                  combinedTreeHash: null,
                  verifiedCommitSha: null,
                  verificationRun: null,
                  conflictingThreadId: member.threadId,
                  conflictingFiles: [],
                  errorKind: "stale_head_tree",
                },
              };
            }
          }

          resolvedCheckpoints.push(cpCommitSha);
        }

        const identityEnv = await buildTrainCommitIdentityEnv(repoPath);
        let currentCommitSha = baseSha;
        let combinedTreeHash = "";

        for (let i = 0; i < input.members.length; i += 1) {
          const member = input.members[i] as IntegrationTrainMemberInput;
          const cpCommitSha = resolvedCheckpoints[i] as string;
          const mergeRes = await runGit(
            repoPath,
            ["merge-tree", "--write-tree", "-z", "--name-only", currentCommitSha, cpCommitSha],
            { ...cmdOpts, allowNonZero: true, trimOutput: false },
          );
          const fields = mergeRes.stdout.split("\0");
          const treeOid = fields[0]?.trim() ?? "";

          if (mergeRes.execFailed || mergeRes.exitCode > 1 || !HEX_OID_RE.test(treeOid)) {
            return {
              kind: "terminal",
              result: {
                status: "error",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles: [],
                errorKind: "git_merge_tree_error",
                detail:
                  mergeRes.stderr.trim() ||
                  mergeRes.stdout.trim() ||
                  `git merge-tree exited with ${mergeRes.exitCode}`,
              },
            };
          }

          if (mergeRes.exitCode === 1) {
            const conflictingFiles: string[] = [];
            for (let idx = 1; idx < fields.length; idx += 1) {
              const field = fields[idx] ?? "";
              if (field === "") {
                break;
              }
              conflictingFiles.push(field);
            }
            return {
              kind: "terminal",
              result: {
                status: "conflict",
                adoptable: false,
                trainRef: null,
                baseRef,
                baseSha,
                combinedTreeHash: null,
                verifiedCommitSha: null,
                verificationRun: null,
                conflictingThreadId: member.threadId,
                conflictingFiles,
                errorKind: null,
              },
            };
          }

          combinedTreeHash = treeOid;

          if (i < input.members.length - 1) {
            // Create an intermediate merge commit carrying both parents so subsequent
            // `git merge-tree` steps preserve shared ancestors (e.g. an upstream contract commit).
            const stepCommitRes = await runGit(
              repoPath,
              [
                "commit-tree",
                treeOid,
                "-p",
                currentCommitSha,
                "-p",
                cpCommitSha,
                "-m",
                `anyprojects train fold step ${i + 1}`,
              ],
              { ...cmdOpts, env: identityEnv },
            );
            currentCommitSha = stepCommitRes.stdout.trim();
          }
        }

        const parentArgs: string[] = ["-p", baseSha];
        for (const cpSha of resolvedCheckpoints) {
          parentArgs.push("-p", cpSha);
        }
        const finalCommitRes = await runGit(
          repoPath,
          [
            "commit-tree",
            combinedTreeHash,
            ...parentArgs,
            "-m",
            `anyprojects integration train project=${input.projectId} train=${input.trainId}`,
          ],
          { ...cmdOpts, env: identityEnv },
        );
        const verifiedCommitSha = finalCommitRes.stdout.trim();
        await runGit(repoPath, ["update-ref", trainRef, verifiedCommitSha], cmdOpts);

        return {
          kind: "ready",
          baseRef,
          baseSha,
          combinedTreeHash,
          verifiedCommitSha,
        };
      },
      input.signal,
    );

    if (foldOutcome.kind === "terminal") {
      return foldOutcome.result;
    }

    const { baseRef, baseSha, combinedTreeHash, verifiedCommitSha } = foldOutcome;
    const primaryThreadId = input.members[0]?.threadId ?? `train-${input.trainId}`;

    const makeRun = (
      overrides: Partial<VerificationRun> & Pick<VerificationRun, "status">,
    ): VerificationRun => ({
      id: runId,
      projectId: input.projectId,
      repoId: input.repoId,
      threadId: primaryThreadId,
      turnId: null,
      checkpointRef: trainRef,
      baseRef,
      baseTarget,
      baseSha,
      headTreeHash: combinedTreeHash,
      mergedTreeHash: combinedTreeHash,
      verifiedCommitSha,
      specHash: input.spec.specHash,
      requestedScope: "full_adoptable",
      adoptable: false,
      executedCommandIds: overrides.executedCommandIds ?? [],
      failureKind: overrides.failureKind ?? null,
      exitCode: overrides.exitCode ?? null,
      failedCommandId: overrides.failedCommandId ?? null,
      errorKind: overrides.errorKind ?? null,
      logBlobSha256: overrides.logBlobSha256 ?? null,
      logDigest: overrides.logDigest ?? null,
      testDelta: overrides.testDelta ?? EMPTY_TEST_DELTA_SUMMARY,
      conflictingFiles: overrides.conflictingFiles ?? [],
      sandboxMode: overrides.sandboxMode ?? null,
      envFingerprint: overrides.envFingerprint ?? null,
      startedAt,
      endedAt: overrides.endedAt !== undefined ? overrides.endedAt : this.now(),
      ...overrides,
    });

    const deltaRes = await computeTestDeltaSummary({
      repoPath,
      repoId: input.repoId,
      baseSha,
      mergedTreeHash: combinedTreeHash,
      surfaceGlobs: input.spec.surfaceGlobs,
      testGlobs: input.spec.testGlobs,
      semaphores: this.semaphores,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (!deltaRes.ok) {
      if (deltaRes.status === "unmergeable") {
        const verificationRun = makeRun({
          status: "unmergeable",
          conflictingFiles: deltaRes.conflictingFiles,
        });
        return {
          status: "conflict",
          adoptable: false,
          trainRef,
          baseRef,
          baseSha,
          combinedTreeHash,
          verifiedCommitSha,
          verificationRun,
          conflictingThreadId: null,
          conflictingFiles: deltaRes.conflictingFiles,
          errorKind: null,
        };
      }
      const verificationRun = makeRun({
        status: "error",
        errorKind: deltaRes.errorKind,
      });
      return {
        status: "error",
        adoptable: false,
        trainRef,
        baseRef,
        baseSha,
        combinedTreeHash,
        verifiedCommitSha,
        verificationRun,
        conflictingThreadId: null,
        conflictingFiles: [],
        errorKind: deltaRes.errorKind,
        detail: deltaRes.detail,
      };
    }

    const { testDelta } = deltaRes;
    const backend = await resolveSandboxBackend(input.osSandboxAvailableOverride);
    const osSandboxAvailable = backend !== "unsandboxed";
    const sandboxMode: VerificationSandboxMode = osSandboxAvailable
      ? "os_sandbox"
      : "human_approved_unsandboxed";
    const hasFullNetwork = input.spec.commands.some(
      (cmd) => (cmd.networkMode ?? DEFAULT_VERIFICATION_NETWORK_MODE) === "full",
    );

    const approvalReasons: string[] = [];
    if (trustLevel === "untrusted") {
      approvalReasons.push("untrusted_thread");
    }
    if (testDelta.verificationSurfaceTouched) {
      approvalReasons.push("verification_surface_touched");
    }
    if (!osSandboxAvailable) {
      approvalReasons.push("os_sandbox_unavailable");
    }
    if (hasFullNetwork) {
      approvalReasons.push("full_network_requested");
    }

    const approvedSnapshot = input.approvedSnapshot ?? null;
    const approvalMatchesSnapshot =
      approvedSnapshot !== null &&
      approvedSnapshot.mergedTreeHash === combinedTreeHash &&
      approvedSnapshot.specHash === input.spec.specHash &&
      approvedSnapshot.sandboxMode === sandboxMode &&
      approvedSnapshot.requestedScope === "full_adoptable" &&
      (approvedSnapshot.baseSha === undefined ||
        approvedSnapshot.baseSha === null ||
        approvedSnapshot.baseSha === baseSha);

    const reason = sandboxApprovalReason(backend, approvalReasons);
    const approvalSatisfied =
      approvalMatchesSnapshot &&
      (approvedSnapshot.reasons === reason ||
        (backend === "unsandboxed" && approvedSnapshot.reasons == null));

    if (approvalReasons.length > 0 && !approvalSatisfied) {
      await input.onApprovalRequired?.({
        baseRef,
        baseSha,
        combinedTreeHash,
        verifiedCommitSha,
        testDelta,
        sandboxMode,
        reason,
      });
      const verificationRun = makeRun({
        status: "awaiting_approval",
        testDelta,
        sandboxMode,
        endedAt: null,
      });
      return {
        status: "awaiting_approval",
        adoptable: false,
        trainRef,
        baseRef,
        baseSha,
        combinedTreeHash,
        verifiedCommitSha,
        verificationRun,
        conflictingThreadId: null,
        conflictingFiles: [],
        errorKind: null,
      };
    }

    const effectiveCasStore =
      input.harvestMedia === false
        ? null
        : (input.casStore ?? new MediaCasStore({ dataDir: input.dataDir }));

    const execRes = await runCommandsInVerificationSandbox({
      runId,
      threadId: primaryThreadId,
      repoPath,
      mergedTreeHash: combinedTreeHash,
      commands: input.spec.commands,
      dataDir: input.dataDir,
      verifyRoot: input.verifyRoot,
      processScope: input.processScope,
      ...(input.daemonPorts ? { daemonPorts: input.daemonPorts } : {}),
      ...(input.blockedSocketPaths ? { blockedSocketPaths: input.blockedSocketPaths } : {}),
      ...(input.osSandboxAvailableOverride !== undefined
        ? { osSandboxAvailable: input.osSandboxAvailableOverride }
        : {}),
      sandboxMode,
      ...(input.hostEnv ? { hostEnv: input.hostEnv } : {}),
      ...(input.shimPath ? { shimPath: input.shimPath } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      harvestMedia: effectiveCasStore
        ? {
            casStore: effectiveCasStore,
            projectId: input.projectId,
            repoId: input.repoId,
            source: { kind: "repository_verification", runId },
            trustLevel,
            ...(input.spec.artifactGlobs !== undefined
              ? { artifactGlobs: input.spec.artifactGlobs }
              : {}),
            now: this.now,
          }
        : false,
    });

    const harvestedMedia = execRes.harvestedMedia ?? [];
    const harvestWarnings = execRes.harvestWarnings ?? [];
    const releaseLeases = execRes.releaseMediaLeases ?? (() => {});
    if (input.onMediaHarvested) {
      input.onMediaHarvested(harvestedMedia, harvestWarnings, releaseLeases);
    } else {
      releaseLeases();
    }

    const logBlobSha256 = input.onLogOutput ? await input.onLogOutput(execRes.logBuffer) : null;
    const allSpecCommandsExecuted =
      input.spec.commands.length > 0 &&
      input.spec.commands.every((cmd) => execRes.executedCommandIds.includes(cmd.id));

    const adoptable =
      execRes.status === "passed" &&
      allSpecCommandsExecuted &&
      !testDelta.upstreamLockedTestsTouched;

    const verificationRun = makeRun({
      status: execRes.status,
      adoptable,
      executedCommandIds: execRes.executedCommandIds,
      failureKind: execRes.failureKind,
      exitCode: execRes.exitCode,
      failedCommandId: execRes.failedCommandId,
      errorKind: execRes.errorKind,
      logBlobSha256,
      logDigest: execRes.logDigest,
      testDelta,
      sandboxMode,
      envFingerprint: execRes.envFingerprint,
      ...(harvestWarnings.length > 0 ? { harvestWarnings } : {}),
    });

    return {
      status: execRes.status,
      adoptable,
      trainRef,
      baseRef,
      baseSha,
      combinedTreeHash,
      verifiedCommitSha,
      verificationRun,
      conflictingThreadId: null,
      conflictingFiles: [],
      errorKind: execRes.errorKind,
      ...(execRes.errorKind === "protected_secret_path" ? { detail: SECRET_PATH_DENIAL } : {}),
      ...(harvestedMedia.length > 0 ? { harvestedMedia } : {}),
      ...(harvestWarnings.length > 0 ? { harvestWarnings } : {}),
    };
  }

  /**
   * Read-only preflight verifying all IntegrationTrain adoption gates and clean checked-out
   * base worktrees under `Semaphore(1)` before mutating any repository (used by cross-repo adoption).
   */
  async preflightAdoptIntegrationTrainMerge(
    input: AdoptIntegrationTrainMergeInput,
  ): Promise<{ readonly alreadyAdoptedResult: AdoptIntegrationTrainMergeResult | null }> {
    assertSafeGitRefArg("baseBranch", input.baseBranch);
    const baseBranch = normalizeBranchName(input.baseBranch);
    const repoPath = resolve(input.repoPath);
    const adoptionId = input.adoptionId?.trim() || null;

    const lockKey = await resolvePhysicalRepoLockKey(repoPath, input.repoId ?? repoPath, {
      ...(input.signal ? { signal: input.signal } : {}),
    });

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        const cmdOpts = {
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        };
        const localBaseRes = await runGit(
          repoPath,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${baseBranch}^{commit}`],
          { ...cmdOpts, allowNonZero: true },
        );
        const baseBranchExistsLocally =
          localBaseRes.exitCode === 0 && localBaseRes.stdout.trim().length > 0;
        const localBaseCommit = baseBranchExistsLocally ? localBaseRes.stdout.trim() : null;

        if (adoptionId) {
          const adoptionReceiptPath = await this.resolveTrainAdoptionReceiptPath(
            repoPath,
            adoptionId,
          );
          if (baseBranchExistsLocally && localBaseCommit) {
            const matched = await this.tryReadMatchingTrainAdoptionReceipt(
              adoptionReceiptPath,
              adoptionId,
              input.train.id,
              baseBranch,
              repoPath,
              localBaseCommit,
              cmdOpts,
            );
            if (matched) {
              return { alreadyAdoptedResult: matched };
            }
          }
        }

        await this.validateAdoptIntegrationTrainLocked(
          repoPath,
          baseBranch,
          baseBranchExistsLocally,
          localBaseCommit,
          input,
          cmdOpts,
        );
        return { alreadyAdoptedResult: null };
      },
      input.signal,
    );
  }

  private async validateAdoptIntegrationTrainLocked(
    repoPath: string,
    baseBranch: string,
    baseBranchExistsLocally: boolean,
    localBaseCommit: string | null,
    input: AdoptIntegrationTrainMergeInput,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<{
    readonly checkpointCommits: readonly string[];
    readonly checkedOutBaseWorktrees: readonly string[];
  }> {
    const { train } = input;
    if (train.status !== "passed") {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt integration train ${train.id}: train status must be "passed" (got ${train.status})`,
      );
    }
    if (!train.adoptable) {
      throw new VerificationAdoptGateError(
        "NOT_ADOPTABLE",
        `Cannot adopt integration train ${train.id}: train is not adoptable`,
      );
    }
    if (!train.baseSha || !train.combinedTreeHash || !train.verifiedCommitSha) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt integration train ${train.id}: missing baseSha/combinedTreeHash/verifiedCommitSha`,
      );
    }
    if (input.verificationSpec.commands.length === 0) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot adopt integration train ${train.id}: verificationSpec has no commands`,
      );
    }
    if (train.specHash !== input.verificationSpec.specHash) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot adopt integration train ${train.id}: train specHash (${train.specHash}) differs from current (${input.verificationSpec.specHash})`,
      );
    }
    if (input.verificationRun) {
      if (input.verificationRun.status !== "passed" || !input.verificationRun.adoptable) {
        throw new VerificationAdoptGateError(
          "NOT_ADOPTABLE",
          `Cannot adopt integration train ${train.id}: verificationRun ${input.verificationRun.id} is not adoptable`,
        );
      }
      if (input.verificationRun.specHash !== input.verificationSpec.specHash) {
        throw new VerificationAdoptGateError(
          "STALE_SPEC",
          `Cannot adopt integration train ${train.id}: verificationRun specHash mismatch`,
        );
      }
    }
    if (!baseBranchExistsLocally || !localBaseCommit) {
      throw new VerificationAdoptGateError(
        "BASE_BRANCH_NOT_LOCAL",
        `Cannot adopt integration train ${train.id}: local branch refs/heads/${baseBranch} does not exist`,
      );
    }
    if (localBaseCommit !== train.baseSha) {
      throw new VerificationAdoptGateError(
        "STALE_BASE",
        `Cannot adopt integration train ${train.id}: local refs/heads/${baseBranch} (${localBaseCommit}) does not match train baseSha (${train.baseSha})`,
      );
    }

    const memberChecks: readonly (IntegrationTrainAdoptMemberInput | IntegrationTrainMember)[] =
      input.members && input.members.length > 0 ? input.members : train.members;
    if (memberChecks.length === 0) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot adopt integration train ${train.id}: no members`,
      );
    }

    const checkpointCommits = await this.verifyMembersLiveTreesLocked(
      repoPath,
      memberChecks,
      train.members,
      cmdOpts,
    );

    const wtListRes = await runGit(repoPath, ["worktree", "list", "--porcelain"], cmdOpts);
    const checkedOutBaseWorktrees = parsePorcelainWorktreesForBranch(wtListRes.stdout, baseBranch);
    for (const baseWt of checkedOutBaseWorktrees) {
      const statusRes = await runGit(
        baseWt,
        ["status", "--porcelain", "--untracked-files=normal"],
        { ...cmdOpts, allowNonZero: true },
      );
      if (statusRes.exitCode !== 0) {
        throw new Error(
          `Failed to inspect target base worktree ${baseWt}: ${statusRes.stderr || statusRes.stdout}`,
        );
      }
      if (statusRes.stdout.trim().length > 0) {
        throw new Error(
          `Cannot adopt integration train ${train.id} into ${baseBranch}: working tree at ${baseWt} has uncommitted changes`,
        );
      }
    }
    return { checkpointCommits, checkedOutBaseWorktrees };
  }

  /**
   * Atomically adopts a verified IntegrationTrain merge into local `<baseBranch>` under `Semaphore(1)`:
   * re-verifies ALL member live worktree tree hashes, `actualBase === train.baseSha`, `specHash`,
   * `train.adoptable === true`, `train.status === "passed"`, and clean checked-out base worktrees;
   * writes Write-Ahead adoption receipt and updates `<baseBranch>` via `updateInstead` CAS (`--force-with-lease`).
   */
  async adoptIntegrationTrainMerge(
    input: AdoptIntegrationTrainMergeInput,
  ): Promise<AdoptIntegrationTrainMergeResult> {
    assertSafeGitRefArg("baseBranch", input.baseBranch);
    const repoPath = resolve(input.repoPath);
    const baseBranch = normalizeBranchName(input.baseBranch);
    const train = input.train;
    const adoptionId = input.adoptionId?.trim() || null;
    const commitMessage = (
      input.commitMessage ??
      `Adopt integration train ${train.id} (${train.members.length} members) into ${baseBranch}`
    ).trim();

    const lockKey = await resolvePhysicalRepoLockKey(repoPath, input.repoId ?? repoPath, {
      ...(input.signal ? { signal: input.signal } : {}),
    });

    return this.semaphores.runExclusive(
      lockKey,
      async () => {
        const cmdOpts = {
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        };

        const localBaseRes = await runGit(
          repoPath,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${baseBranch}^{commit}`],
          { ...cmdOpts, allowNonZero: true },
        );
        const baseBranchExistsLocally =
          localBaseRes.exitCode === 0 && localBaseRes.stdout.trim().length > 0;
        const localBaseCommit = baseBranchExistsLocally ? localBaseRes.stdout.trim() : null;

        let adoptionReceiptPath: string | null = null;
        if (adoptionId) {
          adoptionReceiptPath = await this.resolveTrainAdoptionReceiptPath(repoPath, adoptionId);
          if (baseBranchExistsLocally && localBaseCommit) {
            const matched = await this.tryReadMatchingTrainAdoptionReceipt(
              adoptionReceiptPath,
              adoptionId,
              train.id,
              baseBranch,
              repoPath,
              localBaseCommit,
              cmdOpts,
            );
            if (matched) {
              return matched;
            }
          }
        }

        const { checkpointCommits, checkedOutBaseWorktrees } =
          await this.validateAdoptIntegrationTrainLocked(
            repoPath,
            baseBranch,
            baseBranchExistsLocally,
            localBaseCommit,
            input,
            cmdOpts,
          );
        if (!train.baseSha || !train.combinedTreeHash) {
          throw new VerificationAdoptGateError(
            "UNVERIFIED_RUN",
            `Cannot adopt integration train ${train.id}: missing baseSha/combinedTreeHash`,
          );
        }

        const identityEnv = await buildTrainCommitIdentityEnv(repoPath);
        const parentArgs = ["-p", train.baseSha];
        for (const cpSha of checkpointCommits) {
          parentArgs.push("-p", cpSha);
        }
        const commitRes = await runGit(
          repoPath,
          ["commit-tree", train.combinedTreeHash, ...parentArgs, "-m", commitMessage],
          { ...cmdOpts, env: identityEnv },
        );
        const newCommit = commitRes.stdout.trim();

        const committedTreeRes = await runGit(
          repoPath,
          ["rev-parse", "--verify", `${newCommit}^{tree}`],
          cmdOpts,
        );
        if (committedTreeRes.stdout.trim() !== train.combinedTreeHash) {
          throw new Error(
            `Adopted train commit ${newCommit} tree (${committedTreeRes.stdout.trim()}) does not match combinedTreeHash (${train.combinedTreeHash})`,
          );
        }

        if (adoptionId && adoptionReceiptPath) {
          await this.persistTrainAdoptionReceipt(adoptionReceiptPath, {
            adoptionId,
            trainId: train.id,
            baseBranch,
            status: "pending",
            previousBaseCommit: train.baseSha,
            adoptedCommit: newCommit,
            combinedTreeHash: train.combinedTreeHash,
          });
        }

        const pushTarget = checkedOutBaseWorktrees[0] ?? repoPath;
        await runGit(
          repoPath,
          [
            "push",
            "--quiet",
            "--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack",
            `--force-with-lease=refs/heads/${baseBranch}:${train.baseSha}`,
            pushTarget,
            `${newCommit}:refs/heads/${baseBranch}`,
          ],
          cmdOpts,
        );

        if (adoptionId && adoptionReceiptPath) {
          await this.persistTrainAdoptionReceipt(adoptionReceiptPath, {
            adoptionId,
            trainId: train.id,
            baseBranch,
            status: "committed",
            previousBaseCommit: train.baseSha,
            adoptedCommit: newCommit,
            combinedTreeHash: train.combinedTreeHash,
          });
        }

        return {
          adoptedCommit: newCommit,
          mergedIntoBranch: baseBranch,
          combinedTreeHash: train.combinedTreeHash,
        };
      },
      input.signal,
    );
  }

  /**
   * Read-only preflight validating all IntegrationTrain PR gates and remote base match before
   * pushing or creating any PRs (used by mixed cross-repo linked PR creation).
   */
  async preflightCreateIntegrationTrainPullRequest(
    input: CreateIntegrationTrainPullRequestInput,
  ): Promise<void> {
    const repoPath = resolve(input.repoPath);
    const title = input.title.trim();
    if (title.length === 0) {
      throw new Error("Pull request title must not be empty");
    }
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", input.baseBranch).replace(
      /^refs\/heads\//,
      "",
    );
    const remote = assertNonEmptyFlagSafe("remote", input.remote ?? "origin");
    const lockKey = await resolvePhysicalRepoLockKey(repoPath, input.repoId, {
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const cmdOpts = {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    };
    await this.semaphores.runExclusive(
      lockKey,
      async () => {
        await this.validateCreateIntegrationTrainPullRequestLocked(
          repoPath,
          baseBranch,
          remote,
          input,
          cmdOpts,
        );
      },
      input.signal,
    );
  }

  private async validateCreateIntegrationTrainPullRequestLocked(
    repoPath: string,
    baseBranch: string,
    remote: string,
    input: CreateIntegrationTrainPullRequestInput,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<{
    readonly checkpointCommits: readonly string[];
    readonly baseRemote: string;
  }> {
    const { train } = input;
    if (train.status !== "passed") {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot create PR for integration train ${train.id}: train status must be "passed" (got ${train.status})`,
      );
    }
    if (!train.adoptable) {
      throw new VerificationAdoptGateError(
        "NOT_ADOPTABLE",
        `Cannot create PR for integration train ${train.id}: train is not adoptable`,
      );
    }
    if (!train.baseSha || !train.combinedTreeHash) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot create PR for integration train ${train.id}: missing baseSha/combinedTreeHash`,
      );
    }
    if (input.verificationSpec.commands.length === 0) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot create PR for integration train ${train.id}: verificationSpec has no commands`,
      );
    }
    if (train.specHash !== input.verificationSpec.specHash) {
      throw new VerificationAdoptGateError(
        "STALE_SPEC",
        `Cannot create PR for integration train ${train.id}: specHash (${train.specHash}) differs from current (${input.verificationSpec.specHash})`,
      );
    }
    if (input.verificationRun) {
      if (input.verificationRun.status !== "passed" || !input.verificationRun.adoptable) {
        throw new VerificationAdoptGateError(
          "NOT_ADOPTABLE",
          `Cannot create PR for integration train ${train.id}: verificationRun ${input.verificationRun.id} is not adoptable`,
        );
      }
      if (input.verificationRun.specHash !== input.verificationSpec.specHash) {
        throw new VerificationAdoptGateError(
          "STALE_SPEC",
          `Cannot create PR for integration train ${train.id}: verificationRun specHash mismatch`,
        );
      }
    }

    const memberChecks: readonly (IntegrationTrainAdoptMemberInput | IntegrationTrainMember)[] =
      input.members && input.members.length > 0 ? input.members : train.members;
    if (memberChecks.length === 0) {
      throw new VerificationAdoptGateError(
        "UNVERIFIED_RUN",
        `Cannot create PR for integration train ${train.id}: no members`,
      );
    }

    const checkpointCommits = await this.verifyMembersLiveTreesLocked(
      repoPath,
      memberChecks,
      train.members,
      cmdOpts,
    );

    const baseRemote = await this.resolveRemoteNameForBase(
      repoPath,
      baseBranch,
      remote,
      cmdOpts,
      input.baseRemoteRef,
    );
    const lsRemoteRes = await this.runRunnerChecked(
      "git",
      ["ls-remote", "--heads", baseRemote, `refs/heads/${baseBranch}`],
      repoPath,
      cmdOpts,
    );
    const expectedSuffix = `\trefs/heads/${baseBranch}`;
    let currentRemoteBaseSha = "";
    for (const line of lsRemoteRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.endsWith(expectedSuffix)) {
        currentRemoteBaseSha = trimmed.slice(0, trimmed.length - expectedSuffix.length).trim();
        break;
      }
    }
    if (!currentRemoteBaseSha) {
      throw new VerificationAdoptGateError(
        "STALE_REMOTE_BASE",
        `Remote ${baseRemote} has no branch refs/heads/${baseBranch}`,
      );
    }
    if (currentRemoteBaseSha !== train.baseSha) {
      throw new VerificationAdoptGateError(
        "STALE_REMOTE_BASE",
        `Remote ${baseRemote} refs/heads/${baseBranch} (${currentRemoteBaseSha}) does not match train baseSha (${train.baseSha})`,
      );
    }
    return { checkpointCommits, baseRemote };
  }

  /**
   * Pushes `refs/anyprojects/pr-heads/train-<trainId>` -> `refs/heads/anyprojects/train-<trainId>`
   * without moving any local worker branches and creates/updates 1 integrated PR via `gh`.
   */
  async createIntegrationTrainPullRequest(
    input: CreateIntegrationTrainPullRequestInput,
  ): Promise<CreateIntegrationTrainPullRequestResult> {
    const repoPath = resolve(input.repoPath);
    const title = input.title.trim();
    if (title.length === 0) {
      throw new Error("Pull request title must not be empty");
    }
    const baseBranch = assertNonEmptyFlagSafe("baseBranch", input.baseBranch).replace(
      /^refs\/heads\//,
      "",
    );
    const remote = assertNonEmptyFlagSafe("remote", input.remote ?? "origin");
    const train = input.train;
    const branchName = buildTrainRemoteBranchName(train.id);
    const prHeadRef = buildTrainPrHeadRefName(train.id);

    const lockKey = await resolvePhysicalRepoLockKey(repoPath, input.repoId, {
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const cmdOpts = {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    };

    const { verifiedPrCommit, baseRepoSpecifier, baseHost, headOwner, headRepoName, isCrossRepo } =
      await this.semaphores.runExclusive(
        lockKey,
        async () => {
          const { checkpointCommits, baseRemote } =
            await this.validateCreateIntegrationTrainPullRequestLocked(
              repoPath,
              baseBranch,
              remote,
              input,
              cmdOpts,
            );
          if (!train.combinedTreeHash || !train.baseSha) {
            throw new VerificationAdoptGateError(
              "UNVERIFIED_RUN",
              `Cannot create PR for integration train ${train.id}: missing baseSha/combinedTreeHash`,
            );
          }

          const prevPrHeadRes = await runGit(
            repoPath,
            ["rev-parse", "--verify", "--quiet", `${prHeadRef}^{commit}`],
            { ...cmdOpts, allowNonZero: true },
          );
          const prevPrHeadSha =
            prevPrHeadRes.exitCode === 0 && prevPrHeadRes.stdout.trim().length > 0
              ? prevPrHeadRes.stdout.trim()
              : null;

          const commitParents: string[] = ["-p", train.baseSha];
          for (const cpSha of checkpointCommits) {
            commitParents.push("-p", cpSha);
          }
          if (
            prevPrHeadSha &&
            prevPrHeadSha !== train.baseSha &&
            !checkpointCommits.includes(prevPrHeadSha)
          ) {
            commitParents.push("-p", prevPrHeadSha);
          }

          const identityEnv = await buildTrainCommitIdentityEnv(repoPath);
          const commitRes = await runGit(
            repoPath,
            ["commit-tree", train.combinedTreeHash, ...commitParents, "-m", title],
            { ...cmdOpts, env: identityEnv },
          );
          const verifiedPrCommit = commitRes.stdout.trim();

          const treeCheckRes = await runGit(
            repoPath,
            ["rev-parse", "--verify", `${verifiedPrCommit}^{tree}`],
            cmdOpts,
          );
          if (treeCheckRes.stdout.trim() !== train.combinedTreeHash) {
            throw new Error(
              `Train PR commit ${verifiedPrCommit} tree (${treeCheckRes.stdout.trim()}) does not match combinedTreeHash (${train.combinedTreeHash})`,
            );
          }

          await runGit(repoPath, ["update-ref", prHeadRef, verifiedPrCommit], cmdOpts);

          const pushDest = input.pushTargetUrl
            ? assertNonEmptyFlagSafe("pushTargetUrl", input.pushTargetUrl)
            : remote;
          await this.runRunnerChecked(
            "git",
            ["push", pushDest, `${verifiedPrCommit}:refs/heads/${branchName}`],
            repoPath,
            cmdOpts,
          );

          const baseUrlRes = await this.runRunner(
            "git",
            ["remote", "get-url", baseRemote],
            repoPath,
            cmdOpts,
          );
          const headUrlRes = await this.runRunner(
            "git",
            ["remote", "get-url", remote],
            repoPath,
            cmdOpts,
          );
          const baseTarget =
            baseUrlRes.exitCode === 0 ? parseGitHubRepoTarget(baseUrlRes.stdout) : null;
          const headTarget =
            headUrlRes.exitCode === 0 ? parseGitHubRepoTarget(headUrlRes.stdout) : null;
          const [hOwner = "", hRepo = ""] = headTarget ? headTarget.ownerRepo.split("/") : [];

          return {
            verifiedPrCommit,
            baseRepoSpecifier: baseTarget?.repoSpecifier ?? null,
            baseHost: baseTarget?.host ?? null,
            headOwner: hOwner,
            headRepoName: hRepo,
            isCrossRepo: Boolean(
              baseTarget && headTarget && baseTarget.repoSpecifier !== headTarget.repoSpecifier,
            ),
          };
        },
        input.signal,
      );

    if (input.hasExistingOpenPr && input.existingPrUrl) {
      return {
        trainId: train.id,
        repoId: input.repoId,
        prUrl: input.existingPrUrl,
        branchName,
        baseBranch,
        title,
        updated: true,
        verifiedPrCommit,
        createdAt: this.now(),
      };
    }

    const expectedHeadOwnerRepo =
      headOwner && headRepoName ? `${headOwner}/${headRepoName}`.toLowerCase() : null;
    const listArgs = [
      "pr",
      "list",
      ...(baseRepoSpecifier ? ["--repo", baseRepoSpecifier] : []),
      "--base",
      baseBranch,
      "--head",
      branchName,
      "--state",
      "open",
      "--json",
      "url,headRepository,headRepositoryOwner,headRefOid",
      "--limit",
      "100",
    ];
    const listRes = await this.runRunner("gh", listArgs, repoPath, cmdOpts);
    if (listRes.exitCode === 0 && !listRes.executionError && listRes.stdout.trim()) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(listRes.stdout);
      } catch {
        parsed = null;
      }
      if (Array.isArray(parsed)) {
        for (const entry of parsed as Array<{
          url?: unknown;
          headRefOid?: unknown;
          headRepository?: { name?: unknown } | null;
          headRepositoryOwner?: { login?: unknown } | null;
        }>) {
          if (typeof entry?.url !== "string" || entry.url.trim().length === 0) {
            continue;
          }
          if (expectedHeadOwnerRepo) {
            const ownerLogin =
              typeof entry.headRepositoryOwner?.login === "string"
                ? entry.headRepositoryOwner.login.trim()
                : "";
            const repoName =
              typeof entry.headRepository?.name === "string"
                ? entry.headRepository.name.trim()
                : "";
            if (
              !ownerLogin ||
              !repoName ||
              `${ownerLogin}/${repoName}`.toLowerCase() !== expectedHeadOwnerRepo
            ) {
              continue;
            }
          }
          const headRefOid =
            typeof entry.headRefOid === "string" && entry.headRefOid.trim().length > 0
              ? entry.headRefOid.trim()
              : null;
          if (!headRefOid || headRefOid !== verifiedPrCommit) {
            continue;
          }
          return {
            trainId: train.id,
            repoId: input.repoId,
            prUrl: entry.url.trim(),
            branchName,
            baseBranch,
            title,
            updated: true,
            verifiedPrCommit,
            createdAt: this.now(),
          };
        }
      }
    }

    let prUrl: string;
    if (isCrossRepo && baseRepoSpecifier && baseHost && headOwner && headRepoName) {
      const ownerRepo = baseRepoSpecifier.slice(baseHost.length + 1);
      const ghRes = await this.runRunnerChecked(
        "gh",
        [
          "api",
          "--hostname",
          baseHost,
          "--method",
          "POST",
          `repos/${ownerRepo}/pulls`,
          "-f",
          `title=${title}`,
          "-f",
          `body=${input.body}`,
          "-f",
          `base=${baseBranch}`,
          "-f",
          `head=${headOwner}:${branchName}`,
          "-f",
          `head_repo=${headRepoName}`,
          "-F",
          `draft=${input.draft ? "true" : "false"}`,
        ],
        repoPath,
        cmdOpts,
      );
      const created = JSON.parse(ghRes.stdout) as { html_url?: string };
      prUrl = parsePullRequestUrl(created.html_url ?? "");
    } else {
      const ghRes = await this.runRunnerChecked(
        "gh",
        [
          "pr",
          "create",
          ...(baseRepoSpecifier ? ["--repo", baseRepoSpecifier] : []),
          "--base",
          baseBranch,
          "--head",
          branchName,
          "--title",
          title,
          "--body",
          input.body,
          ...(input.draft ? ["--draft"] : []),
        ],
        repoPath,
        cmdOpts,
      );
      prUrl = parsePullRequestUrl(ghRes.stdout);
    }

    return {
      trainId: train.id,
      repoId: input.repoId,
      prUrl,
      branchName,
      baseBranch,
      title,
      updated: false,
      verifiedPrCommit,
      createdAt: this.now(),
    };
  }

  private async verifyMembersLiveTreesLocked(
    repoPath: string,
    memberChecks: readonly (IntegrationTrainAdoptMemberInput | IntegrationTrainMember)[],
    trainMembers: readonly IntegrationTrainMember[],
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<string[]> {
    const trainMemberByThread = new Map<string, IntegrationTrainMember>();
    for (const tm of trainMembers) {
      trainMemberByThread.set(tm.threadId, tm);
    }

    const checkpointCommits: string[] = [];
    for (const member of memberChecks) {
      const cpRef = member.checkpointRef.trim();
      const [cpCommitRes, cpTreeRes] = await Promise.all([
        runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${cpRef}^{commit}`], {
          ...cmdOpts,
          allowNonZero: true,
        }),
        runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${cpRef}^{tree}`], {
          ...cmdOpts,
          allowNonZero: true,
        }),
      ]);
      if (
        cpCommitRes.exitCode !== 0 ||
        cpTreeRes.exitCode !== 0 ||
        !cpCommitRes.stdout.trim() ||
        !cpTreeRes.stdout.trim()
      ) {
        throw new VerificationAdoptGateError(
          "MISSING_CHECKPOINT",
          `Failed to resolve checkpointRef ${JSON.stringify(cpRef)} for thread ${member.threadId}`,
        );
      }
      const cpCommit = cpCommitRes.stdout.trim();
      const cpTree = cpTreeRes.stdout.trim();

      const expectedHeadTree =
        member.headTreeHash ?? trainMemberByThread.get(member.threadId)?.headTreeHash ?? cpTree;

      if (cpTree !== expectedHeadTree) {
        throw new VerificationAdoptGateError(
          "STALE_HEAD_TREE",
          `Member ${member.threadId} checkpoint tree (${cpTree}) differs from verified headTreeHash (${expectedHeadTree})`,
        );
      }

      const worktreePath =
        "worktreePath" in member && member.worktreePath ? resolve(member.worktreePath) : null;
      if (worktreePath) {
        if (!existsSync(worktreePath)) {
          throw new VerificationAdoptGateError(
            "STALE_HEAD_TREE",
            `Member worktree ${worktreePath} for thread ${member.threadId} does not exist`,
          );
        }
        const liveSnapshot = await stageCleanWorktreeTreeUnlocked({
          worktreePath,
          ...(cmdOpts.signal ? { signal: cmdOpts.signal } : {}),
          ...(cmdOpts.timeoutMs !== undefined ? { timeoutMs: cmdOpts.timeoutMs } : {}),
        });
        if (liveSnapshot.treeSha !== expectedHeadTree) {
          throw new VerificationAdoptGateError(
            "STALE_HEAD_TREE",
            `Member ${member.threadId} live worktree tree (${liveSnapshot.treeSha}) differs from verified headTreeHash (${expectedHeadTree})`,
          );
        }
      }

      checkpointCommits.push(cpCommit);
    }
    return checkpointCommits;
  }

  private async resolveRemoteNameForBase(
    cwd: string,
    baseBranch: string,
    fallbackRemote: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
    baseRemoteRef?: string | null,
  ): Promise<string> {
    const explicit = baseRemoteRef?.trim() || null;
    if (explicit) {
      const stripped = explicit.startsWith("refs/remotes/")
        ? explicit.slice("refs/remotes/".length)
        : explicit;
      const remotesRes = await runGit(cwd, ["remote"], { ...cmdOpts, allowNonZero: true });
      if (remotesRes.exitCode === 0) {
        const remotes = remotesRes.stdout
          .split(/\r?\n/)
          .map((r) => r.trim())
          .filter(Boolean)
          .sort((a, b) => b.length - a.length);
        const matched = remotes.find((r) => stripped.startsWith(`${r}/`));
        if (matched) {
          return matched;
        }
      }
      if (stripped.includes("/")) {
        return stripped.slice(0, stripped.indexOf("/"));
      }
    }
    const branchRemoteRes = await runGit(cwd, ["config", "--get", `branch.${baseBranch}.remote`], {
      ...cmdOpts,
      allowNonZero: true,
    });
    const branchRemote = branchRemoteRes.exitCode === 0 ? branchRemoteRes.stdout.trim() : "";
    if (branchRemote.length > 0 && branchRemote !== "." && !branchRemote.startsWith("-")) {
      return branchRemote;
    }
    return fallbackRemote;
  }

  private runRunner(
    file: string,
    args: readonly string[],
    cwd: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) {
    return this.runner(file, args, {
      cwd,
      ...(cmdOpts.signal ? { signal: cmdOpts.signal } : {}),
      ...(cmdOpts.timeoutMs !== undefined ? { timeoutMs: cmdOpts.timeoutMs } : {}),
    });
  }

  private async runRunnerChecked(
    file: string,
    args: readonly string[],
    cwd: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) {
    const res = await this.runRunner(file, args, cwd, cmdOpts);
    if (res.exitCode !== 0 || res.executionError) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      throw new Error(`${file} ${args.join(" ")} failed: ${detail}`);
    }
    return res;
  }

  private async resolveTrainAdoptionReceiptPath(
    repoPath: string,
    adoptionId: string,
  ): Promise<string> {
    const fast = await resolveGitPathsFast(repoPath);
    let commonDir = fast?.commonDirRealpath ?? null;
    if (commonDir === null) {
      const commonDirRes = await runGit(repoPath, ["rev-parse", "--git-common-dir"]);
      const rawCommonDir = resolve(repoPath, commonDirRes.stdout.trim());
      commonDir = await realpath(rawCommonDir).catch(() => rawCommonDir);
    }
    const digest = createHash("sha256").update(`train:${adoptionId}`).digest("hex");
    return join(commonDir, "anyprojects", "adoptions", `${digest}.json`);
  }

  private async tryReadMatchingTrainAdoptionReceipt(
    receiptPath: string,
    adoptionId: string,
    trainId: string,
    baseBranch: string,
    repoPath: string,
    localBaseCommit: string,
    cmdOpts: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<AdoptIntegrationTrainMergeResult | null> {
    try {
      const raw = await readFile(receiptPath, "utf8");
      const rec = JSON.parse(raw) as Partial<TrainAdoptionReceipt>;
      if (
        rec.adoptionId !== adoptionId ||
        rec.trainId !== trainId ||
        rec.baseBranch !== baseBranch ||
        typeof rec.adoptedCommit !== "string" ||
        typeof rec.combinedTreeHash !== "string"
      ) {
        return null;
      }
      if (rec.status === "pending" && localBaseCommit === rec.previousBaseCommit) {
        return null;
      }
      const ancRes = await runGit(
        repoPath,
        ["merge-base", "--is-ancestor", rec.adoptedCommit, localBaseCommit],
        { ...cmdOpts, allowNonZero: true },
      );
      if (ancRes.exitCode !== 0) {
        return null;
      }
      const result: AdoptIntegrationTrainMergeResult = {
        adoptedCommit: rec.adoptedCommit,
        mergedIntoBranch: baseBranch,
        combinedTreeHash: rec.combinedTreeHash,
      };
      if (rec.status === "pending" && typeof rec.previousBaseCommit === "string") {
        await this.persistTrainAdoptionReceipt(receiptPath, {
          adoptionId,
          trainId,
          baseBranch,
          status: "committed",
          previousBaseCommit: rec.previousBaseCommit,
          adoptedCommit: rec.adoptedCommit,
          combinedTreeHash: rec.combinedTreeHash,
        }).catch(() => undefined);
      }
      return result;
    } catch {
      return null;
    }
  }

  private async persistTrainAdoptionReceipt(
    receiptPath: string,
    receipt: TrainAdoptionReceipt,
  ): Promise<void> {
    await mkdir(dirname(receiptPath), { recursive: true });
    const tmpPath = `${receiptPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmpPath, JSON.stringify(receipt), "utf8");
    await rename(tmpPath, receiptPath);
  }
}
