import Database from "better-sqlite3";
import { migratePhase7Schema } from "../phase7-migration.js";
import {
  BLOB_INDEXES_SQL,
  ENGINE_SESSIONS_SQL,
  LIBRARY_COLUMNS,
  MAIN_DB_INDEXES_SQL,
  MAIN_DB_SCHEMA_SQL,
  REPO_GROUP_SQL,
  REQUIRED_SCHEMA_COUNT_SQL,
  REVIEW_COLUMNS_SQL,
} from "../schema.js";
import { slotRouteOverridesFromProfiles } from "./contracts.js";
import { parseSlotProfileOverrides } from "./row-mappers.js";

export type { Database };

export const MAIN_DB_SCHEMA_VERSION = 31;
export class Phase10MigrationError extends Error {
  constructor(reason: string) {
    super(
      reason +
        "。DB のバックアップを取り、衝突する ID を参照先とともに修復してから再起動してください。",
    );
    this.name = "Phase10MigrationError";
  }
}
function preflight(db: Database.Database) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (exists.get("projects") && db.prepare("SELECT 1 FROM projects WHERE id='@global'").get())
    throw new Phase10MigrationError("予約済みの @global が Project に存在します");
  if (
    exists.get("project_intakes") &&
    db.prepare("SELECT 1 FROM project_intakes WHERE id IS NULL LIMIT 1").get()
  )
    throw new Phase10MigrationError("Intake に NULL ID が存在します");
}

/** v23: 承認済みの `profileId` 指定を `slotRouteOverrides` へ写す。変換済みの行は変更しない。 */
function backfillSlotRouteOverrides(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT * FROM projects
       WHERE slot_route_overrides_json IS NULL AND slot_profile_overrides_json IS NOT NULL`,
    )
    .all() as {
    id: string;
    slot_profile_overrides_json: string;
    created_at: number;
    updated_at?: number;
  }[];
  const update = db.prepare("UPDATE projects SET slot_route_overrides_json = ? WHERE id = ?");
  for (const row of rows) {
    const routes = slotRouteOverridesFromProfiles(
      parseSlotProfileOverrides(row.slot_profile_overrides_json),
      "recommendation",
      row.updated_at ?? row.created_at,
    );
    if (routes) update.run(JSON.stringify(routes), row.id);
  }
}

function ensureColumnsIdempotent(
  db: Database.Database,
  table: string,
  columns: ReadonlyArray<readonly [string, string]>,
): Set<string> {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  const added = new Set<string>();
  for (const [column, columnDef] of columns) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
      added.add(column);
    }
  }
  return added;
}

const reservationColumns = [
  ["hold_status", "TEXT CHECK (hold_status IN ('ready','held','released','cancelled'))"],
  ["after_intake_ids_json", "TEXT"],
  ["release_gate", "TEXT CHECK (release_gate IN ('landed','work_completed'))"],
  [
    "settled_outcome",
    "TEXT CHECK (settled_outcome IN ('succeeded','failed','cancelled','blocked_untrusted'))",
  ],
  ["settled_at", "INTEGER"],
] as const;

function hasReservationColumns(db: Database.Database) {
  const columns = db.pragma("table_info(project_intakes)") as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
  }>;
  return reservationColumns.every(([name, def]) =>
    columns.some(
      (c) =>
        c.name === name &&
        c.type === def.split(" ")[0] &&
        c.notnull === 0 &&
        c.pk === 0 &&
        c.dflt_value === null,
    ),
  );
}

function migrateReservations(db: Database.Database) {
  ensureColumnsIdempotent(db, "project_intakes", reservationColumns);
  if (!hasReservationColumns(db)) throw new Error("予約配送の列定義が一致しません");
  db.pragma(`user_version = ${MAIN_DB_SCHEMA_VERSION}`);
}

/** 読み取り専用のクエリは同じ Reader のステートメントキャッシュを使う。 */
export interface DbReader {
  prepareRead(sql: string): Database.Statement;
}

interface DbHandles {
  readonly writer: Database.Database;
  readonly reader: Database.Database;
  readonly hasDedicatedReader: boolean;
  readonly dbPath: string;
}

/** 各モジュールが共有する接続とキャッシュ。ステートメントの取得は MainDb に集約する。 */
export interface DbConnection extends DbHandles, DbReader {
  prepareWrite(sql: string): Database.Statement;
  closed: boolean;
  readonly engineSessionSyncStmts: Map<number, Database.Statement>;
  readonly deviceTokenActiveCache: Map<
    string,
    {
      readonly revokedAt: number | null;
      readonly expiresAt: number | null;
      readonly cachedAt: number;
    }
  >;
}

export function openDatabase(dbPath: string): DbHandles {
  const writer = new Database(dbPath);
  if (writer.pragma("page_count", { simple: true }) === 0)
    writer.pragma("auto_vacuum = INCREMENTAL");
  if (dbPath !== ":memory:") {
    writer.pragma("journal_mode = WAL");
    writer.pragma("mmap_size = 33554432");
    writer.pragma("journal_size_limit = 33554432");
  }
  writer.pragma("synchronous = NORMAL");
  writer.pragma("foreign_keys = ON");
  writer.pragma("busy_timeout = 5000");
  writer.pragma("temp_store = MEMORY");
  writer.pragma("cache_size = -8000");

  const currentSchemaVersion = Number(writer.pragma("user_version", { simple: true }) ?? 0);
  const hasGroupSchema =
    currentSchemaVersion >= 30 &&
    Number(
      (writer.prepare(REQUIRED_SCHEMA_COUNT_SQL).get() as { cnt: number } | undefined)?.cnt ?? 0,
    ) === 123 &&
    writer.prepare(REVIEW_COLUMNS_SQL).get() !== undefined &&
    writer
      .prepare("SELECT 1 FROM pragma_table_info('engine_sessions') WHERE name='account_id'")
      .get() !== undefined &&
    writer
      .prepare(
        "SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name IN ('worktree_copy_paths', 'engine_account_overrides_json') HAVING COUNT(*)=2",
      )
      .get() !== undefined &&
    writer
      .prepare("SELECT 1 FROM pragma_table_info('pending_v21_wakeups') WHERE name='project_id'")
      .get() !== undefined;
  if (
    !hasGroupSchema ||
    currentSchemaVersion < MAIN_DB_SCHEMA_VERSION ||
    !hasReservationColumns(writer)
  ) {
    try {
      if (currentSchemaVersion < 29) {
        writer.transaction(() => preflight(writer)).immediate();
        writer.exec(MAIN_DB_SCHEMA_SQL);
        migratePhase7Schema(writer);
      }
      const libraryEntries = Object.entries(LIBRARY_COLUMNS) as Array<[string, string]>;
      writer
        .transaction(() => {
          preflight(writer);
          if (hasGroupSchema) {
            migrateReservations(writer);
            return;
          }
          if (currentSchemaVersion >= 29) {
            writer.exec(MAIN_DB_SCHEMA_SQL);
            migratePhase7Schema(writer);
          }
          writer.exec(REPO_GROUP_SQL);
          ensureColumnsIdempotent(writer, "projects", [
            ["repo_group_id", "TEXT REFERENCES repo_groups(id) ON DELETE SET NULL"],
            ["alias", "TEXT"],
          ]);
          ensureColumnsIdempotent(writer, "project_repositories", [
            ["group_repo_id", "TEXT REFERENCES repo_group_repositories(id) ON DELETE SET NULL"],
          ]);
          ensureColumnsIdempotent(writer, "project_intakes", [
            ["origin_kind", "TEXT CHECK (origin_kind IN ('human_direct','group_coordinator'))"],
            ["origin_message_id", "TEXT"],
          ]);
          ensureColumnsIdempotent(writer, "threads", [
            ["queued_prompt_json", "TEXT"],
            ["startup_json", "TEXT"],
          ]);
          ensureColumnsIdempotent(writer, "tool_calls", [["failure_attribution_json", "TEXT"]]);
          ensureColumnsIdempotent(writer, "shared_context_entries", [
            ["status", "TEXT NOT NULL DEFAULT 'active'"],
            ["retired_reason", "TEXT"],
            ["absorbed_into", "TEXT"],
            ["retired_at_version", "INTEGER"],
          ]);
          ensureColumnsIdempotent(writer, "html_artifacts", [
            ["kind", "TEXT NOT NULL DEFAULT 'html' CHECK (kind IN ('html','interactive'))"],
            ["surface_id", "TEXT"],
            ["revision", "INTEGER"],
            ["schema_json", "TEXT"],
            ["submitted_revision", "INTEGER"],
          ]);
          writer.exec(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_html_artifacts_surface_rev ON html_artifacts(thread_id,surface_id,revision) WHERE surface_id IS NOT NULL",
          );
          ensureColumnsIdempotent(writer, "messages", [
            ["attachments_json", "TEXT"],
            ["model", "TEXT"],
          ]);
          ensureColumnsIdempotent(writer, "projects", [
            ["worktree_copy_paths", "TEXT NOT NULL DEFAULT '[]'"],
            ["max_autonomous_turns", "INTEGER NOT NULL DEFAULT 0"],
            ...libraryEntries,
            ["routing_preset", "TEXT NOT NULL DEFAULT 'balanced'"],
            ["require_independent_review", "INTEGER NOT NULL DEFAULT 1"],
            ["slot_profile_overrides_json", "TEXT"],
            ["slot_route_overrides_json", "TEXT"],
            ["engine_account_overrides_json", "TEXT"],
            ["auto_repair_enabled", "INTEGER NOT NULL DEFAULT 0"],
            [
              "max_repair_attempts",
              "INTEGER NOT NULL DEFAULT 2 CHECK (max_repair_attempts BETWEEN 1 AND 3)",
            ],
          ]);
          ensureColumnsIdempotent(writer, "project_repositories", [
            ["attached", "INTEGER NOT NULL DEFAULT 1"],
            ["shared_write", "INTEGER NOT NULL DEFAULT 0"],
            ["checkout_identity", "TEXT"],
            ["kind", "TEXT NOT NULL DEFAULT 'git'"],
          ]);
          const addedThreadCols = ensureColumnsIdempotent(writer, "threads", [
            ["arena_group_id", "TEXT"],
            ...libraryEntries,
            ["repo_id", "TEXT REFERENCES project_repositories(id)"],
            ["requires_worktree", "INTEGER NOT NULL DEFAULT 0"],
            ["additional_write_repo_ids_json", "TEXT"],
            ["read_only", "INTEGER NOT NULL DEFAULT 0"],
            ["requires_detached_worktree", "INTEGER NOT NULL DEFAULT 0"],
            ["remind_note", "TEXT"],
            ["scheduled_by", "TEXT"],
            ["routing_json", "TEXT"],
            ["used_families_json", "TEXT"],
            ["repair_attempts_since_user", "INTEGER NOT NULL DEFAULT 0"],
            ["pending_verification_turn_id", "TEXT"],
            ["plan_id", "TEXT"],
            ["plan_node_id", "TEXT"],
          ]);
          // 旧 Worker だけを一度移行する。以降の NULL は明示的な Git なしの指定。
          if (addedThreadCols.has("repo_id")) {
            writer.exec(`UPDATE threads SET repo_id = COALESCE(
            (SELECT tw.repo_id FROM thread_worktrees tw JOIN project_repositories r ON tw.repo_id = r.id
             WHERE tw.thread_id = threads.id AND r.project_id = threads.project_id
             ORDER BY r.is_primary DESC, r.id LIMIT 1),
            (SELECT id FROM project_repositories WHERE project_id = threads.project_id AND is_primary = 1 LIMIT 1)
          ) WHERE role = 'worker'`);
          }
          if (addedThreadCols.has("requires_worktree")) {
            writer.exec(`UPDATE threads SET requires_worktree = 1
            WHERE role = 'worker' AND repo_id IS NOT NULL AND (
              id IN (SELECT thread_id FROM thread_worktrees)
              OR id IN (SELECT json_extract(payload_json, '$.threadId') FROM outbox WHERE effect_type = 'CREATE_WORKTREE')
              OR id IN (SELECT worker_thread_id FROM pending_worker_launches WHERE reason = 'untrusted_approval')
            )`);
          }
          const addedArenaCols = ensureColumnsIdempotent(writer, "arenas", [
            ...libraryEntries,
            ["repo_id", "TEXT REFERENCES project_repositories(id)"],
            ["dedup_key", "TEXT"],
            ["context_snapshot_sha256", "TEXT"],
          ]);
          if (addedArenaCols.has("repo_id")) {
            writer.exec(`UPDATE arenas SET repo_id = (SELECT repo_id FROM threads
            WHERE project_id = arenas.project_id AND arena_group_id = arenas.id AND repo_id IS NOT NULL
            ORDER BY id LIMIT 1)`);
          }
          ensureColumnsIdempotent(writer, "thread_worktrees", [["base_remote_ref", "TEXT"]]);
          ensureColumnsIdempotent(writer, "pending_worker_launches", [["base_remote_ref", "TEXT"]]);
          ensureColumnsIdempotent(writer, "failover_suggestions", [
            ["trust_level", "TEXT CHECK (trust_level IN ('trusted', 'untrusted'))"],
          ]);
          ensureColumnsIdempotent(writer, "turns", [
            ["attention_json", "TEXT"],
            ["ordinal", "INTEGER"],
          ]);
          const sessionColumns = ensureColumnsIdempotent(writer, "engine_sessions", [
            ["model", "TEXT"],
            ["account_id", "TEXT NOT NULL DEFAULT 'default'"],
          ]);
          // 旧行はホストの追加アカウントで作成された可能性があり、既定として再開できない。
          if (sessionColumns.has("account_id"))
            writer.exec(
              "UPDATE engine_sessions SET status='superseded' WHERE status='active' AND engine <> 'antigravity'",
            );
          ensureColumnsIdempotent(writer, "engine_circuits", [
            [
              "limit_kind",
              "TEXT CHECK (limit_kind IS NULL OR limit_kind IN ('quota', 'rate_limit', 'overloaded'))",
            ],
            ["provider_resets_at", "INTEGER"],
          ]);
          // Phase 5: untrusted approval metadata, subscription columns, persisted inbox summaries.
          ensureColumnsIdempotent(writer, "permissions", [
            ["privileged", "INTEGER NOT NULL DEFAULT 0 CHECK (privileged IN (0,1))"],
            ["trust_level", "TEXT CHECK (trust_level IN ('trusted', 'untrusted'))"],
            ["origin", "TEXT"],
            ["subscription_id", "TEXT"],
            ["escalation_reason_json", "TEXT"],
          ]);
          ensureColumnsIdempotent(writer, "coordinator_inbox", [
            ["trigger_json", "TEXT"],
            ["summary", "TEXT"],
          ]);
          ensureColumnsIdempotent(writer, "subscriptions", [
            ["name", "TEXT NOT NULL DEFAULT ''"],
            [
              "trust_level",
              "TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('trusted', 'untrusted'))",
            ],
            ["last_triggered_at", "INTEGER"],
            ["last_error", "TEXT"],
            ["dedupe_accepted_count", "INTEGER NOT NULL DEFAULT 0"],
            ["created_at", "INTEGER NOT NULL DEFAULT 0"],
          ]);
          ensureColumnsIdempotent(writer, "subscription_trigger_dedupe", [
            ["event_seq", "INTEGER NOT NULL DEFAULT 0"],
          ]);
          // Phase 6: E2EE device key metadata columns on device_tokens.
          ensureColumnsIdempotent(writer, "device_tokens", [
            [
              "auth_method",
              "TEXT NOT NULL DEFAULT 'token' CHECK (auth_method IN ('token', 'e2ee_key'))",
            ],
            ["public_key_spki", "TEXT"],
            ["public_key_fingerprint", "TEXT"],
            ["route_hint_key_hex", "TEXT"],
          ]);
          if (currentSchemaVersion < 23) backfillSlotRouteOverrides(writer);
          if (currentSchemaVersion < 21) {
            // 起動ロック取得前に移行が確定しても、未配送の再評価対象を次回に引き継ぐ。
            writer.exec(`
            INSERT INTO pending_v21_wakeups(project_id)
            SELECT p.id FROM projects p WHERE p.max_autonomous_turns = 6
            AND (SELECT event_type FROM event_log
                 WHERE project_id = p.id AND event_type IN ('AutonomousLoopPaused','AutonomousLoopResumed')
                 ORDER BY seq DESC LIMIT 1) = 'AutonomousLoopPaused'
            ON CONFLICT(project_id) DO NOTHING
          `);
            writer.exec(
              "UPDATE projects SET max_autonomous_turns = 0 WHERE max_autonomous_turns = 6",
            );
          }
          writer.exec(`CREATE INDEX IF NOT EXISTS idx_projects_group ON projects(repo_group_id);
      CREATE INDEX IF NOT EXISTS idx_project_repositories_group_repo ON project_repositories(group_repo_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_active_alias ON projects(alias) WHERE alias IS NOT NULL AND library_status='active';`);
          writer.exec(MAIN_DB_INDEXES_SQL);
          migrateReservations(writer);
        })
        .immediate();
    } catch (err) {
      writer.close();
      throw err;
    }
  } else {
    writer.exec(BLOB_INDEXES_SQL);
    // Idempotently ensure lightweight partial/expression indexes added for bounded snapshot
    // queries on up-to-date databases without bumping user_version.
    const existingBoundedIndexes = Number(
      (
        writer
          .prepare(
            `SELECT COUNT(*) AS cnt FROM sqlite_master
               WHERE type = 'index'
                 AND name IN (
                   'idx_messages_streaming_thread',
                   'idx_messages_user_thread_ord',
                   'idx_tool_calls_running_thread',
                   'idx_turns_thread_latest','idx_messages_reply','idx_turns_reply'
                 )`,
          )
          .get() as { cnt: number } | undefined
      )?.cnt ?? 0,
    );
    if (existingBoundedIndexes < 6) {
      writer.exec(`
          CREATE INDEX IF NOT EXISTS idx_messages_streaming_thread
            ON messages(thread_id) WHERE status = 'streaming';
          CREATE INDEX IF NOT EXISTS idx_messages_user_thread_ord
            ON messages(thread_id, ordinal, id) WHERE role = 'user';
          CREATE INDEX IF NOT EXISTS idx_tool_calls_running_thread
            ON tool_calls(thread_id) WHERE status = 'running';
          CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(turn_id) WHERE role='assistant' AND status='complete';
          CREATE INDEX IF NOT EXISTS idx_turns_reply ON turns(thread_id, COALESCE(ended_at,started_at)) WHERE status='completed';
          CREATE INDEX IF NOT EXISTS idx_turns_thread_latest
            ON turns(thread_id, COALESCE(ordinal, -1), started_at);
        `);
    }
  }

  // 旧 CHECK 制約のみを移行。後付けの model 列は列順が異なる。
  if (
    !writer
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='engine_sessions' AND instr(sql, ?)>0")
      .get("'closed'")
  ) {
    writer.pragma("foreign_keys = OFF");
    try {
      writer.transaction(() => {
        const columns =
          "id, thread_id, engine, model, account_id, acp_session_id, generation, synced_through_seq, contract_version_injected, context_version_injected, cli_version, status, created_at";
        writer.exec(`CREATE TEMP TABLE session_copy AS SELECT ${columns} FROM engine_sessions;
            DROP TABLE engine_sessions;
            ${ENGINE_SESSIONS_SQL}
            INSERT INTO engine_sessions (${columns}) SELECT * FROM session_copy;
            DROP TABLE session_copy;`);
        if (
          writer.prepare("PRAGMA foreign_key_check(engine_sessions)").get() ||
          writer.prepare("PRAGMA foreign_key_check(turns)").get()
        ) {
          throw new Error("engine_sessions migration foreign_key_check failed");
        }
      })();
    } finally {
      writer.pragma("foreign_keys = ON");
    }
  }

  let reader: Database.Database;
  let hasDedicatedReader: boolean;
  if (dbPath !== ":memory:") {
    reader = new Database(dbPath, { readonly: true, fileMustExist: true });
    reader.pragma("busy_timeout = 5000");
    reader.pragma("query_only = ON");
    reader.pragma("temp_store = MEMORY");
    reader.pragma("cache_size = -4000");
    reader.pragma("mmap_size = 33554432");
    hasDedicatedReader = true;
  } else {
    reader = writer;
    hasDedicatedReader = false;
  }
  return { writer, reader, hasDedicatedReader, dbPath };
}
