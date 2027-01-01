import type { ThreadWorktreeInfo } from "./contracts.js";
import type { RawWorktreeRow } from "./row-mappers.js";

export const LATEST_TURN_ORDER = "COALESCE(ordinal, -1) DESC, started_at DESC, rowid DESC";

export const VISIBLE_THREAD_JOIN = `LEFT JOIN projects p ON p.id = th.project_id AND p.library_status = 'active'`;
export const EXCLUDE_GROUP_ROOT =
  "NOT EXISTS (SELECT 1 FROM repo_groups g WHERE g.coordinator_thread_id = th.id)";
export const VISIBLE_THREAD_WHERE = `${EXCLUDE_GROUP_ROOT} AND th.library_status = 'active' AND (th.project_id IS NULL OR p.id IS NOT NULL)`;

/**
 * Compares two strings in SQLite `BINARY` (UTF-8 byte) order.
 * Below 0xD800, UTF-16 code-unit order matches UTF-8 byte order; for surrogates or
 * U+E000..U+FFFF at the first difference, compare UTF-8 bytes directly so U+E000 < U+10000.
 */
function compareSqliteBinary(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      if (ca < 0xd800 && cb < 0xd800) {
        return ca - cb;
      }
      return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    }
  }
  return a.length - b.length;
}

function shouldPreferWorktreeCandidate(
  existingRepoId: string | undefined,
  existingIsPrimary: boolean,
  candidateRepoId: string,
  candidateIsPrimary: boolean,
): boolean {
  if (existingRepoId === undefined) {
    return true;
  }
  if (candidateIsPrimary !== existingIsPrimary) {
    return candidateIsPrimary;
  }
  return compareSqliteBinary(candidateRepoId, existingRepoId) < 0;
}

export function selectPreferredWorktrees(
  rows: ReadonlyArray<RawWorktreeRow & { _is_primary: number }>,
): Record<string, ThreadWorktreeInfo> {
  const worktrees: Record<string, ThreadWorktreeInfo> = {};
  const worktreeIsPrimary = new Set<string>();
  for (const row of rows) {
    const isPrimary = row._is_primary !== 0;
    const existing = worktrees[row.thread_id];
    const existingPrimary = worktreeIsPrimary.has(row.thread_id);
    if (shouldPreferWorktreeCandidate(existing?.repoId, existingPrimary, row.repo_id, isPrimary)) {
      worktrees[row.thread_id] = {
        threadId: row.thread_id,
        repoId: row.repo_id,
        worktreePath: row.worktree_path,
        branchName: row.branch_name,
        baseBranch: row.base_branch,
        ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
        baseCommit: row.base_commit,
      };
      if (isPrimary) {
        worktreeIsPrimary.add(row.thread_id);
      }
    }
  }
  return worktrees;
}

export function selectPreferredWorktreeBranches(
  rows: ReadonlyArray<{
    thread_id: string;
    repo_id: string;
    branch_name: string | null;
    is_primary: number;
  }>,
): Map<string, string | null> {
  const worktreeBranches = new Map<string, string | null>();
  const selectedRepoIds = new Map<string, string>();
  const worktreeIsPrimary = new Set<string>();
  for (const row of rows) {
    const isPrimary = row.is_primary !== 0;
    const existingRepoId = selectedRepoIds.get(row.thread_id);
    const existingPrimary = worktreeIsPrimary.has(row.thread_id);
    if (shouldPreferWorktreeCandidate(existingRepoId, existingPrimary, row.repo_id, isPrimary)) {
      selectedRepoIds.set(row.thread_id, row.repo_id);
      worktreeBranches.set(
        row.thread_id,
        row.branch_name && row.branch_name.length > 0 ? row.branch_name : null,
      );
      if (isPrimary) {
        worktreeIsPrimary.add(row.thread_id);
      }
    }
  }
  return worktreeBranches;
}
