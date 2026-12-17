import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  computeVerificationSpecHash,
  computeWorkspaceManifestHash,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  type TrustLevel,
  type VerificationCommandSpec,
  type VerificationSandboxMode,
  type WorkspaceManifestEntry,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import {
  assertVerificationRootOutsideDataDir,
  isOsSandboxAvailable,
  runCommandsInVerificationSandbox,
} from "../verification/sandbox.js";
import { chunkPathsByByteBudget, createIsolatedGitEnv } from "./checkpoint.js";

const execFileAsync = promisify(execFile);

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isExcludedWorkspaceEntryName(name: string): boolean {
  return name === ".git" || name === "node_modules" || name.startsWith(".anyprojects");
}

async function computeFileSha256Hex(absPath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(absPath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export interface LiveWorkspaceManifest {
  readonly workspaceDir: string;
  readonly entries: readonly WorkspaceManifestEntry[];
  readonly manifestSha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/**
 * Computes a deterministic manifest of regular files in a Non-Git workspace directory
 * (excluding `.git`, `node_modules`, and `.anyprojects*`) sorted by POSIX relative path,
 * along with its `manifestSha256` computed via `computeWorkspaceManifestHash`.
 */
export async function computeLiveWorkspaceManifest(
  workspaceDir: string,
): Promise<LiveWorkspaceManifest> {
  const realRoot = await realpath(resolve(workspaceDir));
  const entries: WorkspaceManifestEntry[] = [];

  const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
    const dirEntries: Dirent[] = await readdir(dirPath, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (isExcludedWorkspaceEntryName(entry.name)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const absPath = join(dirPath, entry.name);
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(absPath, relPath);
      } else if (entry.isFile()) {
        const st = await lstat(absPath);
        const sha256 = await computeFileSha256Hex(absPath);
        entries.push({
          path: relPath,
          sha256,
          size: st.size,
          executable: (st.mode & 0o100) !== 0,
        });
      }
    }
  };

  await walk(realRoot, "");
  entries.sort((a, b) => compareCodeUnits(a.path, b.path));

  const manifestSha256 = computeWorkspaceManifestHash(entries);
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);

  return {
    workspaceDir: realRoot,
    entries,
    manifestSha256,
    fileCount: entries.length,
    totalBytes,
  };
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
    const child = spawn("git", ["update-index", "-z", "--index-info"], {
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

async function stageManifestIntoEphemeralGitTree(params: {
  readonly workspaceDir: string;
  readonly entries: readonly WorkspaceManifestEntry[];
  readonly expectedManifestSha256: string;
  readonly stageParentDir: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly stageDir: string; readonly treeHash: string }> {
  const stageDir = await mkdtemp(join(params.stageParentDir, ".ws-stage-"));
  const snapshotDir = join(stageDir, ".ws-snapshot");
  const gitEnv = createIsolatedGitEnv();
  const cmdOpts = {
    cwd: stageDir,
    env: gitEnv,
    maxBuffer: 32 * 1024 * 1024,
    ...(params.signal ? { signal: params.signal } : {}),
  };

  try {
    await execFileAsync("git", ["init", "-q"], cmdOpts);
    const gitDir = join(stageDir, ".git");
    const tmpIndexPath = join(stageDir, ".ws-index");
    const indexEnv: NodeJS.ProcessEnv = {
      ...gitEnv,
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: tmpIndexPath,
    };

    // Copy workspace entries into an isolated snapshot directory, then re-hash and verify
    // against expectedManifestSha256 before feeding git hash-object so concurrent mutations
    // cannot sneak unapproved contents into execution (TOCTOU protection).
    await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
    for (const entry of params.entries) {
      const srcPath = join(params.workspaceDir, entry.path);
      const srcStat = await lstat(srcPath);
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error(`Workspace entry ${entry.path} changed to non-regular file during staging`);
      }
      const dstPath = join(snapshotDir, entry.path);
      await mkdir(dirname(dstPath), { recursive: true, mode: 0o700 });
      await copyFile(srcPath, dstPath);
      await chmod(dstPath, entry.executable ? 0o755 : 0o644);
    }
    const stagedManifest = await computeLiveWorkspaceManifest(snapshotDir);
    if (stagedManifest.manifestSha256 !== params.expectedManifestSha256) {
      throw new Error(
        `Workspace files changed after manifest computation (${stagedManifest.manifestSha256} !== ${params.expectedManifestSha256})`,
      );
    }

    if (params.entries.length === 0) {
      await rm(snapshotDir, { recursive: true, force: true });
      const emptyTreeRes = await execFileAsync("git", ["write-tree"], {
        cwd: stageDir,
        env: indexEnv,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      return { stageDir, treeHash: emptyTreeRes.stdout.trim() };
    }

    const indexInfoRecords: string[] = [];
    for (const chunk of chunkPathsByByteBudget(
      params.entries.map((entry) => join(snapshotDir, entry.path)),
    )) {
      // Match entry order by slicing the corresponding entry objects for this chunk.
      const startIndex = indexInfoRecords.length;
      const hashRes = await execFileAsync("git", ["hash-object", "-w", "--", ...chunk], {
        cwd: stageDir,
        env: indexEnv,
        maxBuffer: 32 * 1024 * 1024,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      const oids = hashRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (oids.length !== chunk.length) {
        throw new Error(
          `git hash-object returned ${oids.length} OIDs for ${chunk.length} workspace files`,
        );
      }
      for (let i = 0; i < chunk.length; i += 1) {
        const entry = params.entries[startIndex + i] as WorkspaceManifestEntry;
        const oid = oids[i] as string;
        const mode = entry.executable ? "100755" : "100644";
        indexInfoRecords.push(`${mode} ${oid}\t${entry.path}`);
      }
    }

    await rm(snapshotDir, { recursive: true, force: true });
    await runGitUpdateIndexInfo(stageDir, indexEnv, indexInfoRecords, params.signal);
    const writeRes = await execFileAsync("git", ["write-tree"], {
      cwd: stageDir,
      env: indexEnv,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return { stageDir, treeHash: writeRes.stdout.trim() };
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export interface ApprovedWorkspaceVerificationSnapshot {
  readonly manifestSha256: string;
  readonly specHash?: string | null;
  readonly sandboxMode: VerificationSandboxMode;
  readonly reasons?: string | null;
}

export interface RunWorkspaceManifestVerificationOptions {
  readonly runId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly workspaceDir: string;
  readonly commands: readonly VerificationCommandSpec[];
  readonly specHash?: string | null;
  readonly trustLevel?: TrustLevel;
  readonly humanApproved?: boolean;
  readonly approvedSnapshot?: ApprovedWorkspaceVerificationSnapshot | null;
  readonly dataDir: string;
  readonly verifyRoot: string;
  readonly processScope: string;
  readonly daemonPorts?: readonly number[];
  readonly blockedSocketPaths?: readonly string[];
  readonly osSandboxAvailableOverride?: boolean;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly shimPath?: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly onApprovalRequired?: (info: {
    readonly manifestSha256: string;
    readonly fileCount: number;
    readonly totalBytes: number;
    readonly sandboxMode: VerificationSandboxMode;
    readonly reason: string;
  }) => Promise<void> | void;
  readonly onLogOutput?: (logBuffer: Buffer) => Promise<string | null> | string | null;
}

/**
 * Verifies a Non-Git workspace via a deterministic SHA-256 file manifest (`AC-804`, `INV-EVD-006`):
 * - Computes live `WorkspaceManifestEntry[]` & `manifestSha256` (excluding `.git`, `node_modules`, `.anyprojects*`).
 * - Gates on `untrusted`, `!osSandboxAvailable`, and `networkMode: "full"` (`awaiting_approval` unless
 *   `approvedSnapshot` matches `manifestSha256 + specHash + sandboxMode + reasons`).
 * - Stages manifest files outside `<dataDir>` via `runCommandsInVerificationSandbox`.
 * - Returns a `WorkspaceVerificationRun` (never a Git `VerificationRun` and never opens Git adopt/PR gates).
 */
export async function runWorkspaceManifestVerification(
  options: RunWorkspaceManifestVerificationOptions,
): Promise<WorkspaceVerificationRun> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const trustLevel: TrustLevel = options.trustLevel ?? "trusted";
  const effectiveSpecHash =
    options.specHash ??
    computeVerificationSpecHash({
      commands: options.commands,
      surfaceGlobs: [],
      testGlobs: [],
    });

  const manifest = await computeLiveWorkspaceManifest(options.workspaceDir);

  if (options.commands.length === 0) {
    return {
      id: options.runId,
      projectId: options.projectId,
      threadId: options.threadId,
      turnId: options.turnId ?? null,
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      commands: options.commands,
      executedCommandIds: [],
      status: "error",
      exitCode: null,
      failedCommandId: null,
      logBlobSha256: null,
      logDigest: null,
      sandboxMode: null,
      startedAt,
      endedAt: now(),
    };
  }

  const osSandboxAvailable = isOsSandboxAvailable(options.osSandboxAvailableOverride);
  const sandboxMode: VerificationSandboxMode = osSandboxAvailable
    ? "os_sandbox"
    : "human_approved_unsandboxed";
  const hasFullNetwork = options.commands.some(
    (cmd) => (cmd.networkMode ?? DEFAULT_VERIFICATION_NETWORK_MODE) === "full",
  );

  const approvalReasons: string[] = [];
  if (trustLevel === "untrusted") {
    approvalReasons.push("untrusted_thread");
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
    approvedSnapshot.manifestSha256 === manifest.manifestSha256 &&
    (approvedSnapshot.specHash === undefined ||
      approvedSnapshot.specHash === null ||
      approvedSnapshot.specHash === effectiveSpecHash) &&
    approvedSnapshot.sandboxMode === sandboxMode;

  const reason = approvalReasons.join(",");
  const approvalSatisfied =
    approvalMatchesSnapshot &&
    (approvedSnapshot.reasons === undefined ||
      approvedSnapshot.reasons === null ||
      approvedSnapshot.reasons === reason);

  if (approvalReasons.length > 0 && !approvalSatisfied) {
    await options.onApprovalRequired?.({
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      sandboxMode,
      reason,
    });
    return {
      id: options.runId,
      projectId: options.projectId,
      threadId: options.threadId,
      turnId: options.turnId ?? null,
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      commands: options.commands,
      executedCommandIds: [],
      status: "awaiting_approval",
      exitCode: null,
      failedCommandId: null,
      logBlobSha256: null,
      logDigest: null,
      sandboxMode,
      startedAt,
      endedAt: null,
    };
  }

  await mkdir(options.verifyRoot, { recursive: true, mode: 0o700 });
  const { realVerifyRoot } = assertVerificationRootOutsideDataDir(
    options.dataDir,
    options.verifyRoot,
  );

  const staged = await stageManifestIntoEphemeralGitTree({
    workspaceDir: manifest.workspaceDir,
    entries: manifest.entries,
    expectedManifestSha256: manifest.manifestSha256,
    stageParentDir: realVerifyRoot,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  try {
    const execRes = await runCommandsInVerificationSandbox({
      runId: options.runId,
      threadId: options.threadId,
      repoPath: staged.stageDir,
      mergedTreeHash: staged.treeHash,
      commands: options.commands,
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

    return {
      id: options.runId,
      projectId: options.projectId,
      threadId: options.threadId,
      turnId: options.turnId ?? null,
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      commands: options.commands,
      executedCommandIds: execRes.executedCommandIds,
      status: execRes.status,
      exitCode: execRes.exitCode,
      failedCommandId: execRes.failedCommandId,
      logBlobSha256,
      logDigest: execRes.logDigest,
      sandboxMode,
      startedAt,
      endedAt: now(),
    };
  } finally {
    await rm(staged.stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
