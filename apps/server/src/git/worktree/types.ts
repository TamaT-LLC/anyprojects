import type {
  DiffFileEntry,
  DiffFileStatus,
  ProjectRepository,
  RepositoryVerificationSpec,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadDiffScope,
  TrustLevel,
  VerificationRun,
} from "@anyprojects/contracts";
import type { RepoSemaphorePool } from "../checkpoint.js";

export type {
  DiffFileEntry,
  DiffFileStatus,
  ProjectRepository,
  ThreadConflictInfo,
  ThreadDiffPayload,
};

export interface GitExecOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type GitCommandObserver = (args: readonly string[], cwd: string) => void;

export class WorktreeBranchDeleteError extends Error {
  readonly branchName: string;
  readonly worktreeRemoved: boolean;

  constructor(branchName: string, worktreeRemoved: boolean, message: string) {
    super(message);
    this.name = "WorktreeBranchDeleteError";
    this.branchName = branchName;
    this.worktreeRemoved = worktreeRemoved;
  }
}

export interface GitWorktreeServiceOptions {
  readonly semaphores?: RepoSemaphorePool;
  readonly onGitCommand?: GitCommandObserver;
}

export interface CreateWorktreeOptions {
  readonly onStartup?: (phase: "waiting_on_lock" | "running_setup" | null) => Promise<void>;
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly slug: string;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly fromCommit?: string;
  readonly worktreeCopyPaths?: readonly string[];
  readonly trustLevel?: TrustLevel;
  readonly copyMaxEntries?: number;
  readonly copyTimeoutMs?: number;
  readonly setupScript?: string | null;
  readonly setupTimeoutMs?: number;
}

export interface WorktreeCreationResult {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly baseCommit: string;
  readonly alreadyExisted: boolean;
  readonly setupOutput?: string;
  readonly setupExitCode?: number;
}

export interface CreateCoordinatorReadOnlyWorktreeOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly baseBranch: string;
  readonly fromCommit?: string;
  readonly directoryName?: string;
}

export interface CreateDetachedReadOnlyWorktreeOptions {
  readonly onStartup?: (phase: "waiting_on_lock" | "running_setup" | null) => Promise<void>;
  readonly refresh?: boolean;
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreesRoot: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly baseBranch: string;
  readonly fromCommit?: string;
  readonly directoryName?: string;
}

export interface CoordinatorWorktreeCreationResult {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: null;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly alreadyExisted: boolean;
}

export interface AdoptWorktreeBranchOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly winnerBranch: string;
  readonly winnerCheckpointRef?: string | null;
  readonly worktreePath?: string | null;
  readonly commitMessage?: string;
  readonly adoptionId?: string;
  readonly verificationSpec?: RepositoryVerificationSpec | null;
  readonly verificationRun?: VerificationRun | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AdoptWorktreeBranchResult {
  readonly adoptedCommit: string;
  /** 検証したツリーから採用コミットを作った場合のみ。再試行でも元の run を保持する。 */
  readonly verificationRunId?: string;
  readonly mergedIntoBranch: string;
  readonly fastForward: boolean;
  readonly committedWorktreeChanges: boolean;
}

export interface DirtyWorktreeCheckResult {
  readonly dirty: boolean;
  readonly dirtyPaths: readonly string[];
  readonly reverted: boolean;
  readonly rawStatus: string;
}

export interface GitSummaryOptions {
  readonly repoPath: string;
  readonly refRange?: string;
  readonly maxCommits?: number;
}

export interface GitSummaryResult {
  readonly log: string;
  readonly diffStat: string;
  readonly statusShort: string;
}

export interface GitDiffOptions {
  readonly repoPath: string;
  readonly baseRef: string;
  readonly targetRef?: string;
  readonly path?: string;
  readonly statOnly?: boolean;
  readonly maxBytes?: number;
}

export interface GitDiffResult {
  readonly baseSha: string;
  readonly targetSha: string;
  readonly diff: string;
  readonly truncated: boolean;
  readonly byteLength: number;
}

export interface DiffStatOptions {
  readonly repoPath: string;
  readonly baseCommit: string;
  readonly headRef: string;
}

export interface DiffStatResult {
  readonly stat: string;
  readonly changedFiles: readonly string[];
}

export interface RemoveWorktreeOptions {
  readonly cleanup?: {
    readonly checkpointSafe: boolean;
    readonly root: string;
    readonly projectId: string;
    readonly isIdle: () => boolean;
  };
  readonly pruneMergedBranchName?: string | null;
  readonly repoPath: string;
  readonly repoId?: string;
  readonly worktreePath: string;
  readonly branchName?: string | null;
  readonly force?: boolean;
}

export interface RemoveWorktreeResult {
  readonly removed: boolean;
  readonly pruned: boolean;
  readonly deletedBranch: boolean;
}

export interface ExtractDiffOptions {
  readonly scope?: ThreadDiffScope;
  readonly repoPath: string;
  readonly threadId?: string;
  readonly worktreePath?: string;
  readonly repoId?: string;
  readonly baseCommit: string;
  readonly headRef: string;
  readonly maxPatchBytes?: number;
}

export interface CheckpointConflictInput {
  readonly threadId: string;
  readonly checkpointRef: string;
}

export interface DetectAllWorktreeConflictsOptions {
  readonly repoPath: string;
  readonly repoId?: string;
  readonly baseCommit: string;
  readonly checkpoints: readonly CheckpointConflictInput[];
}

export interface DetectAllConflictsResult {
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly evaluatedPairs: number;
  readonly mergeTreeCalls: number;
  readonly skippedPairs: number;
}
