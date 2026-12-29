import { createHash } from "node:crypto";
import type { DbConnection, DbReader } from "./connection.js";
import { TRASH_RETENTION_MS } from "./contracts.js";
import type { RawBlobRow } from "./row-mappers.js";
import type {
  BlobRecord,
  MainDbMaintenanceOptions,
  MainDbMaintenanceResult,
  WalCheckpointResult,
} from "./types.js";

export const PRUNE_ORPHANED_BLOBS_SQL = `DELETE FROM blobs
       WHERE rowid IN (
         SELECT b.rowid
         FROM blobs b
         WHERE b.created_at < ?
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.preamble_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.output_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM verification_runs vr WHERE vr.log_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM workspace_verification_runs wvr WHERE wvr.log_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM arenas a WHERE a.context_snapshot_sha256 = b.sha256)
         ORDER BY b.created_at ASC
         LIMIT ?
       )`;

export const EXPIRE_TOOL_OUTPUTS_SQL = `UPDATE tool_calls SET output_blob_sha256 = NULL WHERE rowid IN (
      SELECT c.rowid FROM threads t CROSS JOIN tool_calls c INDEXED BY idx_tool_calls_retention ON c.thread_id=t.id
      WHERE c.output_blob_sha256 IS NOT NULL AND
      ((t.status='archived' AND t.updated_at < ?) OR (t.library_status='trashed' AND t.library_changed_at <= ?)
       OR t.project_id IN (SELECT id FROM projects WHERE library_status='trashed' AND library_changed_at <= ?)
       OR t.arena_group_id IN (SELECT id FROM arenas WHERE library_status='trashed' AND library_changed_at <= ?))
      AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id=t.id AND status IN ('requested','dispatched','streaming'))
      LIMIT ?)`;

const DEFAULT_BLOB_ORPHAN_GRACE_MS = 24 * 60 * 60_000;
const DEFAULT_COMMAND_RECEIPT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_COMMAND_RECEIPT_KEEP_RECENT = 1_000;
const DEFAULT_OUTBOX_COMPLETED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAINTENANCE_BATCH_LIMIT = 1_000;

interface MaintenanceQueries {
  expireAgedToolOutputBlobs(now: number, limit: number): number;
  pruneOrphanedBlobs(options: PruneBlobsOptions): number;
  pruneOldCommandReceipts(options: PruneReceiptsOptions): number;
  pruneCompletedOutbox(options: PruneOutboxOptions): number;
  checkpointWal(
    mode: "PASSIVE" | "TRUNCATE",
    options: WalCheckpointOptions,
  ): WalCheckpointResult | null;
}

export function putBlob(
  db: DbConnection,
  content: Buffer | string,
  mimeType: string,
  now: number,
): { readonly sha256: string; readonly byteLength: number } {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const sha256 = createHash("sha256").update(buf).digest("hex");
  db.prepareWrite(
    `INSERT INTO blobs (sha256, byte_length, mime_type, content, created_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET created_at = MAX(blobs.created_at, excluded.created_at)`,
  ).run(sha256, buf.byteLength, mimeType, buf, now);
  return { sha256, byteLength: buf.byteLength };
}

export function getBlob(db: DbReader, sha256: string): BlobRecord | null {
  const row = db
    .prepareRead(
      `SELECT sha256, byte_length, mime_type, content, created_at FROM blobs WHERE sha256 = ?`,
    )
    .get(sha256) as RawBlobRow | undefined;
  if (!row) {
    return null;
  }
  return {
    sha256: row.sha256,
    byteLength: row.byte_length,
    mimeType: row.mime_type,
    content: Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content),
    createdAt: row.created_at,
  };
}

export type WalCheckpointOptions = { readonly shrinkMemory?: boolean };

export function checkpointWal(
  db: DbConnection,
  mode: "PASSIVE" | "TRUNCATE",
  options?: WalCheckpointOptions,
): WalCheckpointResult | null {
  if (db.closed || db.dbPath === ":memory:" || db.writer.inTransaction) {
    return null;
  }
  db.writer.pragma("busy_timeout = 0");
  try {
    const rows = db.writer.pragma(`wal_checkpoint(${mode})`) as Array<{
      busy: number;
      log: number;
      checkpointed: number;
    }>;
    const row = rows[0];
    if (options?.shrinkMemory !== false) {
      db.writer.pragma("shrink_memory");
      if (db.hasDedicatedReader) {
        db.reader.pragma("shrink_memory");
      }
    }
    return row
      ? {
          busy: Number(row.busy ?? 0),
          log: Number(row.log ?? 0),
          checkpointed: Number(row.checkpointed ?? 0),
        }
      : null;
  } finally {
    db.writer.pragma("busy_timeout = 5000");
  }
}

export type PruneBlobsOptions = {
  readonly olderThanMs?: number;
  readonly now?: number;
  readonly limit?: number;
};

export function pruneOrphanedBlobs(db: DbConnection, options?: PruneBlobsOptions): number {
  if (db.closed || db.writer.inTransaction) {
    return 0;
  }
  const now = options?.now ?? Date.now();
  const olderThanMs = Math.max(0, options?.olderThanMs ?? DEFAULT_BLOB_ORPHAN_GRACE_MS);
  const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT));
  const cutoff = now - olderThanMs;
  const res = db.prepareWrite(PRUNE_ORPHANED_BLOBS_SQL).run(cutoff, limit);
  return res.changes;
}

export type PruneReceiptsOptions = {
  readonly olderThanMs?: number;
  readonly keepRecent?: number;
  readonly now?: number;
  readonly limit?: number;
};

export function pruneOldCommandReceipts(db: DbConnection, options?: PruneReceiptsOptions): number {
  if (db.closed || db.writer.inTransaction) {
    return 0;
  }
  const now = options?.now ?? Date.now();
  const olderThanMs = Math.max(0, options?.olderThanMs ?? DEFAULT_COMMAND_RECEIPT_MAX_AGE_MS);
  const keepRecent = Math.max(
    0,
    Math.floor(options?.keepRecent ?? DEFAULT_COMMAND_RECEIPT_KEEP_RECENT),
  );
  const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT));
  const cutoff = now - olderThanMs;
  const res = db
    .prepareWrite(
      `DELETE FROM command_receipts
       WHERE rowid IN (
         SELECT rowid
         FROM command_receipts
         WHERE created_at < ?
           AND rowid NOT IN (
             SELECT rowid
             FROM command_receipts
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?
       )`,
    )
    .run(cutoff, keepRecent, limit);
  return res.changes;
}

export type PruneOutboxOptions = {
  readonly olderThanMs?: number;
  readonly now?: number;
  readonly limit?: number;
};

export function pruneCompletedOutbox(db: DbConnection, options?: PruneOutboxOptions): number {
  if (db.closed || db.writer.inTransaction) {
    return 0;
  }
  const now = options?.now ?? Date.now();
  const olderThanMs = Math.max(0, options?.olderThanMs ?? DEFAULT_OUTBOX_COMPLETED_MAX_AGE_MS);
  const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT));
  const cutoff = now - olderThanMs;
  const res = db
    .prepareWrite(
      `DELETE FROM outbox
       WHERE rowid IN (
         SELECT rowid
         FROM outbox
         WHERE status IN ('done', 'failed', 'abandoned')
           AND updated_at < ?
         ORDER BY updated_at ASC, rowid ASC
         LIMIT ?
       )`,
    )
    .run(cutoff, limit);
  return res.changes;
}

export function expireAgedToolOutputBlobs(db: DbConnection, now: number, limit: number): number {
  if (db.closed || db.writer.inTransaction) return 0;
  const trashCutoff = now - TRASH_RETENTION_MS;
  return db
    .prepareWrite(EXPIRE_TOOL_OUTPUTS_SQL)
    .run(
      now - 7 * 86_400_000,
      trashCutoff,
      trashCutoff,
      trashCutoff,
      Math.max(1, Math.min(500, limit)),
    ).changes;
}

export function runPeriodicMaintenance(
  db: DbConnection,
  queries: MaintenanceQueries,
  options?: MainDbMaintenanceOptions,
): MainDbMaintenanceResult {
  if (db.closed || db.writer.inTransaction) {
    return { prunedBlobs: 0, prunedReceipts: 0, prunedOutbox: 0, walCheckpoint: null };
  }
  const now = options?.now ?? Date.now();
  const batchLimit = options?.batchLimit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT;
  db.prepareWrite(`UPDATE engine_sessions SET status='closed' WHERE rowid IN (
      SELECT s.rowid FROM engine_sessions s JOIN threads t ON t.id=s.thread_id
      WHERE s.status='active' AND t.status='archived'
      AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id=t.id AND status IN ('requested','dispatched','streaming'))
      LIMIT 500)`).run();
  queries.expireAgedToolOutputBlobs(now, batchLimit);
  const prunedBlobs = queries.pruneOrphanedBlobs({
    now,
    ...(options?.blobMaxAgeMs !== undefined ? { olderThanMs: options.blobMaxAgeMs } : {}),
    limit: Math.min(128, batchLimit),
  });
  if (
    db.writer.pragma("auto_vacuum", { simple: true }) === 2 &&
    !db
      .prepareWrite(
        "SELECT 1 FROM turns WHERE status IN ('requested','dispatched','streaming') LIMIT 1",
      )
      .get()
  )
    db.writer.pragma("incremental_vacuum(128)");
  const prunedReceipts = queries.pruneOldCommandReceipts({
    now,
    ...(options?.receiptMaxAgeMs !== undefined ? { olderThanMs: options.receiptMaxAgeMs } : {}),
    ...(options?.receiptKeepRecent !== undefined ? { keepRecent: options.receiptKeepRecent } : {}),
    limit: batchLimit,
  });
  const prunedOutbox = queries.pruneCompletedOutbox({
    now,
    ...(options?.outboxMaxAgeMs !== undefined ? { olderThanMs: options.outboxMaxAgeMs } : {}),
    limit: batchLimit,
  });
  const walCheckpoint = queries.checkpointWal("TRUNCATE", { shrinkMemory: true });
  return { prunedBlobs, prunedReceipts, prunedOutbox, walCheckpoint };
}
