import type Database from "better-sqlite3";
import {
  DECISIONS_COLUMNS_SQL,
  PHASE7_INDEXES_SQL,
  PHASE7_TABLES_SQL,
  PROJECT_PERMISSION_SQL,
  THREAD_PERMISSION_SQL,
  TURNS_COLUMNS_SQL,
} from "./schema.js";

function ensureColumnsIdempotent(
  db: Database.Database,
  table: string,
  columns: ReadonlyArray<readonly [string, string]>,
): void {
  const tableExists = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(table);
  if (!tableExists) {
    return;
  }
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  for (const [column, columnDef] of columns) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
    }
  }
}

/**
 * Idempotently upgrades a Phase 0-6 `main.db` to Phase 7 / 7.5 schema:
 * 1. Rebuilds `turns` under `PRAGMA foreign_keys = OFF` when its `trigger_kind` CHECK lacks
 *    `'verification_repair'` or `'coordinator_steer'`, preserving rows & indexes and verifying
 *    `PRAGMA foreign_key_check` returns 0 rows before commit.
 * 2. Adds `projects` (`auto_repair_enabled`, `max_repair_attempts`) and `threads`
 *    (`repair_attempts_since_user`, `pending_verification_turn_id`, `plan_id`, `plan_node_id`).
 * 3. Creates all §6.1 Phase 7 / 7.5 tables and indexes.
 */
export function migratePhase7Schema(db: Database.Database): void {
  const turnsSchemaRow = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'turns'")
    .get() as { sql: string } | undefined;

  const needsTurnsRebuild =
    turnsSchemaRow !== undefined &&
    (!turnsSchemaRow.sql.includes("'verification_repair'") ||
      !turnsSchemaRow.sql.includes("'coordinator_steer'"));

  if (needsTurnsRebuild) {
    // PRAGMA foreign_keys cannot be changed inside an active transaction in SQLite.
    db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        const existingObjects = db
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE tbl_name = 'turns' AND type IN ('index', 'trigger') AND sql IS NOT NULL",
          )
          .all() as Array<{ sql: string }>;
        const existingColumns = new Set(
          (db.pragma("table_info(turns)") as Array<{ name: string }>).map((c) => c.name),
        );

        db.exec(`CREATE TABLE turns_v7 (${TURNS_COLUMNS_SQL})`);
        const nextColumns = (db.pragma("table_info(turns_v7)") as Array<{ name: string }>).map(
          (c) => c.name,
        );
        const copyColumns = nextColumns.filter((name) => existingColumns.has(name)).join(",");
        if (copyColumns.length > 0) {
          db.exec(`INSERT INTO turns_v7 (${copyColumns}) SELECT ${copyColumns} FROM turns;`);
        }
        db.exec(`DROP TABLE turns;
          ALTER TABLE turns_v7 RENAME TO turns;`);

        for (const obj of existingObjects) {
          db.exec(obj.sql);
        }

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `Phase 7 migration foreign_key_check failed with ${fkViolations.length} violation(s)`,
          );
        }
      })();
    } finally {
      db.pragma("foreign_keys = ON");
    }
  }

  const decisionsSchemaRow = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'decisions'")
    .get() as { sql: string } | undefined;

  const needsDecisionsRebuild =
    decisionsSchemaRow !== undefined &&
    !decisionsSchemaRow.sql.includes(
      "kind IN ('permission', 'question') AND thread_id IS NOT NULL",
    );

  if (needsDecisionsRebuild) {
    db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        ensureColumnsIdempotent(db, "decisions", [
          [
            "risk_level",
            "TEXT CHECK (risk_level IS NULL OR risk_level IN ('low', 'medium', 'high', 'critical'))",
          ],
          ["reason", "TEXT"],
        ]);
        const existingObjects = db
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE tbl_name = 'decisions' AND type IN ('index', 'trigger') AND sql IS NOT NULL",
          )
          .all() as Array<{ sql: string }>;
        const existingColumns = new Set(
          (db.pragma("table_info(decisions)") as Array<{ name: string }>).map((c) => c.name),
        );

        db.exec(`CREATE TABLE decisions_v12 (${DECISIONS_COLUMNS_SQL})`);
        const nextColumns = (db.pragma("table_info(decisions_v12)") as Array<{ name: string }>).map(
          (c) => c.name,
        );
        const copyColumns = nextColumns.filter((name) => existingColumns.has(name)).join(",");
        if (copyColumns.length > 0) {
          db.exec(
            `INSERT INTO decisions_v12 (${copyColumns}) SELECT ${copyColumns} FROM decisions;`,
          );
        }
        db.exec(`DROP TABLE decisions;
          ALTER TABLE decisions_v12 RENAME TO decisions;`);

        for (const obj of existingObjects) {
          db.exec(obj.sql);
        }

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `v12 decisions migration foreign_key_check failed with ${fkViolations.length} violation(s)`,
          );
        }
      })();
    } finally {
      db.pragma("foreign_keys = ON");
    }
  }

  db.transaction(() => {
    ensureColumnsIdempotent(db, "projects", [
      ["permission_mode", PROJECT_PERMISSION_SQL],
      ["slot_profile_overrides_json", "TEXT"],
      ["slot_route_overrides_json", "TEXT"],
      ["engine_account_overrides_json", "TEXT"],
      ["auto_repair_enabled", "INTEGER NOT NULL DEFAULT 0"],
      [
        "max_repair_attempts",
        "INTEGER NOT NULL DEFAULT 2 CHECK (max_repair_attempts BETWEEN 1 AND 3)",
      ],
    ]);
    ensureColumnsIdempotent(db, "threads", [
      ["permission_mode", THREAD_PERMISSION_SQL],
      ["repair_attempts_since_user", "INTEGER NOT NULL DEFAULT 0"],
      ["pending_verification_turn_id", "TEXT"],
      ["plan_id", "TEXT"],
      ["plan_node_id", "TEXT"],
    ]);
    ensureColumnsIdempotent(db, "tool_calls", [["output_summary", "TEXT"]]);
    ensureColumnsIdempotent(db, "turns", [
      ["ordinal", "INTEGER"],
      // v24: ターンを動かした経路。既存の行は不明のまま残す。
      ["execution_engine", "TEXT"],
      ["execution_model", "TEXT"],
      ["execution_effort", "TEXT"],
    ]);
    ensureColumnsIdempotent(db, "repository_verification_specs", [["artifact_globs_json", "TEXT"]]);
    ensureColumnsIdempotent(db, "verification_runs", [
      ["base_target", "TEXT CHECK (base_target IS NULL OR base_target IN ('local', 'remote'))"],
      ["red_green_proof_json", "TEXT"],
      ["harvest_warnings_json", "TEXT"],
    ]);
    ensureColumnsIdempotent(db, "workspace_verification_runs", [["harvest_warnings_json", "TEXT"]]);
    ensureColumnsIdempotent(db, "decisions", [
      [
        "risk_level",
        "TEXT CHECK (risk_level IS NULL OR risk_level IN ('low', 'medium', 'high', 'critical'))",
      ],
      ["reason", "TEXT"],
    ]);
    ensureColumnsIdempotent(db, "execution_plans", [
      ["hold", "INTEGER NOT NULL DEFAULT 0"],
      ["plan_version", "INTEGER NOT NULL DEFAULT 1 CHECK (plan_version IN (1, 2))"],
      ["linked_pr_urls_json", "TEXT"],
    ]);
    ensureColumnsIdempotent(db, "execution_plan_nodes", [
      ["pending_repair_run_id", "TEXT REFERENCES verification_runs(id)"],
      ["proof_mode", "TEXT CHECK (proof_mode IS NULL OR proof_mode IN ('standard', 'red_green'))"],
      ["repro_command_ids_json", "TEXT"],
      ["synthesized_for_node_id", "TEXT"],
      ["max_review_rounds", "INTEGER"],
      ["review_repair_remaining", "INTEGER"],
      ["rejected_head_tree_hashes_json", "TEXT NOT NULL DEFAULT '[]'"],
    ]);
    // v24: 実際に動いたモデルごとに実績を分ける。既存の行は「不明・差し戻し 0 回」のまま残す。
    ensureColumnsIdempotent(db, "routing_outcomes", [
      ["actual_model", "TEXT"],
      ["actual_effort", "TEXT"],
      ["review_reject_count", "INTEGER NOT NULL DEFAULT 0"],
      ["source", "TEXT"],
      ["first_pass_reviewed", "INTEGER"],
      ["final_review_verdict", "TEXT"],
      ["target_tree_hash", "TEXT"],
      ["review_cycle_json", "TEXT"],
    ]);

    db.exec(PHASE7_TABLES_SQL);
    db.exec(PHASE7_INDEXES_SQL);
  })();
}
