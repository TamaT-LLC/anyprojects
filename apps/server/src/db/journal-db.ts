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
  readonly text: string;
}

export class JournalDb {
  private readonly db: Database.Database;
  private readonly flushIntervalMs: number;
  private readonly now: () => number;
  private pending = new Map<string, PendingInflightEntry>();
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

    this.db = new Database(dbPath);
    if (dbPath !== ":memory:") {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("journal_size_limit = 16777216");
    }
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("temp_store = MEMORY");
    this.db.pragma("cache_size = -4000");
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
          this.stmtUpsert.run(messageId, entry.threadId, entry.turnId, entry.text, ts);
          this.upsertCount += 1;
        }
      },
    );
  }

  get intervalMs(): number {
    return this.flushIntervalMs;
  }

  get totalUpserts(): number {
    return this.upsertCount;
  }

  /**
   * Buffers the latest accumulated text for an active streaming message and schedules
   * a throttled SQLite UPSERT every 250-500ms (1 row per active message).
   */
  recordInflight(entry: {
    readonly messageId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
  }): void {
    if (this.closed) {
      throw new Error("JournalDb is closed");
    }
    this.pending.set(entry.messageId, {
      threadId: entry.threadId,
      turnId: entry.turnId,
      text: entry.text,
    });
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (!this.closed) {
          this.flushNow();
        }
      }, this.flushIntervalMs);
    }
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

    this.txFlushBatch(batch, ts);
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
    this.upsertCount += 1;
  }

  /** Deletes the journal row for a completed message (also drops pending buffer). */
  deleteMessage(messageId: string): void {
    this.pending.delete(messageId);
    if (!this.closed) {
      this.stmtDeleteMessage.run(messageId);
    }
  }

  /** Deletes all journal rows associated with a completed turn. */
  deleteByTurn(turnId: string): void {
    for (const [messageId, entry] of this.pending.entries()) {
      if (entry.turnId === turnId) {
        this.pending.delete(messageId);
      }
    }
    if (!this.closed) {
      this.stmtDeleteByTurn.run(turnId);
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
