import type { DbConnection, DbReader } from "./connection.js";
import type { ArenaGroup, ProjectRepository } from "./contracts.js";
import {
  mapArenaRow,
  mapRepo,
  parseStringArray,
  type RawArenaRow,
  type RawRepoRow,
  type RawWorktreeRow,
} from "./row-mappers.js";
import { VISIBLE_THREAD_JOIN, VISIBLE_THREAD_WHERE } from "./thread-sql.js";
import type { ThreadWorktreeRow } from "./types.js";

export function listRepositories(db: DbConnection, projectId?: string): ProjectRepository[] {
  if (projectId) {
    // Called inside EventSink's writer transaction to read uncommitted repository mutations.
    const rows = db
      .prepareWrite(`SELECT * FROM project_repositories WHERE attached = 1 AND project_id = ?`)
      .all(projectId) as RawRepoRow[];
    return rows.map(mapRepo);
  }
  const rows = db
    .prepareRead(`SELECT * FROM project_repositories WHERE attached = 1`)
    .all() as RawRepoRow[];
  return rows.map(mapRepo);
}

export function visibleSpaceThreadIds(db: DbReader, ids: readonly string[]) {
  const rows = db
    .prepareRead(`SELECT th.id FROM threads th ${VISIBLE_THREAD_JOIN}
 WHERE ${VISIBLE_THREAD_WHERE} AND th.status <> 'archived' AND th.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

export function readSpaceCatalogSummaries(
  db: DbReader,
  queries: { listActiveProjectRepositories(): ProjectRepository[] },
) {
  const repositorySummaries = queries
    .listActiveProjectRepositories()
    .map(({ id, projectId, kind }) => ({ id, projectId, kind: kind ?? ("git" as const) }));
  const rows = db
    .prepareRead(
      `SELECT a.id,a.project_id,a.status,a.worker_thread_ids_json FROM arenas a JOIN projects p ON p.id=a.project_id WHERE p.library_status='active' AND a.library_status='active' AND a.status IN ('running','ready')`,
    )
    .all() as Pick<RawArenaRow, "id" | "project_id" | "status" | "worker_thread_ids_json">[];
  return {
    repositorySummaries,
    arenaSummaries: rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      status: row.status,
      candidateThreadIds: parseStringArray(row.worker_thread_ids_json),
    })),
  };
}

export function listActiveProjectRepositories(db: DbReader): ProjectRepository[] {
  const rows = db
    .prepareRead(
      `SELECT r.*
       FROM project_repositories r
       INNER JOIN projects p ON p.id = r.project_id
       WHERE r.attached = 1 AND p.library_status = 'active'`,
    )
    .all() as RawRepoRow[];
  return rows.map(mapRepo);
}

export function listThreadWorktrees(db: DbReader): ThreadWorktreeRow[] {
  const rows = db
    .prepareRead(
      `SELECT tw.*
       FROM thread_worktrees tw
       LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
       ORDER BY tw.thread_id ASC, COALESCE(pr.is_primary, 0) DESC, tw.repo_id ASC`,
    )
    .all() as RawWorktreeRow[];
  return rows.map((row) => ({
    threadId: row.thread_id,
    repoId: row.repo_id,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseBranch: row.base_branch,
    ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
    baseCommit: row.base_commit,
  }));
}

export function upsertThreadWorktree(db: DbConnection, row: ThreadWorktreeRow): void {
  db.prepareWrite(
    `INSERT OR REPLACE INTO thread_worktrees
         (thread_id, repo_id, worktree_path, branch_name, base_branch, base_remote_ref, base_commit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.threadId,
    row.repoId,
    row.worktreePath,
    row.branchName,
    row.baseBranch,
    row.baseRemoteRef ?? null,
    row.baseCommit,
  );
}

export function getThreadWorktree(
  db: DbReader,
  threadId: string,
  repoId?: string,
): ThreadWorktreeRow | null {
  const row = (
    repoId !== undefined
      ? db
          .prepareRead(`SELECT * FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`)
          .get(threadId, repoId)
      : db.prepareRead(`SELECT * FROM thread_worktrees WHERE thread_id = ? LIMIT 1`).get(threadId)
  ) as RawWorktreeRow | undefined;
  if (!row) {
    return null;
  }
  return {
    threadId: row.thread_id,
    repoId: row.repo_id,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseBranch: row.base_branch,
    ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
    baseCommit: row.base_commit,
  };
}

export function deleteThreadWorktree(db: DbConnection, threadId: string, repoId: string): void {
  db.prepareWrite(`DELETE FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`).run(
    threadId,
    repoId,
  );
}

export function listArenas(db: DbReader, projectId?: string): ArenaGroup[] {
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(`SELECT * FROM arenas WHERE project_id = ? ORDER BY created_at ASC`)
          .all(projectId)
      : db.prepareRead(`SELECT * FROM arenas ORDER BY created_at ASC`).all()
  ) as RawArenaRow[];
  return rows.map(mapArenaRow);
}
