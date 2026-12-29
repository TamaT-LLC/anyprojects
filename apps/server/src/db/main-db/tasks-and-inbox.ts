import type { DbConnection, DbReader } from "./connection.js";
import type {
  CoordinatorInboxItem,
  CoordinatorPromptIntake,
  InboxItemStatus,
  TaskItem,
  WorkRequest,
} from "./contracts.js";
import { mapInboxRow, mapTask, type RawInboxRow, type RawTaskRow } from "./row-mappers.js";

export function readWorkRequestLedger(db: DbReader, projectId?: string) {
  const read = (table: "work_requests" | "coordinator_prompt_intakes") =>
    db
      .prepareRead(
        `SELECT data_json FROM ${table} ${projectId ? "WHERE project_id=?" : ""} ORDER BY rowid`,
      )
      .all(...(projectId ? [projectId] : [])) as { data_json: string }[];
  const workRequests: Record<string, WorkRequest> = Object.create(null);
  const promptIntakes: Record<string, CoordinatorPromptIntake> = Object.create(null);
  for (const row of read("work_requests")) {
    const r: WorkRequest = JSON.parse(row.data_json);
    workRequests[r.id] = r;
  }
  for (const row of read("coordinator_prompt_intakes")) {
    const p: CoordinatorPromptIntake = JSON.parse(row.data_json);
    promptIntakes[p.userMessageId] = p;
  }
  return { workRequests, promptIntakes };
}

export function listTasks(db: DbReader, projectId?: string): TaskItem[] {
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(`SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC`)
          .all(projectId)
      : db.prepareRead(`SELECT * FROM tasks ORDER BY created_at ASC`).all()
  ) as RawTaskRow[];
  return rows.map(mapTask);
}

export function getTask(db: DbReader, taskId: string): TaskItem | null {
  const row = db.prepareRead(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as
    | RawTaskRow
    | undefined;
  return row ? mapTask(row) : null;
}

export function listAllInboxItems(db: DbReader): CoordinatorInboxItem[] {
  const rows = db
    .prepareRead(`SELECT * FROM coordinator_inbox ORDER BY created_seq ASC`)
    .all() as RawInboxRow[];
  return rows.map((row) => mapInboxRow(row));
}

export function listInboxItems(
  db: DbReader,
  threadId: string,
  status?: InboxItemStatus,
): CoordinatorInboxItem[] {
  const rows = (
    status !== undefined
      ? db
          .prepareRead(
            `SELECT * FROM coordinator_inbox
             WHERE thread_id = ? AND status = ?
             ORDER BY created_seq ASC`,
          )
          .all(threadId, status)
      : db
          .prepareRead(
            `SELECT * FROM coordinator_inbox
             WHERE thread_id = ?
             ORDER BY created_seq ASC`,
          )
          .all(threadId)
  ) as RawInboxRow[];
  return rows.map((row) => mapInboxRow(row));
}

export function countPendingInboxItems(db: DbReader, threadId: string): number {
  const row = db
    .prepareRead(
      `SELECT COUNT(*) AS cnt FROM coordinator_inbox WHERE thread_id = ? AND status = 'pending'`,
    )
    .get(threadId) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

export function listPendingInboxLines(db: DbReader, threadId: string): string[] {
  const rows = db
    .prepareRead(
      `SELECT kind, ref_id, ref_rev FROM coordinator_inbox
       WHERE thread_id = ? AND status = 'pending'
       ORDER BY created_seq ASC`,
    )
    .all(threadId) as Array<{ kind: string; ref_id: string; ref_rev: number }>;
  return rows.map((row) => `- [${row.kind}] ref=${row.ref_id} (rev=${row.ref_rev})`);
}

export function listPendingV21Wakeups(db: DbReader): string[] {
  return db.prepareRead("SELECT project_id FROM pending_v21_wakeups").pluck().all() as string[];
}

export function clearV21WakeupIfDrained(db: DbConnection, projectId: string): void {
  db.prepareWrite(`DELETE FROM pending_v21_wakeups WHERE project_id = ?
      AND NOT EXISTS (SELECT 1 FROM threads t JOIN coordinator_inbox i ON i.thread_id = t.id
        WHERE t.project_id = pending_v21_wakeups.project_id AND t.role = 'coordinator'
          AND i.status = 'pending' AND i.wakes = 1)`).run(projectId);
}
