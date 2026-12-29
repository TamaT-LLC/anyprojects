import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  DEFAULT_VERIFICATION_COMMAND_STAGES,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  EMPTY_TEST_DELTA_SUMMARY,
  type MediaArtifact,
  type PlanNodeStage,
  type ProofMode,
  type RedGreenProof,
  type RepositoryVerificationSpec,
  type TestDeltaSummary,
  type TrustLevel,
  type VerificationCommandSpec,
  type VerificationRequestedScope,
  type VerificationRun,
  type VerificationSandboxMode,
} from "@anyprojects/contracts";
import {
  buildVerifiedRefName,
  chunkPathsByByteBudget,
  createIsolatedGitEnv,
  defaultRepoSemaphorePool,
  GitCheckpointService,
  parseGitUserIdentityConfig,
  type RepoSemaphorePool,
  resolvePhysicalRepoLockKey,
} from "../git/checkpoint.js";
import { execGit, gitArgs, gitExecutable } from "../git/git-command.js";
import { GitHubPrService } from "../git/pr.js";
import { normalizeBranchName } from "../git/worktree.js";
import { MediaCasStore } from "../media/cas-store.js";
import {
  resolveSandboxBackend,
  runCommandsInVerificationSandbox,
  sandboxApprovalReason,
} from "./sandbox.js";
import { computeTestDeltaSummary } from "./test-delta.js";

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
    const { stdout, stderr } = await execGit(args, {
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

async function runGitUpdateIndexInfo(
  cwd: string,
  env: NodeJS.ProcessEnv,
  records: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (records.length === 0) {
    return;
  }
  const payload = `${records.join("\0")}\0`;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(gitExecutable(), gitArgs(["update-index", "-z", "--index-info"]), {
      windowsHide: true,
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(signal ? { signal } : {}),
    });
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (err?: Error) => {
      if (!settled) {
        settled = true;
        if (err) {
          rejectPromise(err);
        } else {
          resolvePromise();
        }
      }
    };
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      if (code === 0) {
        finish();
      } else {
        const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
        finish(new Error(`git update-index -z --index-info failed (exit ${code}): ${detail}`));
      }
    });
    child.stdin.end(payload, "utf8");
  });
}

async function constructRedTreeHash(params: {
  readonly repoPath: string;
  readonly baseSha: string;
  readonly mergedTreeHash: string;
  readonly reproTestPaths: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<string> {
  const { repoPath, baseSha, mergedTreeHash, reproTestPaths, signal } = params;
  const cmdOpts = signal ? { signal } : {};
  const commonRes = await runGit(repoPath, ["rev-parse", "--git-common-dir"], cmdOpts);
  const rawCommonDir = commonRes.stdout.trim();
  const absCommonDir = isAbsolute(rawCommonDir) ? rawCommonDir : resolve(repoPath, rawCommonDir);
  const realCommonDir = await realpath(absCommonDir);

  const tmpIdxDir = await mkdtemp(join(tmpdir(), "anyprojects-red-idx-"));
  const tmpIdxPath = join(tmpIdxDir, "index");
  try {
    const env: NodeJS.ProcessEnv = {
      ...createIsolatedGitEnv(),
      GIT_DIR: realCommonDir,
      GIT_INDEX_FILE: tmpIdxPath,
    };
    await runGit(repoPath, ["read-tree", `${baseSha}^{tree}`], { ...cmdOpts, env });

    const indexInfoRecords: string[] = [];
    const seenPaths = new Set<string>();
    for (const chunk of chunkPathsByByteBudget(reproTestPaths)) {
      const lsRes = await runGit(
        repoPath,
        ["--literal-pathspecs", "ls-tree", "-r", "-z", mergedTreeHash, "--", ...chunk],
        { ...cmdOpts, env, trimOutput: false },
      );
      for (const record of lsRes.stdout.split("\0")) {
        if (record.length === 0) {
          continue;
        }
        const tabIdx = record.indexOf("\t");
        if (tabIdx <= 0) {
          continue;
        }
        const meta = record.slice(0, tabIdx).trim().split(/\s+/);
        const mode = meta[0] ?? "";
        const oid = meta[2] ?? "";
        const filePath = record.slice(tabIdx + 1);
        if (mode && oid && filePath) {
          indexInfoRecords.push(`${mode} ${oid}\t${filePath}`);
          seenPaths.add(filePath);
        }
      }
    }

    if (seenPaths.size === 0) {
      throw new Error(
        `None of the reproduction test paths (${reproTestPaths.join(", ")}) were found in mergedTreeHash ${mergedTreeHash}`,
      );
    }

    await runGitUpdateIndexInfo(repoPath, env, indexInfoRecords, signal);
    const writeRes = await runGit(repoPath, ["write-tree"], { ...cmdOpts, env });
    const redTreeHash = writeRes.stdout.trim();
    if (!HEX_OID_RE.test(redTreeHash)) {
      throw new Error(`Invalid redTreeHash produced by git write-tree: ${redTreeHash}`);
    }
    return redTreeHash;
  } finally {
    await rm(tmpIdxDir, { recursive: true, force: true });
  }
}

export interface VerificationRunnerOptions {
  readonly semaphores?: RepoSemaphorePool;
  readonly checkpoints?: GitCheckpointService;
  readonly prs?: GitHubPrService;
  readonly casStore?: MediaCasStore;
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
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
  readonly trustLevel?: TrustLevel;
  readonly lockUpstreamTests?: boolean;
  readonly lockedTestPaths?: readonly string[];
  readonly scopeHints?: readonly string[];
  readonly scopeParentRefs?: readonly string[];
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
  readonly casStore?: MediaCasStore;
  readonly harvestMedia?: boolean;
  readonly onMediaHarvested?: (
    mediaArtifacts: readonly MediaArtifact[],
    harvestWarnings: readonly string[],
    releaseLeases: () => void,
  ) => void;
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
  private readonly casStore: MediaCasStore | undefined;
  private readonly now: () => number;

  constructor(options: VerificationRunnerOptions = {}) {
    this.semaphores = options.semaphores ?? defaultRepoSemaphorePool;
    this.checkpoints = options.checkpoints ?? new GitCheckpointService(this.semaphores);
    this.prs = options.prs ?? new GitHubPrService({ semaphores: this.semaphores });
    this.casStore = options.casStore;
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
      ...(options.scopeHints
        ? { scopeHints: options.scopeHints, scopeParentRefs: options.scopeParentRefs ?? [] }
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
    if (testDelta.outOfScopePaths?.length || testDelta.upstreamLockedTestsTouched) {
      return makeTerminal({
        status: "failed",
        failureKind: testDelta.outOfScopePaths?.length ? null : "locked_tests_touched",
        checkpointRef: effectiveCheckpointRef,
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        testDelta,
      });
    }

    const proofMode: ProofMode = options.proofMode ?? "standard";
    const redGreenRequired = proofMode === "red_green";
    const reproTestPaths = [...(testDelta.touchedTestPaths ?? [])];
    // Never treat all commands as repro commands when reproCommandIds is omitted/empty;
    // otherwise a prerequisite command failing in Red (e.g. build) would falsely count as Red proof.
    let reproCommands: readonly VerificationCommandSpec[] = redGreenRequired ? [] : targetCommands;
    const missingRequestedReproIds: string[] = [];
    if (redGreenRequired && options.reproCommandIds && options.reproCommandIds.length > 0) {
      const targetById = new Map(targetCommands.map((cmd) => [cmd.id, cmd]));
      const matchedSet = new Set<string>();
      for (const reqId of options.reproCommandIds) {
        const found = targetById.get(reqId);
        if (found) {
          matchedSet.add(found.id);
        } else {
          missingRequestedReproIds.push(reqId);
        }
      }
      reproCommands = targetCommands.filter((cmd) => matchedSet.has(cmd.id));
    }
    const reproIdSet = new Set(reproCommands.map((cmd) => cmd.id));
    let maxReproIdx = -1;
    for (let i = 0; i < targetCommands.length; i += 1) {
      const cmd = targetCommands[i];
      if (cmd && reproIdSet.has(cmd.id)) {
        maxReproIdx = i;
      }
    }
    const redPhaseCommands =
      maxReproIdx >= 0 ? targetCommands.slice(0, maxReproIdx + 1) : reproCommands;
    const resolvedReproCommandIds =
      reproCommands.length > 0 && missingRequestedReproIds.length === 0
        ? reproCommands.map((cmd) => cmd.id)
        : [...(options.reproCommandIds ?? [])];

    if (redGreenRequired && reproTestPaths.length === 0) {
      const proof: RedGreenProof = {
        required: true,
        satisfied: false,
        reproCommandIds: resolvedReproCommandIds,
        reproTestPaths: [],
        baseSha,
        redTreeHash: null,
        mergedTreeHash,
        redExitCode: null,
        greenExitCode: null,
        failureReason: "missing_repro_test_paths",
      };
      return makeTerminal({
        status: "failed",
        errorKind: "missing_repro_test_paths",
        checkpointRef: effectiveCheckpointRef,
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        testDelta,
        redGreenProof: proof,
      });
    }

    if (redGreenRequired && (reproCommands.length === 0 || missingRequestedReproIds.length > 0)) {
      const failureReason =
        missingRequestedReproIds.length > 0
          ? `missing_repro_commands:${missingRequestedReproIds.join(",")}`
          : "missing_repro_commands";
      const proof: RedGreenProof = {
        required: true,
        satisfied: false,
        reproCommandIds: resolvedReproCommandIds,
        reproTestPaths,
        baseSha,
        redTreeHash: null,
        mergedTreeHash,
        redExitCode: null,
        greenExitCode: null,
        failureReason,
      };
      return makeTerminal({
        status: "failed",
        errorKind: "missing_repro_commands",
        checkpointRef: effectiveCheckpointRef,
        baseRef,
        baseSha,
        headTreeHash,
        mergedTreeHash,
        verifiedCommitSha,
        testDelta,
        redGreenProof: proof,
      });
    }

    // Step 4: Check approval gate BEFORE running any command
    const backend = await resolveSandboxBackend(options.osSandboxAvailableOverride);
    const osSandboxAvailable = backend !== "unsandboxed";
    const sandboxMode: VerificationSandboxMode = osSandboxAvailable
      ? "os_sandbox"
      : "human_approved_unsandboxed";
    const commandsToCheckForNetwork = redGreenRequired
      ? [...new Set([...targetCommands, ...reproCommands])]
      : targetCommands;
    const hasFullNetwork = commandsToCheckForNetwork.some(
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

    const reason = sandboxApprovalReason(backend, approvalReasons);
    const approvalSatisfied =
      approvalMatchesSnapshot &&
      (approvedSnapshot.reasons === reason ||
        (backend === "unsandboxed" && approvedSnapshot.reasons == null));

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

    // Step 5: Optional Red-phase verification for proofMode === "red_green"
    let redTreeHash: string | null = null;
    let redExitCode: number | null = null;
    let redLogBuffer: Buffer | null = null;

    if (redGreenRequired) {
      redTreeHash = await this.semaphores.runExclusive(
        lockKey,
        () =>
          constructRedTreeHash({
            repoPath,
            baseSha,
            mergedTreeHash,
            reproTestPaths,
            ...(options.signal ? { signal: options.signal } : {}),
          }),
        options.signal,
      );

      const redExecRes = await runCommandsInVerificationSandbox({
        runId: `${options.runId}-red`,
        threadId: options.threadId,
        repoPath,
        mergedTreeHash: redTreeHash,
        commands: redPhaseCommands,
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
        harvestMedia: false,
      });
      redLogBuffer = redExecRes.logBuffer;

      if (redExecRes.status === "error") {
        const logBlobSha256 = options.onLogOutput
          ? await options.onLogOutput(redExecRes.logBuffer)
          : null;
        return makeTerminal({
          status: "error",
          checkpointRef: effectiveCheckpointRef,
          baseRef,
          baseSha,
          headTreeHash,
          mergedTreeHash,
          verifiedCommitSha,
          executedCommandIds: redExecRes.executedCommandIds,
          exitCode: redExecRes.exitCode,
          failedCommandId: redExecRes.failedCommandId,
          errorKind: redExecRes.errorKind,
          logBlobSha256,
          logDigest: redExecRes.logDigest,
          testDelta,
          sandboxMode,
          envFingerprint: redExecRes.envFingerprint,
          redGreenProof: {
            required: true,
            satisfied: false,
            reproCommandIds: resolvedReproCommandIds,
            reproTestPaths,
            baseSha,
            redTreeHash,
            mergedTreeHash,
            redExitCode: redExecRes.exitCode,
            greenExitCode: null,
            failureReason: redExecRes.errorKind ?? "red_sandbox_error",
          },
        });
      }

      if (redExecRes.status === "passed" || redExecRes.exitCode === 0) {
        const logBlobSha256 = options.onLogOutput
          ? await options.onLogOutput(redExecRes.logBuffer)
          : null;
        return makeTerminal({
          status: "failed",
          errorKind: "red_passed_on_base",
          checkpointRef: effectiveCheckpointRef,
          baseRef,
          baseSha,
          headTreeHash,
          mergedTreeHash,
          verifiedCommitSha,
          executedCommandIds: redExecRes.executedCommandIds,
          exitCode: 0,
          failedCommandId: null,
          logBlobSha256,
          logDigest: redExecRes.logDigest,
          testDelta,
          sandboxMode,
          envFingerprint: redExecRes.envFingerprint,
          redGreenProof: {
            required: true,
            satisfied: false,
            reproCommandIds: resolvedReproCommandIds,
            reproTestPaths,
            baseSha,
            redTreeHash,
            mergedTreeHash,
            redExitCode: 0,
            greenExitCode: null,
            failureReason: "red_passed_on_base",
          },
        });
      }

      if (
        redExecRes.failureKind === "timeout" ||
        redExecRes.failureKind === "signal" ||
        redExecRes.exitCode === null
      ) {
        const logBlobSha256 = options.onLogOutput
          ? await options.onLogOutput(redExecRes.logBuffer)
          : null;
        return makeTerminal({
          status: "failed",
          failureKind: redExecRes.failureKind,
          checkpointRef: effectiveCheckpointRef,
          baseRef,
          baseSha,
          headTreeHash,
          mergedTreeHash,
          verifiedCommitSha,
          executedCommandIds: redExecRes.executedCommandIds,
          exitCode: redExecRes.exitCode,
          failedCommandId: redExecRes.failedCommandId,
          logBlobSha256,
          logDigest: redExecRes.logDigest,
          testDelta,
          sandboxMode,
          envFingerprint: redExecRes.envFingerprint,
          redGreenProof: {
            required: true,
            satisfied: false,
            reproCommandIds: resolvedReproCommandIds,
            reproTestPaths,
            baseSha,
            redTreeHash,
            mergedTreeHash,
            redExitCode: redExecRes.exitCode,
            greenExitCode: null,
            failureReason:
              redExecRes.failureKind === "timeout"
                ? "red_timed_out"
                : redExecRes.failureKind === "signal"
                  ? "red_signaled"
                  : "red_non_exit_failure",
          },
        });
      }

      if (!redExecRes.failedCommandId || !reproIdSet.has(redExecRes.failedCommandId)) {
        const logBlobSha256 = options.onLogOutput
          ? await options.onLogOutput(redExecRes.logBuffer)
          : null;
        const failedPrereqReason = redExecRes.failedCommandId
          ? `red_prerequisite_failed:${redExecRes.failedCommandId}`
          : "red_prerequisite_failed";
        return makeTerminal({
          status: "failed",
          errorKind: "red_prerequisite_failed",
          checkpointRef: effectiveCheckpointRef,
          baseRef,
          baseSha,
          headTreeHash,
          mergedTreeHash,
          verifiedCommitSha,
          executedCommandIds: redExecRes.executedCommandIds,
          exitCode: redExecRes.exitCode,
          failedCommandId: redExecRes.failedCommandId,
          logBlobSha256,
          logDigest: redExecRes.logDigest,
          testDelta,
          sandboxMode,
          envFingerprint: redExecRes.envFingerprint,
          redGreenProof: {
            required: true,
            satisfied: false,
            reproCommandIds: resolvedReproCommandIds,
            reproTestPaths,
            baseSha,
            redTreeHash,
            mergedTreeHash,
            redExitCode: redExecRes.exitCode,
            greenExitCode: null,
            failureReason: failedPrereqReason,
          },
        });
      }

      redExitCode = redExecRes.exitCode;
    }

    // Step 6: Materialize mergedTreeHash outside <dataDir> and execute commands inside sandbox + process-shim
    const effectiveCasStore =
      options.harvestMedia === false
        ? null
        : (options.casStore ?? this.casStore ?? new MediaCasStore({ dataDir: options.dataDir }));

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
      harvestMedia: effectiveCasStore
        ? {
            casStore: effectiveCasStore,
            projectId: options.projectId,
            repoId: options.repoId,
            source: { kind: "repository_verification", runId: options.runId },
            trustLevel,
            ...(options.spec.artifactGlobs !== undefined
              ? { artifactGlobs: options.spec.artifactGlobs }
              : {}),
            now: this.now,
          }
        : false,
    });

    const harvestedMedia = execRes.harvestedMedia ?? [];
    const harvestWarnings = execRes.harvestWarnings ?? [];
    const releaseLeases = execRes.releaseMediaLeases ?? (() => {});
    if (options.onMediaHarvested) {
      options.onMediaHarvested(harvestedMedia, harvestWarnings, releaseLeases);
    } else {
      releaseLeases();
    }

    const combinedLogBuffer =
      redLogBuffer !== null
        ? Buffer.concat([
            Buffer.from("=== [red-phase] base + repro tests ===\n", "utf8"),
            redLogBuffer,
            Buffer.from("\n=== [green-phase] merged tree ===\n", "utf8"),
            execRes.logBuffer,
          ])
        : execRes.logBuffer;

    const logBlobSha256 = options.onLogOutput ? await options.onLogOutput(combinedLogBuffer) : null;

    const allSpecCommandsExecuted =
      options.spec.commands.length > 0 &&
      options.spec.commands.every((cmd) => execRes.executedCommandIds.includes(cmd.id));

    const redGreenProof: RedGreenProof | undefined = redGreenRequired
      ? execRes.status === "passed"
        ? {
            required: true,
            satisfied: true,
            reproCommandIds: resolvedReproCommandIds,
            reproTestPaths,
            baseSha,
            redTreeHash,
            mergedTreeHash,
            redExitCode,
            greenExitCode: 0,
            failureReason: null,
          }
        : {
            required: true,
            satisfied: false,
            reproCommandIds: resolvedReproCommandIds,
            reproTestPaths,
            baseSha,
            redTreeHash,
            mergedTreeHash,
            redExitCode,
            greenExitCode: execRes.exitCode,
            failureReason: execRes.errorKind ?? execRes.failureKind ?? "green_failed",
          }
      : undefined;

    const adoptable =
      execRes.status === "passed" &&
      requestedScope === "full_adoptable" &&
      allSpecCommandsExecuted &&
      !testDelta.upstreamLockedTestsTouched &&
      (!redGreenRequired || Boolean(redGreenProof?.satisfied));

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
      ...(redGreenProof !== undefined ? { redGreenProof } : {}),
      ...(harvestWarnings.length > 0 ? { harvestWarnings } : {}),
      startedAt,
      endedAt: this.now(),
    };
  }
}
