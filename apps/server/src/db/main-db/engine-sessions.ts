import type { DbConnection, DbReader } from "./connection.js";
import type { EngineId, EngineSessionStatus } from "./contracts.js";
import { mapEngineSession, type RawEngineSessionRow } from "./row-mappers.js";
import type { EngineSessionRow } from "./types.js";

export function getActiveEngineSession(db: DbReader, threadId: string): EngineSessionRow | null {
  const row = db
    .prepareRead(
      `SELECT * FROM engine_sessions
       WHERE thread_id = ? AND status = 'active'
       ORDER BY generation DESC
       LIMIT 1`,
    )
    .get(threadId) as RawEngineSessionRow | undefined;
  return row ? mapEngineSession(row) : null;
}

export function getLatestEngineSession(db: DbReader, threadId: string): EngineSessionRow | null {
  const row = db
    .prepareRead(
      `SELECT * FROM engine_sessions
       WHERE thread_id = ?
       ORDER BY generation DESC
       LIMIT 1`,
    )
    .get(threadId) as RawEngineSessionRow | undefined;
  return row ? mapEngineSession(row) : null;
}

export function listEngineSessions(db: DbReader, threadId: string): EngineSessionRow[] {
  const rows = db
    .prepareRead(
      `SELECT * FROM engine_sessions
       WHERE thread_id = ?
       ORDER BY generation ASC`,
    )
    .all(threadId) as RawEngineSessionRow[];
  return rows.map(mapEngineSession);
}

export function getNextEngineSessionGeneration(db: DbReader, threadId: string): number {
  const row = db
    .prepareRead(
      `SELECT COALESCE(MAX(generation), 0) AS max_gen FROM engine_sessions WHERE thread_id = ?`,
    )
    .get(threadId) as { max_gen: number } | undefined;
  return (row?.max_gen ?? 0) + 1;
}

export function createEngineSession(db: DbConnection, input: EngineSessionRow): EngineSessionRow {
  const model = input.model ?? null;
  db.prepareWrite(
    `INSERT INTO engine_sessions
         (id, thread_id, engine, model, acp_session_id, generation, synced_through_seq,
          contract_version_injected, context_version_injected, cli_version, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.threadId,
    input.engine,
    model,
    input.acpSessionId,
    input.generation,
    input.syncedThroughSeq,
    input.contractVersionInjected,
    input.contextVersionInjected,
    input.cliVersion,
    input.status,
    input.createdAt,
  );
  return {
    ...input,
    model,
  };
}

// ホスト切替時は、実際の起動先とプロジェクトの固定先が一致する世代だけを残す。
export function supersedeUnpinnedEngineSessions(db: DbConnection, engine: EngineId): void {
  db.prepareWrite(
    `UPDATE engine_sessions SET status = 'superseded'
     WHERE engine = ? AND status = 'active' AND NOT EXISTS (
       SELECT 1 FROM threads t JOIN projects p ON p.id = t.project_id
       WHERE t.id = engine_sessions.thread_id
         AND json_valid(p.engine_account_overrides_json)
         AND json_extract(p.engine_account_overrides_json, '$.' || engine_sessions.engine)
             = engine_sessions.account_id
     )`,
  ).run(engine);
}

export function supersedeDeletedAccountSessions(
  db: DbConnection,
  engine: EngineId,
  accountId: string,
): void {
  db.prepareWrite(
    `UPDATE engine_sessions SET status = 'superseded'
     WHERE engine = ? AND account_id = ? AND status = 'active'`,
  ).run(engine, accountId);
}

export function supersedeActiveEngineSessions(
  db: DbConnection,
  threadId: string,
  nextStatus: "superseded" | "expired" | "crashed",
): number {
  const res = db
    .prepareWrite(
      `UPDATE engine_sessions
       SET status = ?
       WHERE thread_id = ? AND status = 'active'`,
    )
    .run(nextStatus, threadId);
  return res.changes;
}

export function updateEngineSessionStatus(
  db: DbConnection,
  id: string,
  status: EngineSessionStatus,
): void {
  db.prepareWrite(`UPDATE engine_sessions SET status = ? WHERE id = ?`).run(status, id);
}

export function markEngineSessionCrashedIfActive(db: DbConnection, id: string): void {
  db.prepareWrite(
    `UPDATE engine_sessions SET status = 'crashed' WHERE id = ? AND status = 'active'`,
  ).run(id);
}

export type EngineSessionSyncUpdate = {
  readonly syncedThroughSeq?: number;
  readonly contractVersionInjected?: number | null;
  readonly contextVersionInjected?: number | null;
  readonly acpSessionId?: string | null;
  readonly cliVersion?: string;
  readonly model?: string | null;
};

export function updateEngineSessionSync(
  db: DbConnection,
  id: string,
  update: EngineSessionSyncUpdate,
): void {
  let mask = 0;
  const params: unknown[] = [];
  if (update.syncedThroughSeq !== undefined) {
    mask |= 1;
    params.push(update.syncedThroughSeq);
  }
  if (update.contractVersionInjected !== undefined) {
    mask |= 2;
    params.push(update.contractVersionInjected);
  }
  if (update.contextVersionInjected !== undefined) {
    mask |= 4;
    params.push(update.contextVersionInjected);
  }
  if (update.acpSessionId !== undefined) {
    mask |= 8;
    params.push(update.acpSessionId);
  }
  if (update.cliVersion !== undefined) {
    mask |= 16;
    params.push(update.cliVersion);
  }
  if (update.model !== undefined) {
    mask |= 32;
    params.push(update.model);
  }
  if (mask === 0) {
    return;
  }
  let stmt = db.engineSessionSyncStmts.get(mask);
  if (!stmt) {
    const sets: string[] = [];
    if (mask & 1) sets.push("synced_through_seq = ?");
    if (mask & 2) sets.push("contract_version_injected = ?");
    if (mask & 4) sets.push("context_version_injected = ?");
    if (mask & 8) sets.push("acp_session_id = ?");
    if (mask & 16) sets.push("cli_version = ?");
    if (mask & 32) sets.push("model = ?");
    stmt = db.writer.prepare(`UPDATE engine_sessions SET ${sets.join(", ")} WHERE id = ?`);
    db.engineSessionSyncStmts.set(mask, stmt);
  }
  params.push(id);
  stmt.run(...params);
}

export function countTurnsForEngineSession(db: DbReader, engineSessionId: string): number {
  const row = db
    .prepareRead(`SELECT COUNT(*) AS cnt FROM turns WHERE engine_session_id = ?`)
    .get(engineSessionId) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}
