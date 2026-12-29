import { mapElicitationRow, type RawElicitationRow } from "../phase7-rows.js";
import type { DbConnection, DbReader } from "./connection.js";
import {
  CHAT_SCOPE,
  type OutboxStatus,
  type PrivilegedCommandSummary,
  type PrivilegedSessionView,
} from "./contracts.js";
import {
  mapOutbox,
  mapPermission,
  mapTurn,
  type RawOutboxRow,
  type RawPendingWorkerLaunchRow,
  type RawPermissionRow,
  type RawProcessRow,
  type RawTurnRow,
} from "./row-mappers.js";
import type {
  InflightTurnRecord,
  OutboxRow,
  PendingElicitationRecord,
  PendingPermissionRecord,
  PendingWorkerLaunchRow,
  ProcessRow,
} from "./types.js";

export function listActivePrivilegedCommands(db: DbReader): PrivilegedCommandSummary[] {
  const rows = db
    .prepareRead(
      "SELECT project_id,summary_json FROM privileged_commands WHERE status IN ('awaiting_approval','approved','started')",
    )
    .all() as { project_id: string; summary_json: string }[];
  return rows.map((row) => ({ ...JSON.parse(row.summary_json), projectId: row.project_id }));
}

export function readPrivilegedCommand(
  db: DbReader,
  operationId: string,
): PrivilegedSessionView | undefined {
  const row = db
    .prepareRead("SELECT * FROM privileged_commands WHERE operation_id=?")
    .get(operationId) as
    | {
        project_id: string;
        summary_json: string;
        stdout_summary: string | null;
        stderr_summary: string | null;
      }
    | undefined;
  if (!row) return;
  return {
    ...JSON.parse(row.summary_json),
    projectId: row.project_id,
    ...(row.stdout_summary !== null ? { stdoutSummary: row.stdout_summary } : {}),
    ...(row.stderr_summary !== null ? { stderrSummary: row.stderr_summary } : {}),
  };
}

export function listInflightTurns(db: DbReader): InflightTurnRecord[] {
  const rows = db
    .prepareRead(
      `SELECT turns.*, threads.project_id AS _project_id
       FROM turns
       INNER JOIN threads ON threads.id = turns.thread_id
       WHERE turns.status IN ('requested', 'dispatched', 'streaming')
       ORDER BY turns.started_at ASC`,
    )
    .all() as Array<RawTurnRow & { _project_id: string | null }>;
  return rows.map((row) => ({
    turn: mapTurn(row),
    projectId: row._project_id ?? CHAT_SCOPE,
  }));
}

export function listRunningToolCallsOnClosedTurns(
  db: DbReader,
): { toolCallId: string; turnId: string }[] {
  return db
    .prepareRead(
      `SELECT tc.id AS toolCallId, tc.turn_id AS turnId
       FROM tool_calls tc
       INNER JOIN turns ON turns.id = tc.turn_id
       WHERE tc.status = 'running' AND turns.status IN ('completed', 'failed', 'interrupted')
       ORDER BY tc.turn_id, tc.ordinal`,
    )
    .all() as { toolCallId: string; turnId: string }[];
}

export function listPendingPermissions(db: DbReader): PendingPermissionRecord[] {
  const rows = db
    .prepareRead(
      `SELECT permissions.*, threads.project_id AS _project_id
       FROM permissions
       INNER JOIN threads ON threads.id = permissions.thread_id
       WHERE permissions.status = 'pending'
       ORDER BY permissions.created_at ASC`,
    )
    .all() as Array<RawPermissionRow & { _project_id: string | null }>;
  return rows.map((row) => ({
    permission: mapPermission(row),
    projectId: row._project_id ?? CHAT_SCOPE,
  }));
}

export function listPendingElicitations(db: DbReader): PendingElicitationRecord[] {
  const rows = db
    .prepareRead(
      `SELECT elicitations.*, threads.project_id AS _project_id
       FROM elicitations
       INNER JOIN threads ON threads.id = elicitations.thread_id
       WHERE elicitations.status = 'pending'
       ORDER BY elicitations.created_at ASC`,
    )
    .all() as Array<RawElicitationRow & { _project_id: string | null }>;
  return rows.map((row) => ({
    elicitation: mapElicitationRow(row),
    projectId: row._project_id ?? CHAT_SCOPE,
  }));
}

export function listUnconfirmedResolvedElicitations(db: DbReader): PendingElicitationRecord[] {
  const rows = db
    .prepareRead(
      `SELECT elicitations.*, threads.project_id AS _project_id
       FROM elicitations
       INNER JOIN threads ON threads.id = elicitations.thread_id
       WHERE (
         elicitations.status IN ('accepted', 'declined')
         OR (elicitations.status = 'cancelled' AND elicitations.response_action = 'cancel')
       )
         AND elicitations.delivery_status = 'pending'
       ORDER BY elicitations.created_at ASC`,
    )
    .all() as Array<RawElicitationRow & { _project_id: string | null }>;
  return rows.map((row) => ({
    elicitation: mapElicitationRow(row),
    projectId: row._project_id ?? CHAT_SCOPE,
  }));
}

export function hasPendingProjectWork(db: DbReader, projectId: string): boolean {
  return !!db
    .prepareRead(
      `SELECT 1 FROM pending_worker_launches WHERE project_id = ?
       UNION ALL SELECT 1 FROM outbox WHERE project_id = ? AND status IN ('pending','processing')
         AND effect_type IN ('CREATE_WORKTREE','REMOVE_WORKTREE','RUN_MERGE_TREE') LIMIT 1`,
    )
    .get(projectId, projectId);
}

export function hasPendingWorktreeChange(db: DbReader, projectId: string, repoId: string): boolean {
  return Boolean(
    db
      .prepareRead(
        `SELECT 1 FROM outbox
         WHERE project_id = ?
           AND status IN ('pending', 'processing')
           AND effect_type IN ('CREATE_WORKTREE', 'REMOVE_WORKTREE', 'RUN_MERGE_TREE')
           AND effect_type <> 'RUN_MERGE_TREE'
           AND json_extract(payload_json,'$.repoId') = ?
         LIMIT 1`,
      )
      .get(projectId, repoId),
  );
}

export function listResumableIdempotentOutbox(db: DbReader): OutboxRow[] {
  const rows = db
    .prepareRead(
      `SELECT * FROM outbox
       WHERE idempotency_class = 'idempotent'
         AND effect_type NOT IN ('START_TURN', 'RUN_VERIFICATION', 'RUN_INTEGRATION_TRAIN', 'RUN_WORKSPACE_VERIFICATION')
         AND status IN ('pending', 'processing')
       ORDER BY created_seq ASC`,
    )
    .all() as RawOutboxRow[];
  return rows.map(mapOutbox);
}

export function listAllOutbox(db: DbReader): OutboxRow[] {
  const rows = db
    .prepareRead(`SELECT * FROM outbox ORDER BY created_seq ASC`)
    .all() as RawOutboxRow[];
  return rows.map(mapOutbox);
}

export function abandonProcessingAtMostOnceOutbox(
  db: DbConnection,
  reason: string,
  now: number,
): number {
  const res = db
    .prepareWrite(
      `UPDATE outbox
       SET status = 'abandoned', last_error = ?, updated_at = ?
       WHERE (idempotency_class = 'at-most-once' OR effect_type IN ('START_TURN', 'RUN_VERIFICATION', 'RUN_INTEGRATION_TRAIN', 'RUN_WORKSPACE_VERIFICATION'))
         AND status IN ('pending', 'processing')`,
    )
    .run(reason, now);
  return res.changes;
}

export function updateOutboxStatus(
  db: DbConnection,
  id: string,
  status: OutboxStatus,
  lastError: string | null,
  now: number,
): void {
  db.prepareWrite(
    `UPDATE outbox
       SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
       WHERE id = ?`,
  ).run(status, lastError, now, id);
}

export function updateOutboxPayloadAndStatus(
  db: DbConnection,
  id: string,
  payloadJson: string,
  status: OutboxStatus,
  lastError: string | null,
  now: number,
): void {
  db.prepareWrite(
    `UPDATE outbox
       SET payload_json = ?, status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
       WHERE id = ?`,
  ).run(payloadJson, status, lastError, now, id);
}

export function listProcesses(db: DbReader): ProcessRow[] {
  const rows = db
    .prepareRead(`SELECT * FROM processes ORDER BY recorded_at ASC`)
    .all() as RawProcessRow[];
  return rows.map((row) => ({
    pid: row.pid,
    pgid: row.pgid,
    startTime: row.start_time,
    threadId: row.thread_id,
    engine: row.engine,
    recordedAt: row.recorded_at,
  }));
}

export function recordProcess(db: DbConnection, entry: ProcessRow): void {
  db.prepareWrite(
    `INSERT OR REPLACE INTO processes (pid, pgid, start_time, thread_id, engine, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(entry.pid, entry.pgid, entry.startTime, entry.threadId, entry.engine, entry.recordedAt);
}

export function deleteProcess(db: DbConnection, pid: number): void {
  db.prepareWrite(`DELETE FROM processes WHERE pid = ?`).run(pid);
}

export function clearProcesses(db: DbConnection): void {
  db.prepareWrite(`DELETE FROM processes`).run();
}

export function upsertPendingWorkerLaunch(db: DbConnection, row: PendingWorkerLaunchRow): void {
  db.prepareWrite(
    `INSERT OR REPLACE INTO pending_worker_launches
         (worker_thread_id, project_id, task_id, prompt, base_branch, base_remote_ref, from_commit,
          reason, permission_id, btw_meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.workerThreadId,
    row.projectId,
    row.taskId,
    row.prompt,
    row.baseBranch,
    row.baseRemoteRef ?? null,
    row.fromCommit,
    row.reason,
    row.permissionId,
    row.btwMetaJson,
    row.createdAt,
  );
}

export function deletePendingWorkerLaunch(db: DbConnection, workerThreadId: string): void {
  db.prepareWrite(`DELETE FROM pending_worker_launches WHERE worker_thread_id = ?`).run(
    workerThreadId,
  );
}

export function listPendingWorkerLaunches(db: DbReader): PendingWorkerLaunchRow[] {
  const rows = db
    .prepareRead(`SELECT * FROM pending_worker_launches ORDER BY created_at ASC`)
    .all() as RawPendingWorkerLaunchRow[];
  return rows.map((row) => ({
    workerThreadId: row.worker_thread_id,
    projectId: row.project_id,
    taskId: row.task_id,
    prompt: row.prompt,
    baseBranch: row.base_branch,
    ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
    fromCommit: row.from_commit,
    reason: row.reason,
    permissionId: row.permission_id,
    btwMetaJson: row.btw_meta_json,
    createdAt: row.created_at,
  }));
}
