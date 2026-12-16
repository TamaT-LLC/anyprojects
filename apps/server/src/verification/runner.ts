import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_VERIFICATION_COMMAND_STAGES,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  EMPTY_TEST_DELTA_SUMMARY,
  type PlanNodeStage,
  type RepositoryVerificationSpec,
  type TestDeltaSummary,
  type TrustLevel,
  type VerificationRequestedScope,
  type VerificationRun,
  type VerificationSandboxMode,
} from "@anyprojects/contracts";
import {
  buildVerifiedRefName,
  createIsolatedGitEnv,
  defaultRepoSemaphorePool,
  GitCheckpointService,
  parseGitUserIdentityConfig,
  type RepoSemaphorePool,
  resolvePhysicalRepoLockKey,
} from "../git/checkpoint.js";
import { GitHubPrService } from "../git/pr.js";
import { normalizeBranchName } from "../git/worktree.js";
import { isOsSandboxAvailable, runCommandsInVerificationSandbox } from "./sandbox.js";
import { computeTestDeltaSummary } from "./test-delta.js";

const execFileAsync = promisify(execFile);
const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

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

async function buildVerificationCommitIdentityEnv(repoPath: string): Promise<NodeJS.ProcessEnv> {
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
    env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL ?? "verify@anyprojects.local";
    env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL ?? "verify@anyprojects.local";
  }
  return env;
}

export interface VerificationRunnerOptions {
  readonly semaphores?: RepoSemaphorePool;
  readonly checkpoints?: GitCheckpointService;
  readonly prs?: GitHubPrService;
  readonly now?: () => number;
}

export interface ApprovedVerificationSnapshot {
  readonly mergedTreeHash: string;
  readonly baseSha?: string | null;
  readonly specHash: string;
  readonly sandboxMode: VerificationSandboxMode;
  readonly requestedScope: VerificationRequestedScope;
  readonly reasons?: string | null;
}

export interface RunVerificationOptions {
  readonly runId: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly repoPath: string;
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly worktreePath?: string | null;
  readonly checkpointRef: string | null;
  readonly captureManualCheckpointIfChanged?: boolean;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly baseTarget?: "local" | "remote";
  readonly remote?: string;
  readonly spec: RepositoryVerificationSpec;
  readonly requestedScope?: VerificationRequestedScope;
  readonly planStage?: PlanNodeStage | null;
  readonly trustLevel?: TrustLevel;
  readonly lockUpstreamTests?: boolean;
  readonly lockedTestPaths?: readonly string[];
  readonly contractCheckpointRef?: string | null;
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
  readonly onManualCheckpointCaptured?: (info: {
    readonly checkpointRef: string;
    readonly commitSha: string;
    readonly headTreeHash: string;
  }) => Promise<void> | void;
  readonly onVerificationStarted?: (info: {
    readonly baseRef: string | null;
    readonly baseSha: string;
    readonly headTreeHash: string;
    readonly checkpointRef: string;
    readonly manualCheckpointCaptured: boolean;
  }) => Promise<void> | void;
  readonly onApprovalRequired?: (info: {
    readonly baseRef: string | null;
    readonly baseSha: string;
    readonly headTreeHash: string;
    readonly mergedTreeHash: string;
    readonly verifiedCommitSha: string;
    readonly testDelta: TestDeltaSummary;
    readonly sandboxMode: VerificationSandboxMode;
    readonly reason: string;
  }) => Promise<void> | void;
  readonly onLogOutput?: (logBuffer: Buffer) => Promise<string | null> | string | null;
}

export class VerificationRunner {
  readonly semaphores: RepoSemaphorePool;
  readonly checkpoints: GitCheckpointService;
  readonly prs: GitHubPrService;
  private readonly now: () => number;

  constructor(options: VerificationRunnerOptions = {}) {
    this.semaphores = options.semaphores ?? defaultRepoSemaphorePool;
    this.checkpoints = options.checkpoints ?? new GitCheckpointService(this.semaphores);
    this.prs = options.prs ?? new GitHubPrService({ semaphores: this.semaphores });
    this.now = options.now ?? (() => Date.now());
  }

  async run(options: RunVerificationOptions): Promise<VerificationRun> {
    const startedAt = this.now();
    const repoPath = resolve(options.repoPath);
    const baseTarget = options.baseTarget ?? "local";
    const requestedScope: VerificationRequestedScope =
      options.requestedScope ??
      (options.planStage === "contract" ? "contract_partial" : "full_adoptable");
    const trustLevel: TrustLevel = options.trustLevel ?? "trusted";

    const makeTerminal = (
      overrides: Partial<VerificationRun> & Pick<VerificationRun, "status">,
    ): VerificationRun => ({
      id: options.runId,
      projectId: options.projectId,
      repoId: options.repoId,
      threadId: options.threadId,
      turnId: options.turnId ?? null,
      checkpointRef: overrides.checkpointRef ?? options.checkpointRef ?? "",
      baseRef: overrides.baseRef ?? null,
      baseTarget,
      baseSha: overrides.baseSha ?? null,
      headTreeHash: overrides.headTreeHash ?? null,
      mergedTreeHash: overrides.mergedTreeHash ?? null,
      verifiedCommitSha: overrides.verifiedCommitSha ?? null,
      specHash: options.spec.specHash,
      requestedScope,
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

    // Reject contradictory scope/stage combinations before executing anything (INV-EVD-002).
    if (options.planStage === "contract" && options.requestedScope === "full_adoptable") {
      return makeTerminal({
        status: "error",
        errorKind: "invalid_verification_scope",
      });
    }

    const targetCommands =
      requestedScope === "contract_partial"
        ? options.spec.commands.filter((cmd) =>
            (cmd.stages ?? DEFAULT_VERIFICATION_COMMAND_STAGES).includes("contract"),
          )
        : options.spec.commands;

    if (targetCommands.length === 0) {
      return makeTerminal({
        status: "error",
        errorKind: "no_commands_for_stage",
      });
    }

    // Step 1: Optional manual checkpoint capture when live worktree tree differs from latestCheckpointRef
    let effectiveCheckpointRef = options.checkpointRef?.trim() || "";
    let manualCheckpointCaptured = false;
    let resolvedHeadTreeHash: string | null = null;
    let resolvedCheckpointCommitSha: string | null = null;

    const isApprovedReRun = Boolean(options.humanApproved || options.approvedSnapshot);
    if (
      options.worktreePath &&
      existsSync(options.worktreePath) &&
      options.captureManualCheckpointIfChanged === true &&
      !isApprovedReRun
    ) {
      const manualRes = await this.checkpoints.captureManualCheckpoint({
        repoId: options.repoId,
        worktreePath: options.worktreePath,
        threadId: options.threadId,
        runId: options.runId,
        latestCheckpointRef: effectiveCheckpointRef || null,
      });
      if (!manualRes.ok) {
        // Resolve baseSha & headTreeHash if available so the SQLite CHECK constraint on
        // `status = 'unmergeable'` (`base_sha IS NOT NULL AND head_tree_hash IS NOT NULL`) holds.
        const cmdOpts = options.signal ? { signal: options.signal } : undefined;
        const cleanBaseBranch = normalizeBranchName(options.baseBranch);
        const [baseRes, headTreeRes] = await Promise.all([
          runGit(
            repoPath,
            ["rev-parse", "--verify", "--quiet", `refs/heads/${cleanBaseBranch}^{commit}`],
            { ...cmdOpts, allowNonZero: true },
          ),
          effectiveCheckpointRef
            ? runGit(
                repoPath,
                ["rev-parse", "--verify", "--quiet", `${effectiveCheckpointRef}^{tree}`],
                { ...cmdOpts, allowNonZero: true },
              )
            : runGit(options.worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], {
                ...cmdOpts,
                allowNonZero: true,
              }),
        ]);
        const resolvedBase = baseRes.exitCode === 0 ? baseRes.stdout.trim() || null : null;
        const resolvedTree = headTreeRes.exitCode === 0 ? headTreeRes.stdout.trim() || null : null;
        return makeTerminal({
          status: resolvedBase && resolvedTree ? "unmergeable" : "error",
          checkpointRef: effectiveCheckpointRef,
          baseRef: resolvedBase ? `refs/heads/${cleanBaseBranch}` : null,
          baseSha: resolvedBase,
          headTreeHash: resolvedTree,
          errorKind: "merge_conflict_unresolved",
          conflictingFiles: manualRes.conflictedPaths,
        });
      }
      effectiveCheckpointRef = manualRes.checkpointRef;
      resolvedHeadTreeHash = manualRes.treeSha;
      resolvedCheckpointCommitSha = manualRes.commitSha;
      if (manualRes.captured) {
        manualCheckpointCaptured = true;
        await options.onManualCheckpointCaptured?.({
          checkpointRef: manualRes.checkpointRef,
          commitSha: manualRes.commitSha,
          headTreeHash: manualRes.treeSha,
        });
      }
    }

    if (!effectiveCheckpointRef) {
      return makeTerminal({
        status: "error",
        errorKind: "checkpoint_unavailable",
      });
    }

    // Step 2: Under Semaphore(1), resolve baseRef/baseSha, headTreeHash, 1-step merge-tree, and pin verified ref
    const lockKey = await resolvePhysicalRepoLockKey(repoPath, options.repoId, {
      ...(options.signal ? { signal: options.signal } : {}),
    });

    type MergePrepOutcome =
      | {
          readonly kind: "ready";
          readonly baseRef: string | null;
          readonly baseSha: string;
          readonly headTreeHash: string;
          readonly mergedTreeHash: string;
          readonly verifiedCommitSha: string;
        }
      | { readonly kind: "terminal"; readonly run: VerificationRun };

    const prepOutcome = await this.semaphores.runExclusive<MergePrepOutcome>(
      lockKey,
      async () => {
        const cmdOpts = options.signal ? { signal: options.signal } : undefined;
        if (!resolvedCheckpointCommitSha || !resolvedHeadTreeHash) {
          const [cpCommitRes, cpTreeRes] = await Promise.all([
            runGit(
              repoPath,
              ["rev-parse", "--verify", "--quiet", `${effectiveCheckpointRef}^{commit}`],
              {
                ...cmdOpts,
                allowNonZero: true,
              },
            ),
            runGit(
              repoPath,
              ["rev-parse", "--verify", "--quiet", `${effectiveCheckpointRef}^{tree}`],
              {
                ...cmdOpts,
                allowNonZero: true,
              },
            ),
          ]);
          if (
            cpCommitRes.exitCode !== 0 ||
            cpTreeRes.exitCode !== 0 ||
            !cpCommitRes.stdout.trim() ||
            !cpTreeRes.stdout.trim()
          ) {
            return {
              kind: "terminal",
              run: makeTerminal({
                status: "error",
                checkpointRef: effectiveCheckpointRef,
                errorKind: "checkpoint_unavailable",
              }),
            };
          }
          resolvedCheckpointCommitSha = cpCommitRes.stdout.trim();
          resolvedHeadTreeHash = cpTreeRes.stdout.trim();
        }

        let baseRef: string | null = null;
        let baseSha: string | null = null;
        const cleanBaseBranch = normalizeBranchName(options.baseBranch);

        if (baseTarget === "remote") {
          try {
            const fetched = await this.prs.fetchRemoteBaseBranchUnlocked({
              repoPath,
              baseBranch: cleanBaseBranch,
              ...(options.remote ? { fallbackRemote: options.remote } : {}),
              ...(options.baseRemoteRef !== undefined
                ? { baseRemoteRef: options.baseRemoteRef }
                : {}),
              ...(cmdOpts ? { cmdOpts } : {}),
            });
            baseRef = fetched.remoteRef;
            baseSha = fetched.baseSha;
          } catch {
            return {
              kind: "terminal",
              run: makeTerminal({
                status: "error",
                checkpointRef: effectiveCheckpointRef,
                headTreeHash: resolvedHeadTreeHash,
                errorKind: "git_fetch_error",
              }),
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
          } else if (options.baseRemoteRef?.trim()) {
            const explicitRef = options.baseRemoteRef.trim();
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
            const defaultRemoteRef = `refs/remotes/${options.remote ?? "origin"}/${cleanBaseBranch}`;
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
            run: makeTerminal({
              status: "error",
              checkpointRef: effectiveCheckpointRef,
              headTreeHash: resolvedHeadTreeHash,
              errorKind: "base_ref_not_found",
            }),
          };
        }

        await options.onVerificationStarted?.({
          baseRef,
          baseSha,
          headTreeHash: resolvedHeadTreeHash,
          checkpointRef: effectiveCheckpointRef,
          manualCheckpointCaptured,
        });

        const mergeRes = await runGit(
          repoPath,
          ["merge-tree", "--write-tree", "-z", "--name-only", baseSha, effectiveCheckpointRef],
          { ...cmdOpts, allowNonZero: true, trimOutput: false },
        );
        const fields = mergeRes.stdout.split("\0");
        const treeOid = fields[0]?.trim() ?? "";

        if (mergeRes.execFailed || mergeRes.exitCode > 1 || !HEX_OID_RE.test(treeOid)) {
          return {
            kind: "terminal",
            run: makeTerminal({
              status: "error",
              checkpointRef: effectiveCheckpointRef,
              baseRef,
              baseSha,
              headTreeHash: resolvedHeadTreeHash,
              errorKind: "git_merge_tree_error",
            }),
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
            run: makeTerminal({
              status: "unmergeable",
              checkpointRef: effectiveCheckpointRef,
              baseRef,
              baseSha,
              headTreeHash: resolvedHeadTreeHash,
              conflictingFiles,
            }),
          };
        }

        // Pin merged tree via commit-tree into refs/anyprojects/verified/<threadId>/<runId> to guard against git gc
        const identityEnv = await buildVerificationCommitIdentityEnv(repoPath);
        const commitTreeRes = await runGit(
          repoPath,
          [
            "commit-tree",
            treeOid,
            "-p",
            baseSha,
            "-p",
            resolvedCheckpointCommitSha,
            "-m",
            `anyprojects verified thread=${options.threadId} run=${options.runId}`,
          ],
          { ...cmdOpts, env: identityEnv },
        );
        const verifiedCommitSha = commitTreeRes.stdout.trim();
        const verifiedRef = buildVerifiedRefName(options.threadId, options.runId);
        await runGit(repoPath, ["update-ref", verifiedRef, verifiedCommitSha], cmdOpts);

        return {
          kind: "ready",
          baseRef,
          baseSha,
          headTreeHash: resolvedHeadTreeHash,
          mergedTreeHash: treeOid,
          verifiedCommitSha,
        };
      },
      options.signal,
    );

    if (prepOutcome.kind === "terminal") {
      return prepOutcome.run;
    }

    const { baseRef, baseSha, headTreeHash, mergedTreeHash, verifiedCommitSha } = prepOutcome;

    // Step 3: Compute deterministic TestDeltaSummary (incl. 3-way locked test check)
    const deltaRes = await computeTestDeltaSummary({
      repoPath,
      repoId: options.repoId,
      baseSha,
      mergedTreeHash,
      surfaceGlobs: options.spec.surfaceGlobs,
      testGlobs: options.spec.testGlobs,
      ...(options.lockUpstreamTests !== undefined
        ? { lockUpstreamTests: options.lockUpstreamTests }
        : {}),
      ...(options.lockedTestPaths ? { lockedTestPaths: options.lockedTestPaths } : {}),
      ...(options.contractCheckpointRef !== undefined
        ? { contractCheckpointRef: options.contractCheckpointRef }
        : {}),
      semaphores: this.semaphores,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!deltaRes.ok) {
      if (deltaRes.status === "unmergeable") {
        return makeTerminal({
          status: "unmergeable",
          checkpointRef: effectiveCheckpointRef,
          baseRef,
          baseSha,
          headTreeHash,
          mergedTreeHash,
          verifiedCommitSha,
          conflictingFiles: deltaRes.conflictingFiles,
        });
      }
      return makeTerminal({
        status: "error",
        checkpointRef: effectiveCheckpointRef,
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        errorKind: deltaRes.errorKind,
      });
    }

    const { testDelta } = deltaRes;
    if (testDelta.upstreamLockedTestsTouched) {
      return makeTerminal({
        status: "failed",
        failureKind: "locked_tests_touched",
        checkpointRef: effectiveCheckpointRef,
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        testDelta,
      });
    }

    // Step 4: Check approval gate BEFORE running any command
    const osSandboxAvailable = isOsSandboxAvailable(options.osSandboxAvailableOverride);
    const sandboxMode: VerificationSandboxMode = osSandboxAvailable
      ? "os_sandbox"
      : "human_approved_unsandboxed";
    const hasFullNetwork = targetCommands.some(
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

    const approvedSnapshot = options.approvedSnapshot ?? null;
    const approvalMatchesSnapshot =
      approvedSnapshot !== null &&
      approvedSnapshot.mergedTreeHash === mergedTreeHash &&
      approvedSnapshot.specHash === options.spec.specHash &&
      approvedSnapshot.sandboxMode === sandboxMode &&
      approvedSnapshot.requestedScope === requestedScope &&
      (approvedSnapshot.baseSha === undefined ||
        approvedSnapshot.baseSha === null ||
        approvedSnapshot.baseSha === baseSha);

    const reason = approvalReasons.join(",");
    const approvalSatisfied =
      approvalMatchesSnapshot &&
      (approvedSnapshot.reasons === undefined ||
        approvedSnapshot.reasons === null ||
        approvedSnapshot.reasons === reason);

    if (approvalReasons.length > 0 && !approvalSatisfied) {
      await options.onApprovalRequired?.({
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        testDelta,
        sandboxMode,
        reason,
      });
      return makeTerminal({
        status: "awaiting_approval",
        checkpointRef: effectiveCheckpointRef,
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        testDelta,
        sandboxMode,
        endedAt: null,
      });
    }

    // Step 5: Materialize mergedTreeHash outside <dataDir> and execute commands inside sandbox + process-shim
    const execRes = await runCommandsInVerificationSandbox({
      runId: options.runId,
      threadId: options.threadId,
      repoPath,
      mergedTreeHash,
      commands: targetCommands,
      dataDir: options.dataDir,
      verifyRoot: options.verifyRoot,
      processScope: options.processScope,
      ...(options.daemonPorts ? { daemonPorts: options.daemonPorts } : {}),
      ...(options.blockedSocketPaths ? { blockedSocketPaths: options.blockedSocketPaths } : {}),
      ...(options.osSandboxAvailableOverride !== undefined
        ? { osSandboxAvailable: options.osSandboxAvailableOverride }
        : {}),
      sandboxMode,
      ...(options.hostEnv ? { hostEnv: options.hostEnv } : {}),
      ...(options.shimPath ? { shimPath: options.shimPath } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const logBlobSha256 = options.onLogOutput ? await options.onLogOutput(execRes.logBuffer) : null;

    const allSpecCommandsExecuted =
      options.spec.commands.length > 0 &&
      options.spec.commands.every((cmd) => execRes.executedCommandIds.includes(cmd.id));

    const adoptable =
      execRes.status === "passed" &&
      requestedScope === "full_adoptable" &&
      allSpecCommandsExecuted &&
      !testDelta.upstreamLockedTestsTouched;

    return {
      id: options.runId,
      projectId: options.projectId,
      repoId: options.repoId,
      threadId: options.threadId,
      turnId: options.turnId ?? null,
      checkpointRef: effectiveCheckpointRef,
      baseRef,
      baseTarget,
      baseSha,
      headTreeHash,
      mergedTreeHash,
      verifiedCommitSha,
      specHash: options.spec.specHash,
      requestedScope,
      adoptable,
      executedCommandIds: execRes.executedCommandIds,
      status: execRes.status,
      failureKind: execRes.failureKind,
      exitCode: execRes.exitCode,
      failedCommandId: execRes.failedCommandId,
      errorKind: execRes.errorKind,
      logBlobSha256,
      logDigest: execRes.logDigest,
      testDelta,
      conflictingFiles: [],
      sandboxMode,
      envFingerprint: execRes.envFingerprint,
      startedAt,
      endedAt: this.now(),
    };
  }
}
