import type { DbReader } from "./connection.js";
import {
  CHAT_SCOPE,
  type HtmlArtifactSummary,
  inferModelFamily,
  isHidden,
  isTrashExpired,
  type LibraryItem,
  type Project,
  type ProjectThreadSummary,
  type WorkerRoutingMetadata,
} from "./contracts.js";
import {
  type LibraryRow,
  libraryFields,
  mapHtmlArtifact,
  mapProject,
  parseJsonRecord,
  parseStringArray,
  type RawArenaRow,
  type RawHtmlArtifactRow,
  type RawProjectRow,
  type RawThreadRow,
  type RawThreadSummaryRow,
} from "./row-mappers.js";
import {
  EXCLUDE_GROUP_ROOT,
  LATEST_TURN_ORDER,
  selectPreferredWorktreeBranches,
  VISIBLE_THREAD_JOIN,
  VISIBLE_THREAD_WHERE,
} from "./thread-sql.js";

function latestReplySql(th: string): string {
  return `CASE WHEN ${th}.status <> 'archived' AND substr(${th}.id, 1, 7) <> 'triage:' THEN (
    SELECT json_object('latestReplyAt', COALESCE(tu.ended_at, tu.started_at), 'latestReplyTurnId', tu.id)
    FROM turns tu
    WHERE tu.thread_id = ${th}.id AND tu.status = 'completed'
      AND (${th}.role = 'chat'
        OR (${th}.role = 'coordinator' AND COALESCE(json_extract(tu.attention_json, '$.disposition'), '') <> 'silent')
        OR (${th}.role = 'worker' AND tu.trigger_kind = 'user'
          AND COALESCE(${th}.read_only, 0) = 0 AND ${th}.origin <> 'arena' AND ${th}.arena_group_id IS NULL
          AND (tu.ordinal > 1 OR (COALESCE(${th}.scheduled_by, '') <> 'coordinator'
            AND ${th}.routing_json IS NULL AND ${th}.plan_id IS NULL
            AND NOT (${th}.origin = 'spawned' AND ${th}.parent_thread_id IS NOT NULL)))))
      AND EXISTS (
        SELECT 1 FROM messages m WHERE m.turn_id = tu.id
          AND m.role = 'assistant' AND m.status = 'complete'
          AND trim(m.text, char(9,10,11,12,13,32,12288)) <> ''
      )
    ORDER BY COALESCE(tu.ended_at, tu.started_at) DESC, tu.rowid DESC LIMIT 1
  ) END AS latest_reply`;
}

function buildInterruptedByRestartSql(threadAlias: string): string {
  const col = threadAlias ? `${threadAlias}.` : "";
  return `CASE WHEN ${col}status = 'idle' AND EXISTS (
    SELECT 1 FROM turns lt
    WHERE lt.thread_id = ${col}id
      AND lt.id = (
        SELECT t2.id FROM turns t2
        WHERE t2.thread_id = ${col}id
        ORDER BY t2.started_at DESC, t2.rowid DESC
        LIMIT 1
      )
      AND lt.status = 'interrupted'
      AND lt.error_detail IN ('graceful_shutdown', 'daemon_restarted')
  ) THEN 1 ELSE 0 END AS interrupted_by_restart`;
}

function countConflictIds(raw: string): number {
  if (raw === "[]" || raw.length <= 2) {
    return 0;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return 0;
    }
    let count = 0;
    for (const v of parsed) {
      if (typeof v === "string") {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

export function readSidebarImpl(db: DbReader, now = Date.now()) {
  const { projects, libraryItems, threadSummaries } = readSidebarInternal(db, now);
  return { projects, libraryItems, threadSummaries };
}

export function readSidebarInternal(db: DbReader, now = Date.now()) {
  const projects: Record<string, Project> = {};
  const libraryItems: LibraryItem[] = [];
  const hiddenProjects = new Set<string>();
  for (const row of db
    .prepareRead("SELECT * FROM projects ORDER BY created_at ASC")
    .all() as RawProjectRow[]) {
    const project = mapProject(row);
    if (project.library && isHidden(project)) {
      hiddenProjects.add(project.id);
      if (!isTrashExpired(project.library, now))
        libraryItems.push({
          target: { kind: "project" },
          projectId: project.id,
          name: project.name,
          library: project.library,
        });
    } else {
      projects[project.id] = project;
    }
  }
  for (const row of db
    .prepareRead(
      "SELECT id, project_id, role, title, library_status, library_changed_at, library_version FROM threads WHERE (role = 'chat' AND library_status <> 'active') OR (role = 'worker' AND library_status = 'trashed') ORDER BY library_changed_at DESC",
    )
    .all() as Pick<RawThreadRow, "id" | "project_id" | "title" | "role" | keyof LibraryRow>[]) {
    const { library } = libraryFields(row);
    const projectId = row.project_id ?? CHAT_SCOPE;
    if (
      row.id.startsWith("triage:") ||
      !library ||
      hiddenProjects.has(projectId) ||
      isTrashExpired(library, now)
    )
      continue;
    libraryItems.push({
      target: { kind: row.role === "worker" ? "worker" : "chat", threadId: row.id },
      projectId,
      name: row.title,
      library,
    });
  }
  for (const row of db
    .prepareRead(
      "SELECT id, project_id, title, library_status, library_changed_at, library_version FROM arenas WHERE library_status = 'trashed' ORDER BY library_changed_at DESC",
    )
    .all() as Pick<RawArenaRow, "id" | "project_id" | "title" | keyof LibraryRow>[]) {
    const { library } = libraryFields(row);
    if (!library || hiddenProjects.has(row.project_id) || isTrashExpired(library, now)) continue;
    libraryItems.push({
      target: { kind: "arena", arenaGroupId: row.id },
      projectId: row.project_id,
      name: row.title,
      library,
    });
  }
  if (libraryItems.length > 1) {
    libraryItems.sort((a, b) => b.library.changedAt - a.library.changedAt);
  }
  return {
    projects,
    libraryItems,
    threadSummaries: readAllThreadSummariesImpl(db, hiddenProjects.size === 0),
    hiddenProjects,
  };
}

function mapRawThreadSummaries(
  db: DbReader,
  rows: readonly RawThreadSummaryRow[],
  pendingCounts: ReadonlyMap<string, number>,
  pendingElicitationCounts: ReadonlyMap<string, number>,
  worktreeBranches: ReadonlyMap<string, string | null>,
): ProjectThreadSummary[] {
  const pendingPrivileged = new Set(
    (
      db
        .prepareRead("SELECT thread_id FROM privileged_commands WHERE status='awaiting_approval'")
        .all() as { thread_id: string }[]
    ).map((row) => row.thread_id),
  );
  const surfaces = new Map<string, HtmlArtifactSummary[]>();
  const pendingRows = db
    .prepareRead(`
      SELECT id, project_id, thread_id, turn_id, title, byte_length, sha256, untrusted,
             ordinal, created_at, kind, surface_id, revision, submitted_revision
      FROM (
        SELECT id, project_id, thread_id, turn_id, title, byte_length, sha256, untrusted,
               ordinal, created_at, kind, surface_id, revision, submitted_revision,
               row_number() OVER (PARTITION BY thread_id, surface_id ORDER BY revision DESC) AS rank
        FROM html_artifacts WHERE kind='interactive' AND surface_id IS NOT NULL
          AND thread_id IN (SELECT value FROM json_each(?))
      ) WHERE rank=1 AND coalesce(submitted_revision,0)<revision
    `)
    .all(
      JSON.stringify(
        rows
          .filter((row) => row.status !== "archived" && !isHidden(libraryFields(row)))
          .map((row) => row.id),
      ),
    ) as RawHtmlArtifactRow[];
  for (const row of pendingRows) {
    const list = surfaces.get(row.thread_id) ?? [];
    list.push(mapHtmlArtifact(row));
    surfaces.set(row.thread_id, list);
  }
  const out: ProjectThreadSummary[] = [];
  for (const row of rows) {
    const branch = worktreeBranches.get(row.id) ?? null;
    const routing = row.routing_json
      ? (parseJsonRecord(row.routing_json) as Partial<WorkerRoutingMetadata> | null)
      : null;
    const executionModel = row.execution_model ?? routing?.model ?? row.preferred_model;
    const additional = row.additional_write_repo_ids_json
      ? parseStringArray(row.additional_write_repo_ids_json)
      : [];
    out.push({
      ...libraryFields(row),
      id: row.id,
      projectId: row.project_id ?? CHAT_SCOPE,
      role: row.role,
      origin: row.origin,
      title: row.title,
      preferredEngine: row.preferred_engine,
      status: row.status,
      ...(row.read_only !== undefined && row.read_only !== 0 ? { readOnly: true } : {}),
      remindAt: row.remind_at,
      worktreeBranch: branch,
      ...(row.role === "worker" ? { repoId: row.repo_id } : {}),
      ...(additional.length ? { additionalWriteRepoIds: additional } : {}),
      arenaGroupId: row.arena_group_id,
      reviewOfThreadId: routing?.reviewOfThreadId ?? null,
      modelFamily: routing?.family ?? inferModelFamily(row.preferred_engine, executionModel),
      executionModel,
      pendingPrivilegedCount: pendingPrivileged.has(row.id) ? 1 : 0,
      pendingPermissionCount: pendingCounts.get(row.id) ?? 0,
      pendingInteractiveCount: surfaces.get(row.id)?.length ?? 0,
      ...(surfaces.has(row.id) ? { pendingInteractive: surfaces.get(row.id) ?? [] } : {}),
      pendingElicitationCount: pendingElicitationCounts.get(row.id) ?? 0,
      conflictCount: countConflictIds(row.conflict_thread_ids_json),
      ...(row.latest_reply ? JSON.parse(row.latest_reply) : {}),
      ...(row.interrupted_by_restart === 1 ? { interruptedByRestart: true } : {}),
      updatedAt: row.updated_at,
    });
  }
  return out;
}

export function readAllThreadSummariesImpl(
  db: DbReader,
  noHiddenProjects = false,
): Record<string, ProjectThreadSummary> {
  const threadRows = (
    noHiddenProjects
      ? db
          .prepareRead(
            `SELECT id, project_id, role, origin, title, preferred_engine, status, repo_id, additional_write_repo_ids_json, arena_group_id, preferred_model, routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                    read_only, remind_at, conflict_thread_ids_json, updated_at,
                    library_status, library_changed_at, library_version,
                    ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
             FROM threads th
             WHERE library_status = 'active' AND ${EXCLUDE_GROUP_ROOT}
             ORDER BY created_at ASC`,
          )
          .all()
      : db
          .prepareRead(
            `SELECT th.id, th.project_id, th.role, th.origin, th.title, th.preferred_engine, th.status, th.repo_id, th.additional_write_repo_ids_json, th.arena_group_id, th.preferred_model, th.routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                    th.read_only, th.remind_at, th.conflict_thread_ids_json, th.updated_at,
                    th.library_status, th.library_changed_at, th.library_version,
                    ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
             FROM threads th
             ${VISIBLE_THREAD_JOIN}
             WHERE ${VISIBLE_THREAD_WHERE}
             ORDER BY th.created_at ASC`,
          )
          .all()
  ) as RawThreadSummaryRow[];
  if (threadRows.length === 0) {
    return {};
  }
  const permRows = db
    .prepareRead(
      `SELECT thread_id, COUNT(*) AS cnt FROM permissions WHERE status = 'pending' GROUP BY thread_id`,
    )
    .all() as Array<{ thread_id: string; cnt: number }>;
  const elicitRows = db
    .prepareRead(
      `SELECT thread_id, COUNT(*) AS cnt FROM elicitations WHERE status = 'pending' GROUP BY thread_id`,
    )
    .all() as Array<{ thread_id: string; cnt: number }>;
  const wtRows = db
    .prepareRead(
      `SELECT tw.thread_id, tw.repo_id, tw.branch_name, COALESCE(pr.is_primary, 0) AS is_primary
       FROM thread_worktrees tw
       LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
       ORDER BY tw.thread_id ASC, tw.repo_id ASC`,
    )
    .all() as Array<{
    thread_id: string;
    repo_id: string;
    branch_name: string | null;
    is_primary: number;
  }>;
  const pendingCounts = new Map<string, number>();
  for (const row of permRows) {
    pendingCounts.set(row.thread_id, row.cnt);
  }
  const pendingElicitationCounts = new Map<string, number>();
  for (const row of elicitRows) {
    pendingElicitationCounts.set(row.thread_id, row.cnt);
  }
  const worktreeBranches = selectPreferredWorktreeBranches(wtRows);
  const out: Record<string, ProjectThreadSummary> = {};
  for (const summary of mapRawThreadSummaries(
    db,
    threadRows,
    pendingCounts,
    pendingElicitationCounts,
    worktreeBranches,
  )) {
    out[summary.id] = summary;
  }
  return out;
}

export function readThreadSummariesByIdsImpl(
  db: DbReader,
  uniqueIds: readonly string[],
): ProjectThreadSummary[] {
  let threadRows: RawThreadSummaryRow[];
  let permRows: Array<{ thread_id: string; cnt: number }>;
  let elicitRows: Array<{ thread_id: string; cnt: number }>;
  let wtRows: Array<{
    thread_id: string;
    repo_id: string;
    branch_name: string | null;
    is_primary: number;
  }>;

  if (uniqueIds.length === 1) {
    const id = uniqueIds[0] as string;
    const singleThread = db
      .prepareRead(
        `SELECT th.id, th.project_id, th.role, th.origin, th.title, th.preferred_engine, th.status, th.repo_id, th.additional_write_repo_ids_json, th.arena_group_id, th.preferred_model, th.routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                th.read_only, th.remind_at, th.conflict_thread_ids_json, th.updated_at,
                th.library_status, th.library_changed_at, th.library_version,
                ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
         FROM threads th
         ${VISIBLE_THREAD_JOIN}
         WHERE th.id = ? AND ${VISIBLE_THREAD_WHERE}`,
      )
      .get(id) as RawThreadSummaryRow | undefined;
    if (!singleThread) {
      return [];
    }
    threadRows = [singleThread];
    const permRow = db
      .prepareRead(
        `SELECT COUNT(*) AS cnt FROM permissions WHERE thread_id = ? AND status = 'pending'`,
      )
      .get(id) as { cnt: number } | undefined;
    permRows = permRow && permRow.cnt > 0 ? [{ thread_id: id, cnt: permRow.cnt }] : [];
    const elicitRow = db
      .prepareRead(
        `SELECT COUNT(*) AS cnt FROM elicitations WHERE thread_id = ? AND status = 'pending'`,
      )
      .get(id) as { cnt: number } | undefined;
    elicitRows = elicitRow && elicitRow.cnt > 0 ? [{ thread_id: id, cnt: elicitRow.cnt }] : [];
    wtRows = db
      .prepareRead(
        `SELECT tw.thread_id, tw.repo_id, tw.branch_name, COALESCE(pr.is_primary, 0) AS is_primary
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         WHERE tw.thread_id = ?
         ORDER BY tw.repo_id ASC`,
      )
      .all(id) as Array<{
      thread_id: string;
      repo_id: string;
      branch_name: string | null;
      is_primary: number;
    }>;
  } else {
    const idsJson = JSON.stringify(uniqueIds);
    threadRows = db
      .prepareRead(
        `SELECT th.id, th.project_id, th.role, th.origin, th.title, th.preferred_engine, th.status, th.repo_id, th.additional_write_repo_ids_json, th.arena_group_id, th.preferred_model, th.routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                th.read_only, th.remind_at, th.conflict_thread_ids_json, th.updated_at,
                th.library_status, th.library_changed_at, th.library_version,
                ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
         FROM threads th
         ${VISIBLE_THREAD_JOIN}
         WHERE th.id IN (SELECT value FROM json_each(?)) AND ${VISIBLE_THREAD_WHERE}
         ORDER BY th.created_at ASC`,
      )
      .all(idsJson) as RawThreadSummaryRow[];
    if (threadRows.length === 0) {
      return [];
    }
    permRows = db
      .prepareRead(
        `SELECT thread_id, COUNT(*) AS cnt
         FROM permissions
         WHERE thread_id IN (SELECT value FROM json_each(?)) AND status = 'pending'
         GROUP BY thread_id`,
      )
      .all(idsJson) as Array<{ thread_id: string; cnt: number }>;
    elicitRows = db
      .prepareRead(
        `SELECT thread_id, COUNT(*) AS cnt
         FROM elicitations
         WHERE thread_id IN (SELECT value FROM json_each(?)) AND status = 'pending'
         GROUP BY thread_id`,
      )
      .all(idsJson) as Array<{ thread_id: string; cnt: number }>;
    wtRows = db
      .prepareRead(
        `SELECT tw.thread_id, tw.repo_id, tw.branch_name, COALESCE(pr.is_primary, 0) AS is_primary
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         WHERE tw.thread_id IN (SELECT value FROM json_each(?))
         ORDER BY tw.thread_id ASC, tw.repo_id ASC`,
      )
      .all(idsJson) as Array<{
      thread_id: string;
      repo_id: string;
      branch_name: string | null;
      is_primary: number;
    }>;
  }

  const pendingCounts = new Map<string, number>();
  for (const row of permRows) {
    pendingCounts.set(row.thread_id, row.cnt);
  }
  const pendingElicitationCounts = new Map<string, number>();
  for (const row of elicitRows) {
    pendingElicitationCounts.set(row.thread_id, row.cnt);
  }
  const worktreeBranches = selectPreferredWorktreeBranches(wtRows);
  return mapRawThreadSummaries(
    db,
    threadRows,
    pendingCounts,
    pendingElicitationCounts,
    worktreeBranches,
  );
}
