import type { DbConnection, DbReader } from "./connection.js";
import type {
  EngineCircuitStatus,
  EngineConsumptionSummary,
  EngineId,
  FailoverSuggestion,
  ModelConsumptionRow,
} from "./contracts.js";
import {
  mapEngineCircuitRow,
  mapFailoverSuggestionRow,
  type RawEngineCircuitRow,
  type RawFailoverSuggestionRow,
} from "./row-mappers.js";
import type { TurnTokenUsageRecord } from "./types.js";

export function readEngineCircuits(db: DbReader): Partial<Record<EngineId, EngineCircuitStatus>> {
  const rows = db.prepareRead(`SELECT * FROM engine_circuits`).all() as RawEngineCircuitRow[];
  const out: Partial<Record<EngineId, EngineCircuitStatus>> = {};
  for (const row of rows) {
    const mapped = mapEngineCircuitRow(row);
    out[mapped.engine] = mapped;
  }
  return out;
}

export function recordTurnTokenUsage(
  db: DbConnection,
  entries: readonly TurnTokenUsageRecord[],
): void {
  if (entries.length === 0) {
    return;
  }
  const stmt = db.writer.prepare(
    `INSERT OR REPLACE INTO turn_token_usage
         (turn_id, engine, model, input_tokens, output_tokens, cached_tokens, total_tokens, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = db.writer.transaction((items: readonly TurnTokenUsageRecord[]) => {
    for (const item of items) {
      stmt.run(
        item.turnId,
        item.engine,
        item.model?.trim() ?? "",
        Math.max(0, Math.round(item.inputTokens)),
        Math.max(0, Math.round(item.outputTokens)),
        Math.max(0, Math.round(item.cachedTokens)),
        Math.max(0, Math.round(item.totalTokens)),
        item.recordedAt,
      );
    }
  });
  tx(entries);
}

export function queryEngineConsumptionSummary(
  db: DbReader,
  nowMs: number,
): Record<EngineId, EngineConsumptionSummary> {
  const cutoff5h = nowMs - 5 * 60 * 60 * 1_000;
  const cutoff24h = nowMs - 24 * 60 * 60 * 1_000;
  const cutoff7d = nowMs - 7 * 24 * 60 * 60 * 1_000;

  const turnRows = db
    .prepareRead(
      `SELECT
         COALESCE(es.engine, th.preferred_engine) AS engine,
         COALESCE(
           (SELECT u.model FROM turn_token_usage u
            WHERE u.turn_id = t.id AND u.model <> ''
            ORDER BY u.total_tokens DESC LIMIT 1),
           es.model,
           th.preferred_model,
           ''
         ) AS model,
         SUM(CASE WHEN t.started_at >= ? THEN 1 ELSE 0 END) AS turns_5h,
         SUM(CASE WHEN t.started_at >= ? THEN 1 ELSE 0 END) AS turns_24h,
         COUNT(*) AS turns_7d
       FROM turns t
       LEFT JOIN engine_sessions es ON es.id = t.engine_session_id
       LEFT JOIN threads th ON th.id = t.thread_id
       WHERE t.started_at >= ?
         AND t.status IN ('completed', 'failed', 'interrupted', 'streaming', 'dispatched')
       GROUP BY
         COALESCE(es.engine, th.preferred_engine),
         COALESCE(
           (SELECT u.model FROM turn_token_usage u
            WHERE u.turn_id = t.id AND u.model <> ''
            ORDER BY u.total_tokens DESC LIMIT 1),
           es.model,
           th.preferred_model,
           ''
         )`,
    )
    .all(cutoff5h, cutoff24h, cutoff7d) as Array<{
    engine: string;
    model: string;
    turns_5h: number;
    turns_24h: number;
    turns_7d: number;
  }>;

  const tokenRows = db
    .prepareRead(
      `SELECT
         engine,
         model,
         SUM(CASE WHEN recorded_at >= ? THEN total_tokens ELSE 0 END) AS tokens_24h,
         SUM(total_tokens) AS tokens_7d
       FROM turn_token_usage
       WHERE recorded_at >= ?
       GROUP BY engine, model`,
    )
    .all(cutoff24h, cutoff7d) as Array<{
    engine: string;
    model: string;
    tokens_24h: number;
    tokens_7d: number;
  }>;

  type MutableModelAcc = {
    model: string | null;
    turnsLast5h: number;
    turnsLast24h: number;
    turnsLast7d: number;
    totalTokensLast24h: number | null;
    totalTokensLast7d: number | null;
  };
  const byEngine = new Map<EngineId, Map<string, MutableModelAcc>>();
  const enginesList: readonly EngineId[] = ["claude", "codex", "antigravity", "grok"];
  for (const eng of enginesList) {
    byEngine.set(eng, new Map());
  }

  const getOrCreate = (engine: EngineId, rawModel: string): MutableModelAcc => {
    const normalized = rawModel.trim();
    let map = byEngine.get(engine);
    if (!map) {
      map = new Map();
      byEngine.set(engine, map);
    }
    let acc = map.get(normalized);
    if (!acc) {
      acc = {
        model: normalized.length > 0 ? normalized : null,
        turnsLast5h: 0,
        turnsLast24h: 0,
        turnsLast7d: 0,
        totalTokensLast24h: null,
        totalTokensLast7d: null,
      };
      map.set(normalized, acc);
    }
    return acc;
  };

  for (const row of turnRows) {
    if (!byEngine.has(row.engine as EngineId)) continue;
    const acc = getOrCreate(row.engine as EngineId, row.model ?? "");
    acc.turnsLast5h += row.turns_5h ?? 0;
    acc.turnsLast24h += row.turns_24h ?? 0;
    acc.turnsLast7d += row.turns_7d ?? 0;
  }

  for (const row of tokenRows) {
    if (!byEngine.has(row.engine as EngineId)) continue;
    const acc = getOrCreate(row.engine as EngineId, row.model ?? "");
    if (row.tokens_24h > 0) {
      acc.totalTokensLast24h = (acc.totalTokensLast24h ?? 0) + row.tokens_24h;
    }
    if (row.tokens_7d > 0) {
      acc.totalTokensLast7d = (acc.totalTokensLast7d ?? 0) + row.tokens_7d;
    }
  }

  const result = {} as Record<EngineId, EngineConsumptionSummary>;
  for (const eng of enginesList) {
    const models = Array.from(byEngine.get(eng)?.values() ?? []).sort(
      (a, b) =>
        b.turnsLast24h - a.turnsLast24h ||
        b.turnsLast7d - a.turnsLast7d ||
        (b.totalTokensLast7d ?? 0) - (a.totalTokensLast7d ?? 0) ||
        (a.model ?? "").localeCompare(b.model ?? ""),
    );
    let turnsLast5h = 0;
    let turnsLast24h = 0;
    let turnsLast7d = 0;
    let totalTokensLast24h: number | null = null;
    let totalTokensLast7d: number | null = null;
    for (const m of models) {
      turnsLast5h += m.turnsLast5h;
      turnsLast24h += m.turnsLast24h;
      turnsLast7d += m.turnsLast7d;
      if (m.totalTokensLast24h !== null) {
        totalTokensLast24h = (totalTokensLast24h ?? 0) + m.totalTokensLast24h;
      }
      if (m.totalTokensLast7d !== null) {
        totalTokensLast7d = (totalTokensLast7d ?? 0) + m.totalTokensLast7d;
      }
    }
    const byModel: ModelConsumptionRow[] = models.map((m) => ({
      model: m.model,
      turnsLast5h: m.turnsLast5h,
      turnsLast24h: m.turnsLast24h,
      turnsLast7d: m.turnsLast7d,
      totalTokensLast24h: m.totalTokensLast24h,
      totalTokensLast7d: m.totalTokensLast7d,
    }));
    result[eng] = {
      turnsLast5h,
      turnsLast24h,
      turnsLast7d,
      totalTokensLast24h,
      totalTokensLast7d,
      byModel,
    };
  }
  return result;
}

export function listFailoverSuggestions(db: DbReader, projectId?: string): FailoverSuggestion[] {
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT * FROM failover_suggestions WHERE project_id = ? ORDER BY created_at ASC`,
          )
          .all(projectId)
      : db.prepareRead(`SELECT * FROM failover_suggestions ORDER BY created_at ASC`).all()
  ) as RawFailoverSuggestionRow[];
  return rows.map(mapFailoverSuggestionRow);
}
