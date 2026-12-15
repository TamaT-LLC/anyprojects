import { CHAT_SCOPE, chatTitle, type EngineId, newConversation } from "@anyprojects/contracts";
import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { EventSink } from "./event-sink.js";
import { THREAD_COLUMNS_SQL } from "./schema.js";

/**
 * 起動時のロック取得と中断ターンの回復が済んだ後、キューが状態を読む前に一度だけ実行。
 * 親テーブルの再構築と旧メイン会話の分離をまとめて確定する。
 */
export function migrateChatThreads(db: Database.Database, sink: EventSink): void {
  if (
    db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'chat_context_start'").get()
  ) {
    return;
  }
  const columns = db.pragma("table_info(threads)") as { name: string }[];
  if (db.prepare("SELECT id FROM projects WHERE id=?").get(CHAT_SCOPE))
    throw new Error("Existing project ID conflicts with the chat subscription scope");
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const objects = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE tbl_name='threads' AND type IN ('index','trigger') AND sql IS NOT NULL",
        )
        .all() as { sql: string }[];
      db.exec(`CREATE TABLE threads_next (${THREAD_COLUMNS_SQL})`);
      const names = new Set(columns.map((c) => c.name));
      const fields = (db.pragma("table_info(threads_next)") as { name: string }[])
        .map((c) => c.name)
        .filter((name) => names.has(name))
        .join(",");
      db.exec(`INSERT INTO threads_next (${fields}) SELECT ${fields} FROM threads;
        DROP TABLE threads;
        ALTER TABLE threads_next RENAME TO threads;`);
      for (const obj of objects) db.exec(obj.sql);
      const old = db
        .prepare(`SELECT t.id, t.project_id, t.preferred_engine,
          (SELECT text FROM messages WHERE thread_id=t.id AND role='user' ORDER BY ordinal LIMIT 1) AS first_text,
          (SELECT COALESCE(MAX(ordinal)+1,0) FROM btw_chips WHERE thread_id=t.id) AS next_chip
        FROM threads t WHERE role='coordinator' AND origin='primary'
        AND EXISTS(SELECT 1 FROM messages WHERE thread_id=t.id)`)
        .all() as {
        id: string;
        project_id: string;
        preferred_engine: EngineId;
        first_text: string | null;
        next_chip: number;
      }[];
      // /fork の参照元は元の会話 ID。移行後の発話を既存の分岐に混ぜない。
      const { seq } = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM event_log").get() as {
        seq: number;
      };
      for (const row of old) {
        const now = Date.now();
        const commandId = ulid();
        const coordinator = newConversation(
          {
            id: ulid(),
            projectId: row.project_id,
            role: "coordinator",
            preferredEngine: row.preferred_engine,
            title: "Coordinator",
          },
          now,
        );
        sink.commit({
          commandId,
          commandType: "MigrateMainChat",
          projectId: row.project_id,
          now,
          outboxEffects: [],
          events: [
            {
              eventType: "MainChatMigrated",
              eventVersion: 1,
              commandId,
              eventId: ulid(),
              createdAt: now,
              projectId: row.project_id,
              repoId: null,
              aggregateKind: "thread",
              aggregateId: row.id,
              payload: {
                threadId: row.id,
                coordinator,
                title: chatTitle(row.first_text ?? "Main chat"),
                nextChipOrdinal: row.next_chip,
                historyThroughSeq: seq,
              },
            },
          ],
        });
      }
      if (db.prepare("PRAGMA foreign_key_check").get())
        throw new Error("Chat migration would break a foreign key");
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
