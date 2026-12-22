import { createHash } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  computeVerificationSpecHash,
  computeWorkspaceManifestHash,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  type MediaArtifact,
  type TrustLevel,
  type VerificationCommandSpec,
  type VerificationSandboxMode,
  type WorkspaceManifestEntry,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { MediaCasStore } from "../media/cas-store.js";
import {
  isControlKeyName,
  overlapsDaemonSecrets,
  SECRET_PATH_DENIAL,
} from "../security/secret-paths.js";
import {
  assertVerificationRootOutsideDataDir,
  resolveRealpathOrAncestor,
  resolveSandboxBackend,
  runCommandsInVerificationSandbox,
  sandboxApprovalReason,
} from "../verification/sandbox.js";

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
  dataDir?: string,
): Promise<LiveWorkspaceManifest> {
  const realRoot = await realpath(resolve(workspaceDir));
  if (dataDir && overlapsDaemonSecrets(realRoot, resolveRealpathOrAncestor(dataDir)))
    throw new Error(SECRET_PATH_DENIAL);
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
      if (isControlKeyName(entry.name)) throw new Error(SECRET_PATH_DENIAL);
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

async function copyVerifiedManifestEntries(params: {
  readonly sourceRoot: string;
  readonly targetRoot: string;
  readonly entries: readonly WorkspaceManifestEntry[];
  readonly expectedManifestSha256: string;
}): Promise<void> {
  for (const entry of params.entries) {
    const srcPath = join(params.sourceRoot, entry.path);
    const srcStat = await lstat(srcPath);
    if (srcStat.isSymbolicLink() || !srcStat.isFile() || (await realpath(srcPath)) !== srcPath) {
      throw new Error(`Workspace entry ${entry.path} changed to non-regular file during staging`);
    }
    const dstPath = join(params.targetRoot, entry.path);
    await mkdir(dirname(dstPath), { recursive: true, mode: 0o700 });
    await copyFile(srcPath, dstPath);
    await chmod(dstPath, entry.executable ? 0o755 : 0o644);
  }
  const copiedManifest = await computeLiveWorkspaceManifest(params.targetRoot);
  if (copiedManifest.manifestSha256 !== params.expectedManifestSha256) {
    throw new Error(
      `Workspace files changed after manifest computation (${copiedManifest.manifestSha256} !== ${params.expectedManifestSha256})`,
    );
  }
}

async function stageVerifiedManifestSnapshot(params: {
  readonly workspaceDir: string;
  readonly entries: readonly WorkspaceManifestEntry[];
  readonly expectedManifestSha256: string;
  readonly stageParentDir: string;
}): Promise<string> {
  const snapshotDir = await mkdtemp(join(params.stageParentDir, ".ws-snapshot-"));
  try {
    await copyVerifiedManifestEntries({
      sourceRoot: params.workspaceDir,
      targetRoot: snapshotDir,
      entries: params.entries,
      expectedManifestSha256: params.expectedManifestSha256,
    });
    return snapshotDir;
  } catch (err) {
    await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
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
  readonly casStore?: MediaCasStore;
  readonly artifactGlobs?: readonly string[];
  readonly harvestMedia?: boolean;
  readonly onMediaHarvested?: (
    mediaArtifacts: readonly MediaArtifact[],
    harvestWarnings: readonly string[],
    releaseLeases: () => void,
  ) => void;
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

  const manifest = await computeLiveWorkspaceManifest(options.workspaceDir, options.dataDir);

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

  const backend = await resolveSandboxBackend(options.osSandboxAvailableOverride);
  const osSandboxAvailable = backend !== "unsandboxed";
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

  const reason = sandboxApprovalReason(backend, approvalReasons);
  const approvalSatisfied =
    approvalMatchesSnapshot &&
    (approvedSnapshot.reasons === reason ||
      (backend === "unsandboxed" && approvedSnapshot.reasons == null));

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

  const snapshotDir = await stageVerifiedManifestSnapshot({
    workspaceDir: manifest.workspaceDir,
    entries: manifest.entries,
    expectedManifestSha256: manifest.manifestSha256,
    stageParentDir: realVerifyRoot,
  });

  try {
    const effectiveCasStore =
      options.harvestMedia === false
        ? null
        : (options.casStore ?? new MediaCasStore({ dataDir: options.dataDir }));

    const execRes = await runCommandsInVerificationSandbox({
      runId: options.runId,
      threadId: options.threadId,
      // Materialize directly from the verified immutable snapshot without passing through Git
      // so `.gitattributes` / `core.autocrlf` cannot alter approved bytes.
      materializeWorkspace: async (targetWorkspaceDir) => {
        await copyVerifiedManifestEntries({
          sourceRoot: snapshotDir,
          targetRoot: targetWorkspaceDir,
          entries: manifest.entries,
          expectedManifestSha256: manifest.manifestSha256,
        });
      },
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
      harvestMedia: effectiveCasStore
        ? {
            casStore: effectiveCasStore,
            projectId: options.projectId,
            repoId: null,
            source: { kind: "workspace_verification", runId: options.runId },
            trustLevel,
            ...(options.artifactGlobs !== undefined
              ? { artifactGlobs: options.artifactGlobs }
              : {}),
            now,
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
      ...(harvestWarnings.length > 0 ? { harvestWarnings } : {}),
      startedAt,
      endedAt: now(),
    };
  } finally {
    await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
