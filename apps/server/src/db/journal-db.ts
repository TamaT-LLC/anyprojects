import Database from "better-sqlite3";
import { JOURNAL_DB_SCHEMA_SQL } from "./schema.js";

export interface InflightMessageRow {
  readonly messageId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly updatedAt: number;
}

export interface JournalDbOptions {
  /** Throttled UPSERT interval in milliseconds (spec: 250-500ms, default 300ms). */
  readonly flushIntervalMs?: number;
  /** Optional clock for deterministic tests. */
  readonly now?: () => number;
}

const MIN_FLUSH_INTERVAL_MS = 250;
const MAX_FLUSH_INTERVAL_MS = 500;
const DEFAULT_FLUSH_INTERVAL_MS = 300;

interface RawInflightRow {
  message_id: string;
  thread_id: string;
  turn_id: string;
  text: string;
  updated_at: number;
}

interface PendingInflightEntry {
  readonly threadId: string;
  readonly turnId: string;
  readonly text?: string;
  readonly getText?: () => string;
}

export class JournalDb {
  private readonly db: Database.Database;
  private readonly dbPath: string;
  private readonly flushIntervalMs: number;
  private readonly now: () => number;
  private pending = new Map<string, PendingInflightEntry>();
  private readonly persistedMessages = new Map<string, string>(); // messageId -> turnId
  private readonly persistedByTurn = new Map<string, Set<string>>(); // turnId -> Set<messageId>
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private upsertCount = 0;

  private readonly stmtUpsert: Database.Statement;
  private readonly stmtDeleteMessage: Database.Statement;
  private readonly stmtDeleteByTurn: Database.Statement;
  private readonly stmtListAll: Database.Statement;
  private readonly stmtClearAll: Database.Statement;
  private readonly txFlushBatch: Database.Transaction<
    (batch: ReadonlyMap<string, PendingInflightEntry>, ts: number) => void
  >;

  constructor(dbPath: string, options: JournalDbOptions = {}) {
    const requestedInterval = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    if (requestedInterval < MIN_FLUSH_INTERVAL_MS || requestedInterval > MAX_FLUSH_INTERVAL_MS) {
      throw new RangeError(
        `JournalDb flushIntervalMs must be between ${MIN_FLUSH_INTERVAL_MS} and ${MAX_FLUSH_INTERVAL_MS}ms (received ${requestedInterval})`,
      );
    }
    this.flushIntervalMs = requestedInterval;
    this.now = options.now ?? (() => Date.now());
    this.dbPath = dbPath;

    this.db = new Database(dbPath);
    if (dbPath !== ":memory:") {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("journal_size_limit = 8388608");
    }
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("temp_store = MEMORY");
    this.db.pragma("cache_size = -2000");
    this.db.exec(JOURNAL_DB_SCHEMA_SQL);

    this.stmtUpsert = this.db.prepare(`
      INSERT INTO inflight_messages (message_id, thread_id, turn_id, text, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        turn_id = excluded.turn_id,
        text = excluded.text,
        updated_at = excluded.updated_at
    `);
    this.stmtDeleteMessage = this.db.prepare(`DELETE FROM inflight_messages WHERE message_id = ?`);
    this.stmtDeleteByTurn = this.db.prepare(`DELETE FROM inflight_messages WHERE turn_id = ?`);
    this.stmtListAll = this.db.prepare(
      `SELECT message_id, thread_id, turn_id, text, updated_at FROM inflight_messages ORDER BY updated_at ASC`,
    );
    this.stmtClearAll = this.db.prepare(`DELETE FROM inflight_messages`);
    this.txFlushBatch = this.db.transaction(
      (batch: ReadonlyMap<string, PendingInflightEntry>, ts: number) => {
        for (const [messageId, entry] of batch) {
          const text = entry.getText ? entry.getText() : (entry.text ?? "");
          this.stmtUpsert.run(messageId, entry.threadId, entry.turnId, text, ts);
        }
      },
    );

    // Seed persisted message index for any rows left over from a prior crash so recovery deletes work.
    const existingRows = this.db
      .prepare(`SELECT message_id, turn_id FROM inflight_messages`)
      .all() as Array<{ message_id: string; turn_id: string }>;
    for (const row of existingRows) {
      this.trackPersisted(row.message_id, row.turn_id);
    }
  }

  private trackPersisted(messageId: string, turnId: string): void {
    const prevTurnId = this.persistedMessages.get(messageId);
    if (prevTurnId !== undefined && prevTurnId !== turnId) {
      const prevSet = this.persistedByTurn.get(prevTurnId);
      if (prevSet) {
        prevSet.delete(messageId);
        if (prevSet.size === 0) {
          this.persistedByTurn.delete(prevTurnId);
        }
      }
    }
    this.persistedMessages.set(messageId, turnId);
    let turnSet = this.persistedByTurn.get(turnId);
    if (!turnSet) {
      turnSet = new Set();
      this.persistedByTurn.set(turnId, turnSet);
    }
    turnSet.add(messageId);
  }

  private untrackPersistedMessage(messageId: string): boolean {
    const turnId = this.persistedMessages.get(messageId);
    if (turnId === undefined) {
      return false;
    }
    this.persistedMessages.delete(messageId);
    const turnSet = this.persistedByTurn.get(turnId);
    if (turnSet) {
      turnSet.delete(messageId);
      if (turnSet.size === 0) {
        this.persistedByTurn.delete(turnId);
      }
    }
    return true;
  }

  private untrackPersistedTurn(turnId: string): boolean {
    const turnSet = this.persistedByTurn.get(turnId);
    if (!turnSet || turnSet.size === 0) {
      return false;
    }
    for (const messageId of turnSet) {
      this.persistedMessages.delete(messageId);
    }
    this.persistedByTurn.delete(turnId);
    return true;
  }

  get intervalMs(): number {
    return this.flushIntervalMs;
  }

  get totalUpserts(): number {
    return this.upsertCount;
  }

  private scheduleFlush(delayMs = this.flushIntervalMs): void {
    if (this.closed || this.flushTimer !== null) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.closed) {
        return;
      }
      try {
        this.flushNow();
      } catch (err: unknown) {
        console.error("[journal] periodic flush failed; will retry", err);
        if (!this.closed && this.pending.size > 0) {
          this.scheduleFlush(Math.max(this.flushIntervalMs, 1_000));
        }
      }
    }, delayMs);
    this.flushTimer.unref?.();
  }

  /**
   * Buffers the latest accumulated text for an active streaming message and schedules
   * a throttled SQLite UPSERT every 250-500ms (1 row per active message).
   */
  recordInflight(entry: {
    readonly messageId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly text?: string;
    readonly getText?: () => string;
  }): void {
    if (this.closed) {
      throw new Error("JournalDb is closed");
    }
    this.pending.set(entry.messageId, {
      threadId: entry.threadId,
      turnId: entry.turnId,
      ...(entry.text !== undefined ? { text: entry.text } : {}),
      ...(entry.getText !== undefined ? { getText: entry.getText } : {}),
    });
    this.scheduleFlush();
  }

  /**
   * Flushes all buffered in-flight message texts to SQLite in a single transaction.
   * Used both by the periodic 250-500ms timer and during graceful shutdown.
   */
  flushNow(): number {
    if (this.closed || this.pending.size === 0) {
      return 0;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const batch = this.pending;
    this.pending = new Map();
    const ts = this.now();

    try {
      this.txFlushBatch(batch, ts);
    } catch (err: unknown) {
      for (const [id, entry] of batch.entries()) {
        if (!this.pending.has(id)) {
          this.pending.set(id, entry);
        }
      }
      throw err;
    }
    for (const [messageId, entry] of batch.entries()) {
      this.trackPersisted(messageId, entry.turnId);
    }
    this.upsertCount += batch.size;
    return batch.size;
  }

  /** Immediately upserts a single inflight message row. */
  upsertNow(entry: {
    readonly messageId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
  }): void {
    if (this.closed) {
      throw new Error("JournalDb is closed");
    }
    this.pending.delete(entry.messageId);
    this.stmtUpsert.run(entry.messageId, entry.threadId, entry.turnId, entry.text, this.now());
    this.trackPersisted(entry.messageId, entry.turnId);
    this.upsertCount += 1;
  }

  /** Deletes the journal row for a completed message (also drops pending buffer). */
  deleteMessage(messageId: string): void {
    this.pending.delete(messageId);
    if (!this.closed && this.persistedMessages.has(messageId)) {
      this.stmtDeleteMessage.run(messageId);
      this.untrackPersistedMessage(messageId);
    }
  }

  /** Deletes all journal rows associated with a completed turn. */
  deleteByTurn(turnId: string): void {
    for (const [messageId, entry] of this.pending.entries()) {
      if (entry.turnId === turnId) {
        this.pending.delete(messageId);
      }
    }
    if (!this.closed && this.persistedByTurn.has(turnId)) {
      this.stmtDeleteByTurn.run(turnId);
      this.untrackPersistedTurn(turnId);
    }
  }

  /** Lists all persisted inflight messages (for startup recovery). */
  listAll(): InflightMessageRow[] {
    if (this.closed) {
      throw new Error("JournalDb is closed");
    }
    const rows = this.stmtListAll.all() as RawInflightRow[];
    return rows.map((row) => ({
      messageId: row.message_id,
      threadId: row.thread_id,
      turnId: row.turn_id,
      text: row.text,
      updatedAt: row.updated_at,
    }));
  }

  /** Empties inflight_messages and cancels any pending flushes (startup recovery step 4). */
  clearAll(): void {
    this.pending.clear();
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.closed) {
      this.stmtClearAll.run();
    }
    this.persistedMessages.clear();
    this.persistedByTurn.clear();
  }

  /** Returns true when no in-flight messages are buffered or persisted. */
  isIdle(): boolean {
    return this.pending.size === 0 && this.persistedMessages.size === 0;
  }

  /**
   * Runs a non-blocking SQLite WAL checkpoint and shrinks idle page-cache memory.
   * Safe to invoke during periodic idle maintenance without blocking active writes.
   */
  checkpointWal(
    mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE",
  ): { readonly busy: number; readonly log: number; readonly checkpointed: number } | null {
    if (this.closed || this.dbPath === ":memory:" || this.db.inTransaction) {
      return null;
    }
    this.db.pragma("busy_timeout = 0");
    try {
      const rows = this.db.pragma(`wal_checkpoint(${mode})`) as Array<{
        busy: number;
        log: number;
        checkpointed: number;
      }>;
      const row = rows[0];
      if (this.isIdle()) {
        this.db.pragma("shrink_memory");
      }
      return row
        ? {
            busy: Number(row.busy ?? 0),
            log: Number(row.log ?? 0),
            checkpointed: Number(row.checkpointed ?? 0),
          }
        : null;
    } finally {
      this.db.pragma("busy_timeout = 5000");
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pending.clear();
    this.closed = true;
    this.db.close();
  }
}
