import type { DbReader } from "./connection.js";
import { parseJsonRecord, type RawEventRow } from "./row-mappers.js";
import type { StoredEventRow } from "./types.js";

export function canFastSubstringMatchJson(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Reject control chars (< 0x20), double-quote (0x22), backslash (0x5c),
    // and unpaired UTF-16 surrogates (0xD800-0xDFFF) which JSON.stringify escapes.
    if (code < 0x20 || code === 0x22 || code === 0x5c) {
      return false;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      if (code <= 0xdbff && i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      return false;
    }
  }
  return true;
}

export function getCommandReceipt(
  db: DbReader,
  commandId: string,
): {
  readonly commandType: string;
  readonly resultSeq: number;
  readonly targetKey: string | null;
} | null {
  const row = db
    .prepareRead(`SELECT command_type, result_seq FROM command_receipts WHERE command_id = ?`)
    .get(commandId) as { command_type: string; result_seq: number } | undefined;
  if (!row) {
    return null;
  }
  let targetKey: string | null = null;
  if (row.command_type === "FinalizeArenaAdoption") {
    const evRow = db
      .prepareRead(
        `SELECT project_id, aggregate_id, payload_json
         FROM event_log
         WHERE command_id = ? AND event_type = 'ArenaWinnerAdopted'
         LIMIT 1`,
      )
      .get(commandId) as
      | { project_id: string; aggregate_id: string; payload_json: string }
      | undefined;
    if (evRow) {
      const parsed = parseJsonRecord(evRow.payload_json) as {
        arena?: { id?: unknown };
        winnerThreadId?: unknown;
        strategy?: unknown;
        prUrl?: unknown;
      } | null;
      if (parsed) {
        const arenaId = typeof parsed.arena?.id === "string" ? parsed.arena.id : evRow.aggregate_id;
        const winnerId = typeof parsed.winnerThreadId === "string" ? parsed.winnerThreadId : "";
        const strategy =
          parsed.strategy === "pr" || parsed.strategy === "merge"
            ? parsed.strategy
            : typeof parsed.prUrl === "string" && parsed.prUrl.length > 0
              ? "pr"
              : "merge";
        if (arenaId.length > 0 && winnerId.length > 0) {
          targetKey = `${evRow.project_id}:${arenaId}:${winnerId}:${strategy}`;
        }
      }
    }
  } else if (row.command_type === "DiscardArena") {
    const evRow = db
      .prepareRead(
        `SELECT project_id, aggregate_id, payload_json
         FROM event_log
         WHERE command_id = ? AND event_type = 'ArenaDiscarded'
         LIMIT 1`,
      )
      .get(commandId) as
      | { project_id: string; aggregate_id: string; payload_json: string }
      | undefined;
    if (evRow) {
      const parsed = parseJsonRecord(evRow.payload_json) as { arena?: { id?: unknown } } | null;
      if (parsed) {
        const arenaId = typeof parsed.arena?.id === "string" ? parsed.arena.id : evRow.aggregate_id;
        if (arenaId.length > 0) {
          targetKey = `${evRow.project_id}:${arenaId}`;
        }
      }
    }
  } else if (row.command_type === "CommitElicitationResolution") {
    const evRow = db
      .prepareRead(
        `SELECT project_id, aggregate_id, payload_json
         FROM event_log
         WHERE command_id = ? AND event_type = 'ElicitationResolved'
         LIMIT 1`,
      )
      .get(commandId) as
      | { project_id: string; aggregate_id: string; payload_json: string }
      | undefined;
    if (evRow) {
      const parsed = parseJsonRecord(evRow.payload_json) as {
        elicitationId?: unknown;
        action?: unknown;
      } | null;
      const elicitationId =
        typeof parsed?.elicitationId === "string" ? parsed.elicitationId : evRow.aggregate_id;
      const action = typeof parsed?.action === "string" ? parsed.action : "";
      if (elicitationId.length > 0 && action.length > 0) {
        targetKey = `${evRow.project_id}:${elicitationId}:${action}`;
      }
    }
  }
  return { commandType: row.command_type, resultSeq: row.result_seq, targetKey };
}

export function readLatestSeq(db: DbReader, projectId?: string): number {
  if (projectId !== undefined) {
    const row = db
      .prepareRead(
        `SELECT MAX(
           COALESCE((SELECT MAX(seq) FROM event_log WHERE project_id = ?), 0),
           COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'EngineCircuitUpdated'), 0)
         ) AS max_seq`,
      )
      .get(projectId) as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }
  const row = db.prepareRead(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log`).get() as
    | { max_seq: number }
    | undefined;
  return row?.max_seq ?? 0;
}

export function readLatestSeqBefore(db: DbReader, projectId: string, beforeSeq: number): number {
  const row = db
    .prepareRead(
      `SELECT MAX(
         COALESCE((SELECT MAX(seq) FROM event_log WHERE project_id = ? AND seq < ?), 0),
         COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'EngineCircuitUpdated' AND seq < ?), 0)
       ) AS max_seq`,
    )
    .get(projectId, beforeSeq, beforeSeq) as { max_seq: number } | undefined;
  return row?.max_seq ?? 0;
}

export function readCircuitEventSeqsInRange(
  db: DbReader,
  afterSeq: number,
  upToSeq: number,
): number[] {
  const rows = db
    .prepareRead(
      `SELECT seq FROM event_log
       WHERE event_type = 'EngineCircuitUpdated' AND seq > ? AND seq <= ?
       ORDER BY seq ASC`,
    )
    .all(afterSeq, upToSeq) as Array<{ seq: number }>;
  return rows.map((r) => r.seq);
}

export function resolveThreadCheckpointAtSeq(
  db: DbReader,
  projectId: string,
  threadId: string,
  maxSeq: number,
  repoId?: string,
): string | null {
  const rows = db
    .prepareRead(
      `SELECT repo_id, event_type, payload_json
       FROM event_log
       WHERE project_id = ? AND seq <= ?
         AND event_type IN ('ProjectCreated', 'RepositoryAttached', 'PrimaryRepositoryChanged', 'RepositoryDetached',
           'ThreadCreated', 'WorktreeCreated', 'TurnDispatched', 'TurnCompleted', 'TurnFailed')
       ORDER BY seq ASC`,
    )
    .all(projectId, maxSeq) as Array<{
    repo_id: string | null;
    event_type: string;
    payload_json: string;
  }>;

  // v1 の repo_id 未設定イベントには、その時点の既定を使う。
  let primaryRepoId: string | null = null;
  const fastMatch = canFastSubstringMatchJson(threadId);
  let activeRepoId: string | null = null;
  let latestTurnCheckpoint: string | null = null;
  let latestWorktreeBaseCommit: string | null = null;

  for (const row of rows) {
    if (row.event_type === "ProjectCreated") {
      primaryRepoId = row.repo_id;
      continue;
    }
    if (
      row.event_type === "RepositoryAttached" ||
      row.event_type === "RepositoryDetached" ||
      row.event_type === "PrimaryRepositoryChanged"
    ) {
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      primaryRepoId = typeof parsed["primaryRepoId"] === "string" ? parsed["primaryRepoId"] : null;
      const reset = parsed["resetCoordinatorIds"];
      if (Array.isArray(reset) && reset.includes(threadId)) {
        activeRepoId = null;
        latestTurnCheckpoint = null;
        latestWorktreeBaseCommit = null;
      }
      continue;
    }
    if (fastMatch && !row.payload_json.includes(threadId)) {
      continue;
    }
    const parsed = parseJsonRecord(row.payload_json);
    if (!parsed) {
      continue;
    }
    if (row.event_type === "ThreadCreated") {
      const threadObj = parsed["thread"] as
        | { id?: unknown; latestCheckpointRef?: unknown }
        | undefined;
      if (threadObj?.id === threadId) activeRepoId = row.repo_id ?? primaryRepoId;
      if (
        threadObj?.id === threadId &&
        typeof threadObj.latestCheckpointRef === "string" &&
        threadObj.latestCheckpointRef.trim().length > 0
      ) {
        const effectiveRepo = row.repo_id ?? primaryRepoId;
        if (!repoId || effectiveRepo === repoId) {
          latestTurnCheckpoint = threadObj.latestCheckpointRef.trim();
        }
      }
      continue;
    }
    if (row.event_type === "WorktreeCreated") {
      const wtObj = parsed["worktree"] as
        | { threadId?: unknown; repoId?: unknown; baseCommit?: unknown }
        | undefined;
      if (wtObj?.threadId === threadId) {
        const wtRepoId = typeof wtObj.repoId === "string" ? wtObj.repoId : row.repo_id;
        if (wtRepoId) {
          activeRepoId = wtRepoId;
        }
        if (
          (!repoId || wtRepoId === repoId) &&
          typeof wtObj.baseCommit === "string" &&
          wtObj.baseCommit.trim().length > 0
        ) {
          latestWorktreeBaseCommit = wtObj.baseCommit.trim();
        }
      }
      continue;
    }
    if (row.event_type === "TurnDispatched") {
      if (
        parsed["threadId"] === threadId &&
        typeof parsed["startCheckpointRef"] === "string" &&
        parsed["startCheckpointRef"].trim().length > 0
      ) {
        const effectiveRepo = row.repo_id ?? activeRepoId ?? primaryRepoId;
        if (!repoId || effectiveRepo === repoId) {
          latestTurnCheckpoint = parsed["startCheckpointRef"].trim();
        }
      }
      continue;
    }
    if (
      parsed["threadId"] === threadId &&
      typeof parsed["endCheckpointRef"] === "string" &&
      parsed["endCheckpointRef"].trim().length > 0
    ) {
      const effectiveRepo = row.repo_id ?? activeRepoId ?? primaryRepoId;
      if (!repoId || effectiveRepo === repoId) {
        latestTurnCheckpoint = parsed["endCheckpointRef"].trim();
      }
    }
  }
  return latestTurnCheckpoint ?? latestWorktreeBaseCommit;
}

export function hasThreadActivityAfterSeq(
  db: DbReader,
  projectId: string,
  threadId: string,
  afterSeq: number,
): boolean {
  const fastMatch = canFastSubstringMatchJson(threadId);
  const iter = db
    .prepareRead(
      `SELECT aggregate_id, payload_json
       FROM event_log
       WHERE project_id = ? AND seq > ?
         AND event_type IN (
           'TurnRequested',
           'TurnDispatched',
           'TurnCompleted',
           'TurnFailed',
           'TurnInterrupted',
           'MessageStarted',
           'MessageCompleted'
         )`,
    )
    .iterate(projectId, afterSeq) as IterableIterator<{
    aggregate_id: string;
    payload_json: string;
  }>;
  for (const row of iter) {
    if (row.aggregate_id === threadId) {
      return true;
    }
    if (fastMatch && !row.payload_json.includes(threadId)) {
      continue;
    }
    const parsed = parseJsonRecord(row.payload_json);
    if (!parsed) {
      continue;
    }
    if (parsed["threadId"] === threadId) {
      return true;
    }
    const turnObj = parsed["turn"] as { threadId?: unknown } | undefined;
    if (turnObj?.threadId === threadId) {
      return true;
    }
    const itemObj = parsed["item"] as { threadId?: unknown } | undefined;
    if (itemObj?.threadId === threadId) {
      return true;
    }
  }
  return false;
}

export function readEventsSince(
  db: DbReader,
  projectId: string | null,
  afterSeq: number,
): StoredEventRow[] {
  const rows = (
    projectId === null
      ? db
          .prepareRead(
            `SELECT seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id,
                    event_type, event_version, command_id, payload_json, created_at
             FROM event_log
             WHERE seq > ?
             ORDER BY seq ASC`,
          )
          .all(afterSeq)
      : db
          .prepareRead(
            `SELECT seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id,
                    event_type, event_version, command_id, payload_json, created_at
             FROM event_log
             WHERE project_id = ? AND seq > ?
             ORDER BY seq ASC`,
          )
          .all(projectId, afterSeq)
  ) as RawEventRow[];

  return rows.map((row) => ({
    seq: row.seq,
    eventId: row.event_id,
    projectId: row.project_id,
    repoId: row.repo_id,
    aggregateKind: row.aggregate_kind,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    eventVersion: row.event_version,
    commandId: row.command_id,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
  }));
}
