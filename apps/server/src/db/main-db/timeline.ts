import { mapElicitationRow, type RawElicitationRow } from "../phase7-rows.js";
import type { DbReader } from "./connection.js";
import {
  CHAT_SCOPE,
  DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
  DEFAULT_TIMELINE_PAGE_LIMIT,
  type Elicitation,
  MAX_TIMELINE_PAGE_LIMIT,
  type MessageItem,
  type Permission,
  type TimelineItem,
  type Turn,
} from "./contracts.js";
import {
  mapBtwChipRow,
  mapHtmlArtifact,
  mapMessage,
  mapPermission,
  mapToolCall,
  mapTurn,
  type RawBtwChipRow,
  type RawHtmlArtifactRow,
  type RawMessageRow,
  type RawPermissionRow,
  type RawToolCallRow,
  type RawTurnRow,
} from "./row-mappers.js";
import { VISIBLE_THREAD_JOIN, VISIBLE_THREAD_WHERE } from "./thread-sql.js";
import type { ThreadHistoryResult, ThreadTimelinePageResult } from "./types.js";

const MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS = 20;

function hasOlderTimelineItemBefore(
  db: DbReader,
  threadId: string,
  ordinal: number,
  includeBtwChips: boolean,
): boolean {
  if (
    db
      .prepareRead(`SELECT 1 FROM messages WHERE thread_id = ? AND ordinal < ? LIMIT 1`)
      .get(threadId, ordinal) !== undefined
  ) {
    return true;
  }
  if (
    db
      .prepareRead(`SELECT 1 FROM tool_calls WHERE thread_id = ? AND ordinal < ? LIMIT 1`)
      .get(threadId, ordinal) !== undefined
  ) {
    return true;
  }
  if (
    db
      .prepareRead(`SELECT 1 FROM html_artifacts WHERE thread_id = ? AND ordinal < ? LIMIT 1`)
      .get(threadId, ordinal) !== undefined
  ) {
    return true;
  }
  if (
    includeBtwChips &&
    db
      .prepareRead(`SELECT 1 FROM btw_chips WHERE thread_id = ? AND ordinal < ? LIMIT 1`)
      .get(threadId, ordinal) !== undefined
  ) {
    return true;
  }
  return false;
}

export function readThreadTimelineSlice(
  db: DbReader,
  options: {
    readonly threadId: string;
    readonly limit: number | null;
    readonly beforeOrdinal: number | null;
    readonly liveInflightText?: ReadonlyMap<string, string> | undefined;
    readonly includeBtwChips: boolean;
    readonly includeInflightOutsideWindow: boolean;
  },
): {
  readonly itemIds: string[];
  readonly items: Record<string, TimelineItem>;
  readonly referencedTurnIds: Set<string>;
  readonly hasMore: boolean;
  readonly oldestOrdinal: number | null;
} {
  const {
    threadId,
    limit,
    beforeOrdinal,
    liveInflightText,
    includeBtwChips,
    includeInflightOutsideWindow,
  } = options;

  type CandidateEntry = {
    readonly id: string;
    readonly ordinal: number;
    readonly item: TimelineItem;
    readonly turnId: string | null;
  };

  const fetchLimit = limit !== null ? limit + 1 : null;
  const candidates: CandidateEntry[] = [];

  const msgRows = (
    beforeOrdinal !== null
      ? fetchLimit !== null
        ? db
            .prepareRead(
              `SELECT * FROM messages WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
            )
            .all(threadId, beforeOrdinal, fetchLimit)
        : db
            .prepareRead(
              `SELECT * FROM messages WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
            )
            .all(threadId, beforeOrdinal)
      : fetchLimit !== null
        ? db
            .prepareRead(`SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`)
            .all(threadId, fetchLimit)
        : db
            .prepareRead(`SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal ASC`)
            .all(threadId)
  ) as RawMessageRow[];
  for (const row of msgRows) {
    const mapped = mapMessage(row);
    const liveText = mapped.status === "streaming" ? liveInflightText?.get(mapped.id) : undefined;
    const merged: MessageItem = liveText !== undefined ? { ...mapped, text: liveText } : mapped;
    candidates.push({
      id: merged.id,
      ordinal: row.ordinal,
      item: merged,
      turnId: merged.turnId,
    });
  }

  const toolCallRows = (
    beforeOrdinal !== null
      ? fetchLimit !== null
        ? db
            .prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
            )
            .all(threadId, beforeOrdinal, fetchLimit)
        : db
            .prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
            )
            .all(threadId, beforeOrdinal)
      : fetchLimit !== null
        ? db
            .prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
            )
            .all(threadId, fetchLimit)
        : db
            .prepareRead(`SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal ASC`)
            .all(threadId)
  ) as RawToolCallRow[];
  for (const row of toolCallRows) {
    const mapped = mapToolCall(row);
    candidates.push({
      id: mapped.id,
      ordinal: row.ordinal,
      item: mapped,
      turnId: mapped.turnId,
    });
  }

  const artifactRows = (
    beforeOrdinal !== null
      ? fetchLimit !== null
        ? db
            .prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
            )
            .all(threadId, beforeOrdinal, fetchLimit)
        : db
            .prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
            )
            .all(threadId, beforeOrdinal)
      : fetchLimit !== null
        ? db
            .prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
            )
            .all(threadId, fetchLimit)
        : db
            .prepareRead(`SELECT * FROM html_artifacts WHERE thread_id = ? ORDER BY ordinal ASC`)
            .all(threadId)
  ) as RawHtmlArtifactRow[];
  for (const row of artifactRows) {
    const mapped = mapHtmlArtifact(row);
    candidates.push({
      id: mapped.id,
      ordinal: row.ordinal,
      item: mapped,
      turnId: mapped.turnId,
    });
  }

  if (includeBtwChips) {
    const btwRows = (
      beforeOrdinal !== null
        ? fetchLimit !== null
          ? db
              .prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
              )
              .all(threadId, beforeOrdinal, fetchLimit)
          : db
              .prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
              )
              .all(threadId, beforeOrdinal)
        : fetchLimit !== null
          ? db
              .prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
              )
              .all(threadId, fetchLimit)
          : db
              .prepareRead(`SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal ASC`)
              .all(threadId)
    ) as RawBtwChipRow[];
    for (const row of btwRows) {
      const mapped = mapBtwChipRow(row);
      candidates.push({
        id: mapped.id,
        ordinal: row.ordinal,
        item: mapped,
        turnId: null,
      });
    }
  }

  if (candidates.length > 1) {
    candidates.sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  let windowEntries: CandidateEntry[];
  let hasMore = false;
  let oldestOrdinal: number | null = null;

  if (candidates.length === 0) {
    windowEntries = [];
  } else if (limit === null || candidates.length <= limit) {
    windowEntries = candidates;
    oldestOrdinal = windowEntries[0]?.ordinal ?? null;
    hasMore = false;
  } else {
    let cutIndex = candidates.length - limit;
    while (cutIndex > 0) {
      const prevEntry = candidates[cutIndex - 1];
      const curEntry = candidates[cutIndex];
      if (!prevEntry || !curEntry || prevEntry.ordinal !== curEntry.ordinal) {
        break;
      }
      cutIndex -= 1;
    }
    windowEntries = candidates.slice(cutIndex);
    oldestOrdinal = windowEntries[0]?.ordinal ?? null;
    hasMore =
      cutIndex > 0
        ? true
        : oldestOrdinal !== null &&
          hasOlderTimelineItemBefore(db, threadId, oldestOrdinal, includeBtwChips);
  }

  let finalEntries = windowEntries;
  if (includeInflightOutsideWindow && hasMore) {
    const includedIds = new Set(windowEntries.map((entry) => entry.id));
    const pinnedEntries: CandidateEntry[] = [];
    const streamingRows = db
      .prepareRead(`SELECT * FROM messages WHERE thread_id = ? AND status = 'streaming'`)
      .all(threadId) as RawMessageRow[];
    for (const row of streamingRows) {
      if (includedIds.has(row.id)) continue;
      const mapped = mapMessage(row);
      const liveText = liveInflightText?.get(mapped.id);
      const merged: MessageItem = liveText !== undefined ? { ...mapped, text: liveText } : mapped;
      includedIds.add(merged.id);
      pinnedEntries.push({
        id: merged.id,
        ordinal: row.ordinal,
        item: merged,
        turnId: merged.turnId,
      });
    }
    const runningToolRows = db
      .prepareRead(`SELECT * FROM tool_calls WHERE thread_id = ? AND status = 'running'`)
      .all(threadId) as RawToolCallRow[];
    for (const row of runningToolRows) {
      if (includedIds.has(row.id)) continue;
      const mapped = mapToolCall(row);
      includedIds.add(mapped.id);
      pinnedEntries.push({
        id: mapped.id,
        ordinal: row.ordinal,
        item: mapped,
        turnId: mapped.turnId,
      });
    }
    if (pinnedEntries.length > 0) {
      finalEntries = [...pinnedEntries, ...windowEntries].sort(
        (a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    }
  }

  const itemIds: string[] = [];
  const items: Record<string, TimelineItem> = {};
  const referencedTurnIds = new Set<string>();
  for (const entry of finalEntries) {
    itemIds.push(entry.id);
    items[entry.id] = entry.item;
    if (entry.turnId !== null) {
      referencedTurnIds.add(entry.turnId);
    }
  }

  return {
    itemIds,
    items,
    referencedTurnIds,
    hasMore,
    oldestOrdinal,
  };
}

export function readTurnsByIds(db: DbReader, turnIds: ReadonlySet<string>): Record<string, Turn> {
  const out: Record<string, Turn> = {};
  if (turnIds.size === 0) {
    return out;
  }
  const ids = Array.from(turnIds);
  const rows =
    ids.length === 1
      ? (() => {
          const row = db.prepareRead(`SELECT * FROM turns WHERE id = ?`).get(ids[0]) as
            | RawTurnRow
            | undefined;
          return row ? [row] : [];
        })()
      : (db
          .prepareRead(`SELECT * FROM turns WHERE id IN (SELECT value FROM json_each(?))`)
          .all(JSON.stringify(ids)) as RawTurnRow[]);
  for (const row of rows) {
    const turn = mapTurn(row);
    out[turn.id] = turn;
  }
  return out;
}

export function readThreadHistoryImpl(
  db: DbReader,
  threadId: string,
  liveInflightText?: ReadonlyMap<string, string>,
): ThreadHistoryResult | null {
  const visible = db
    .prepareRead(
      `SELECT th.id
       FROM threads th
       ${VISIBLE_THREAD_JOIN}
       WHERE th.id = ? AND ${VISIBLE_THREAD_WHERE}`,
    )
    .get(threadId) as { id: string } | undefined;
  if (!visible) {
    return null;
  }
  const slice = readThreadTimelineSlice(db, {
    threadId,
    limit: DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
    beforeOrdinal: null,
    liveInflightText,
    includeBtwChips: true,
    includeInflightOutsideWindow: true,
  });
  const turns = readTurnsByIds(db, slice.referencedTurnIds);
  const elicitations = readElicitationsByTurnIds(db, threadId, slice.referencedTurnIds);
  const permissions = readPermissionsByTurnIds(db, threadId, slice.referencedTurnIds);
  return {
    timeline: slice.itemIds,
    items: slice.items,
    turns,
    elicitations,
    permissions,
    hasMore: slice.hasMore,
    oldestOrdinal: slice.oldestOrdinal,
  };
}

function readElicitationsByTurnIds(
  db: DbReader,
  threadId: string,
  turnIds: ReadonlySet<string>,
): Record<string, Elicitation> {
  const out: Record<string, Elicitation> = {};
  if (turnIds.size === 0) {
    return out;
  }
  const ids = Array.from(turnIds);
  const rows = (
    ids.length === 1
      ? db
          .prepareRead(
            `SELECT * FROM elicitations WHERE thread_id = ? AND turn_id = ? ORDER BY created_at ASC`,
          )
          .all(threadId, ids[0])
      : db
          .prepareRead(
            `SELECT * FROM elicitations
             WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?))
             ORDER BY created_at ASC`,
          )
          .all(threadId, JSON.stringify(ids))
  ) as RawElicitationRow[];
  for (const row of rows) {
    const elicitation = mapElicitationRow(row);
    out[elicitation.id] = elicitation;
  }
  return out;
}

function readPermissionsByTurnIds(
  db: DbReader,
  threadId: string,
  turnIds: ReadonlySet<string>,
): Record<string, Permission> {
  const out: Record<string, Permission> = {};
  if (turnIds.size === 0) {
    return out;
  }
  const ids = Array.from(turnIds);
  const rows = (
    ids.length === 1
      ? db
          .prepareRead(
            `SELECT * FROM permissions WHERE thread_id = ? AND turn_id = ? ORDER BY created_at ASC`,
          )
          .all(threadId, ids[0])
      : db
          .prepareRead(
            `SELECT * FROM permissions
             WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?))
             ORDER BY created_at ASC`,
          )
          .all(threadId, JSON.stringify(ids))
  ) as RawPermissionRow[];
  for (const row of rows) {
    const permission = mapPermission(row);
    out[permission.id] = permission;
  }
  return out;
}

export function readOlderUserMessageHints(
  db: DbReader,
  threadId: string,
  beforeOrdinal: number,
): { readonly ids: string[]; readonly hasMore: boolean } {
  const rows = db
    .prepareRead(
      `SELECT id FROM messages
       WHERE thread_id = ? AND role = 'user' AND ordinal < ?
       ORDER BY ordinal DESC
       LIMIT ?`,
    )
    .all(threadId, beforeOrdinal, MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS + 1) as Array<{
    id: string;
  }>;
  const hasMore = rows.length > MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS;
  const sliced = hasMore ? rows.slice(0, MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS) : rows;
  return {
    ids: sliced.map((r) => r.id),
    hasMore,
  };
}

export function readThreadTimelinePageImpl(
  db: DbReader,
  projectId: string,
  threadId: string,
  beforeOrdinal: number,
  limit: number,
  liveInflightText?: ReadonlyMap<string, string>,
): ThreadTimelinePageResult | null {
  if (
    !projectId ||
    projectId === "@global" ||
    !threadId ||
    !Number.isSafeInteger(beforeOrdinal) ||
    beforeOrdinal < 0
  ) {
    return null;
  }
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(MAX_TIMELINE_PAGE_LIMIT, Math.floor(limit)))
    : DEFAULT_TIMELINE_PAGE_LIMIT;
  const threadProjectParam = projectId === CHAT_SCOPE ? null : projectId;
  const visible = db
    .prepareRead(
      `SELECT th.id
       FROM threads th
       ${VISIBLE_THREAD_JOIN}
       WHERE th.id = ?
         AND th.project_id IS ?
         AND ${VISIBLE_THREAD_WHERE}`,
    )
    .get(threadId, threadProjectParam) as { id: string } | undefined;
  if (!visible) {
    return null;
  }
  const slice = readThreadTimelineSlice(db, {
    threadId,
    limit: safeLimit,
    beforeOrdinal,
    liveInflightText,
    includeBtwChips: projectId !== CHAT_SCOPE,
    includeInflightOutsideWindow: false,
  });
  const turns = readTurnsByIds(db, slice.referencedTurnIds);
  const elicitations = readElicitationsByTurnIds(db, threadId, slice.referencedTurnIds);
  const permissions = readPermissionsByTurnIds(db, threadId, slice.referencedTurnIds);
  return {
    itemIds: slice.itemIds,
    items: slice.items,
    turns,
    elicitations,
    permissions,
    hasMore: slice.hasMore,
    oldestOrdinal: slice.oldestOrdinal,
  };
}
