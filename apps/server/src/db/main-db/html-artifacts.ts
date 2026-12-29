import type { DbConnection, DbReader } from "./connection.js";
import {
  CHAT_SCOPE,
  carryCompatibleSurfaceValues,
  type ElicitationFormSchema,
  type HtmlArtifactSummary,
  isSurfaceValues,
  type SurfaceDraft,
  type SurfaceDraftReply,
  type SurfaceDraftRequest,
  type SurfaceTarget,
} from "./contracts.js";
import { mapHtmlArtifact, type RawHtmlArtifactRow } from "./row-mappers.js";
import { VISIBLE_THREAD_JOIN, VISIBLE_THREAD_WHERE } from "./thread-sql.js";

export function listHtmlArtifactsForThread(db: DbReader, threadId: string): HtmlArtifactSummary[] {
  const rows = db
    .prepareRead("SELECT * FROM html_artifacts WHERE thread_id = ? ORDER BY ordinal")
    .all(threadId) as RawHtmlArtifactRow[];
  return rows.map(mapHtmlArtifact);
}

export function readHtmlArtifact(
  db: DbReader,
  projectId: string,
  threadId: string,
  artifactId: string,
): HtmlArtifactSummary | undefined {
  const row = db
    .prepareRead(
      `SELECT a.* FROM html_artifacts a JOIN threads th ON th.id=a.thread_id
       ${VISIBLE_THREAD_JOIN}
       WHERE a.id=? AND a.project_id=? AND a.thread_id=? AND th.project_id IS ? AND ${VISIBLE_THREAD_WHERE}`,
    )
    .get(artifactId, projectId, threadId, projectId === CHAT_SCOPE ? null : projectId) as
    | RawHtmlArtifactRow
    | undefined;
  return row && mapHtmlArtifact(row);
}

export function readSurfaceSchema(
  db: DbConnection,
  artifactId: string,
): ElicitationFormSchema | undefined {
  const row = db
    .prepareWrite("SELECT schema_json FROM html_artifacts WHERE id=?")
    .get(artifactId) as { schema_json: string | null } | undefined;
  return row?.schema_json ? JSON.parse(row.schema_json) : undefined;
}

export function latestSurface(db: DbConnection, { threadId, projectId, surfaceId }: SurfaceTarget) {
  const row = db
    .prepareWrite(
      "SELECT * FROM html_artifacts WHERE thread_id=? AND project_id=? AND surface_id=? ORDER BY revision DESC LIMIT 1",
    )
    .get(threadId, projectId, surfaceId) as RawHtmlArtifactRow | undefined;
  if (!row?.revision || !row.schema_json) return undefined;
  return {
    item: mapHtmlArtifact(row),
    latestRevision: row.revision,
    submittedRevision: row.submitted_revision,
    schema: JSON.parse(row.schema_json) as ElicitationFormSchema,
    untrusted: !!row.untrusted,
    title: row.title,
  };
}

function readSurfaceDraft(
  db: DbConnection,
  { threadId, surfaceId }: SurfaceTarget,
): SurfaceDraft | undefined {
  const row = db
    .prepareWrite("SELECT * FROM surface_drafts WHERE thread_id=? AND surface_id=?")
    .get(threadId, surfaceId) as
    | { base_revision: number; draft_version: number; values_json: string }
    | undefined;
  return (
    row && {
      baseRevision: row.base_revision,
      draftVersion: row.draft_version,
      values: JSON.parse(row.values_json),
    }
  );
}

export function installSurfaceSchema(
  db: DbConnection,
  target: SurfaceTarget,
  artifactId: string,
  schema: ElicitationFormSchema,
) {
  const { threadId, surfaceId } = target;
  const row = db
    .prepareWrite(
      "UPDATE html_artifacts SET schema_json=? WHERE id=? AND thread_id=? AND surface_id=? RETURNING revision",
    )
    .get(JSON.stringify(schema), artifactId, threadId, surfaceId) as { revision: number };
  const draft = readSurfaceDraft(db, target);
  if (!draft) return;
  const old = db
    .prepareWrite(
      "SELECT schema_json FROM html_artifacts WHERE thread_id=? AND surface_id=? AND revision=?",
    )
    .get(threadId, surfaceId, draft.baseRevision) as { schema_json: string } | undefined;
  if (!old?.schema_json || draft.baseRevision + 1 !== row.revision)
    throw new Error("下書きの版が一致しません");
  const values = carryCompatibleSurfaceValues(JSON.parse(old.schema_json), schema, draft.values);
  db.prepareWrite(
    "UPDATE surface_drafts SET base_revision=?,draft_version=draft_version+1,values_json=?,updated_at=? WHERE thread_id=? AND surface_id=?",
  ).run(row.revision, JSON.stringify(values), Date.now(), threadId, surfaceId);
}

export function surfaceDraft(
  db: DbConnection,
  queries: { latestSurface(target: SurfaceTarget): ReturnType<typeof latestSurface> },
  request: SurfaceDraftRequest,
): SurfaceDraftReply {
  return db.writer.transaction((): SurfaceDraftReply => {
    const { threadId, surfaceId, projectId, requestId } = request;
    const reply = { t: "surfaceDraft", requestId } as const;
    const latest = queries.latestSurface(request);
    if (!latest) return { ...reply, ok: false, code: "NOT_FOUND" };
    const { latestRevision: baseRevision, schema } = latest;
    const current = () =>
      readSurfaceDraft(db, request) ?? {
        baseRevision,
        draftVersion: 0,
        values: carryCompatibleSurfaceValues(schema, schema, {}),
      };
    if (request.t === "requestSurfaceDraft") {
      const draft = current();
      // 旧版が保存した復元不能な値は空の下書きで上書きしない。
      if (!isSurfaceValues(draft.values, schema))
        return { ...reply, ok: false, code: "INVALID_STATE" };
      return { ...reply, ok: true, draft };
    }
    const { expectedDraftVersion, values } = request;
    if (latest.untrusted) return { ...reply, ok: false, code: "FORBIDDEN" };
    if (request.baseRevision !== baseRevision)
      return { ...reply, ok: false, code: "CONFLICT", draft: current() };
    if (!isSurfaceValues(values, schema)) return { ...reply, ok: false, code: "INVALID_STATE" };
    const json = JSON.stringify(values);
    const saved =
      expectedDraftVersion === 0
        ? db
            .prepareWrite(
              "INSERT INTO surface_drafts (thread_id,surface_id,project_id,base_revision,draft_version,values_json,updated_at) VALUES (?,?,?,?,1,?,?) ON CONFLICT(thread_id,surface_id) DO NOTHING",
            )
            .run(threadId, surfaceId, projectId, baseRevision, json, Date.now())
        : db
            .prepareWrite(
              "UPDATE surface_drafts SET draft_version=draft_version+1,values_json=?,updated_at=? WHERE thread_id=? AND surface_id=? AND draft_version=? AND base_revision=?",
            )
            .run(json, Date.now(), threadId, surfaceId, expectedDraftVersion, baseRevision);
    return saved.changes
      ? { ...reply, ok: true, draft: current() }
      : { ...reply, ok: false, code: "CONFLICT", draft: current() };
  })();
}

export function htmlArtifactUsage(db: DbConnection, threadId: string, turnId: string) {
  return db
    .prepareWrite(
      "SELECT COUNT(*) FILTER (WHERE turn_id=?) AS count, COALESCE(SUM(byte_length),0) AS bytes FROM html_artifacts WHERE thread_id=?",
    )
    .get(turnId, threadId) as { count: number; bytes: number };
}

export function referencesHtmlArtifact(db: DbReader, sha256: string): boolean {
  return !!db.prepareRead("SELECT 1 FROM html_artifacts WHERE sha256=? LIMIT 1").get(sha256);
}
