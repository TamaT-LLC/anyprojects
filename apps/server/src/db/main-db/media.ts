import { mapMediaArtifactRow, type RawMediaArtifactRow } from "../phase7-rows.js";
import type { DbReader } from "./connection.js";
import {
  CHAT_SCOPE,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  type MediaArtifact,
} from "./contracts.js";

export function listMediaArtifactsForSnapshot(db: DbReader, projectId: string): MediaArtifact[] {
  const whereClause =
    projectId === CHAT_SCOPE
      ? `th.project_id IS NULL AND th.library_status = 'active'`
      : projectId === ""
        ? `th.library_status = 'active' AND (th.project_id IS NULL OR p.library_status = 'active')`
        : `th.project_id = ? AND th.library_status = 'active'`;

  const sql = `
      SELECT *
      FROM (
        SELECT ma.*,
               ROW_NUMBER() OVER (
                 PARTITION BY CASE
                   WHEN ma.source_kind = 'turn' THEN 'turn:' || ma.thread_id
                   ELSE ma.source_kind || ':' || ma.source_id
                 END
                 ORDER BY ma.created_at DESC, ma.id DESC
               ) AS rn
        FROM media_artifacts ma
        INNER JOIN threads th ON th.id = ma.thread_id
        LEFT JOIN projects p ON p.id = th.project_id
        WHERE ${whereClause}
      )
      WHERE rn <= ?
      ORDER BY created_at ASC, id ASC`;

  const stmt = db.prepareRead(sql);
  const rows = (
    projectId && projectId !== CHAT_SCOPE
      ? stmt.all(projectId, MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE)
      : stmt.all(MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE)
  ) as RawMediaArtifactRow[];
  return rows.map(mapMediaArtifactRow);
}

export function listMediaArtifactsByThread(
  db: DbReader,
  threadId: string,
  beforeCreatedAt: number | undefined,
  limit: number,
): MediaArtifact[] {
  const cappedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = (
    beforeCreatedAt !== undefined
      ? db
          .prepareRead(
            `SELECT * FROM media_artifacts
             WHERE thread_id = ? AND created_at < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(threadId, beforeCreatedAt, cappedLimit)
      : db
          .prepareRead(
            `SELECT * FROM media_artifacts
             WHERE thread_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(threadId, cappedLimit)
  ) as RawMediaArtifactRow[];
  return rows.map(mapMediaArtifactRow);
}

export function findAvailableProjectMedia(
  db: DbReader,
  projectId: string,
  name: string,
): MediaArtifact | null {
  const row = db
    .prepareRead(
      `SELECT ma.* FROM media_artifacts ma
       INNER JOIN threads th ON th.id = ma.thread_id AND th.project_id = ma.project_id
       INNER JOIN projects p ON p.id = ma.project_id
       WHERE ma.project_id = ? AND ma.availability = 'available' AND p.library_status = 'active'
         AND (th.library_status = 'active' OR (th.library_status = 'archived' AND th.role = 'worker'))
         AND (ma.relative_path = ? OR substr(ma.relative_path, -length(?) - 1) = '/' || ? OR ma.label = ?)
       ORDER BY ma.created_at DESC, ma.id DESC LIMIT 1`,
    )
    .get(projectId, name, name, name, name) as RawMediaArtifactRow | undefined;
  return row ? mapMediaArtifactRow(row) : null;
}

export function getMediaArtifactById(db: DbReader, id: string): MediaArtifact | null {
  const row = db.prepareRead(`SELECT * FROM media_artifacts WHERE id = ?`).get(id) as
    | RawMediaArtifactRow
    | undefined;
  return row ? mapMediaArtifactRow(row) : null;
}

export function countAvailableRefsBySha256(db: DbReader, sha256: string): number {
  const row = db
    .prepareRead(
      `SELECT COUNT(*) AS cnt FROM media_artifacts WHERE sha256 = ? AND availability = 'available'`,
    )
    .get(sha256) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function listEvictableMediaArtifacts(db: DbReader): MediaArtifact[] {
  const rows = db
    .prepareRead(
      `SELECT * FROM media_artifacts
       WHERE availability = 'available'
       ORDER BY CASE kind WHEN 'video' THEN 0 WHEN 'audio' THEN 1 ELSE 2 END, created_at ASC, id ASC`,
    )
    .all() as RawMediaArtifactRow[];
  return rows.map(mapMediaArtifactRow);
}

export function listAllAvailableMediaSha256s(db: DbReader): string[] {
  const rows = db
    .prepareRead(
      `SELECT DISTINCT sha256 FROM media_artifacts WHERE availability = 'available' ORDER BY sha256 ASC`,
    )
    .all() as Array<{ sha256: string }>;
  return rows.map((row) => row.sha256);
}
