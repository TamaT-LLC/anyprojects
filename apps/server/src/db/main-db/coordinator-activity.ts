import type { DbReader } from "./connection.js";
import type { CoordinatorViolation, PullRequestInfo, ThreadConflictInfo } from "./contracts.js";
import { canFastSubstringMatchJson } from "./event-log.js";
import { parseJsonRecord } from "./row-mappers.js";

export function readAutonomousStateMap(
  db: DbReader,
  projectId?: string,
): {
  readonly turnsByProject: Record<string, number>;
  readonly pausedByProject: Record<string, boolean>;
} {
  const coordThreads = new Set<string>();
  const coordProjects = new Set<string>();
  const singleCoordByProject = new Map<string, string | null>();
  if (projectId !== undefined) {
    const threadRows = db
      .prepareRead(`SELECT id FROM threads WHERE project_id = ? AND role = 'coordinator'`)
      .all(projectId) as Array<{ id: string }>;
    for (const row of threadRows) {
      coordThreads.add(row.id);
    }
    const onlyCoord = threadRows.length === 1 ? threadRows[0] : undefined;
    if (onlyCoord && canFastSubstringMatchJson(onlyCoord.id)) {
      singleCoordByProject.set(projectId, onlyCoord.id);
    }
    return readAutonomousStateMapWithCoords(
      db,
      projectId,
      coordThreads,
      undefined,
      singleCoordByProject,
    );
  }
  const threadRows = db
    .prepareRead(`SELECT id, project_id FROM threads WHERE role = 'coordinator'`)
    .all() as Array<{ id: string; project_id: string }>;
  for (const row of threadRows) {
    coordThreads.add(row.id);
    coordProjects.add(row.project_id);
    if (singleCoordByProject.has(row.project_id)) {
      singleCoordByProject.set(row.project_id, null);
    } else {
      singleCoordByProject.set(row.project_id, canFastSubstringMatchJson(row.id) ? row.id : null);
    }
  }
  return readAutonomousStateMapWithCoords(
    db,
    undefined,
    coordThreads,
    coordProjects,
    singleCoordByProject,
  );
}

export function readAutonomousStateMapWithCoords(
  db: DbReader,
  projectId: string | undefined,
  coordThreads: ReadonlySet<string>,
  coordProjects?: ReadonlySet<string>,
  singleCoordByProject?: ReadonlyMap<string, string | null>,
): {
  readonly turnsByProject: Record<string, number>;
  readonly pausedByProject: Record<string, boolean>;
} {
  const turnsByProject: Record<string, number> = {};
  const pausedByProject: Record<string, boolean> = {};

  let eventRows: Array<{ project_id: string; event_type: string; payload_json: string }>;
  if (projectId !== undefined) {
    eventRows = (
      coordThreads.size > 0
        ? db
            .prepareRead(
              `SELECT project_id, event_type, payload_json FROM (
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'TurnRequested' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopPaused' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopResumed' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'MainChatMigrated' AND project_id = ?
               )
               ORDER BY seq ASC`,
            )
            .all(projectId, projectId, projectId, projectId)
        : db
            .prepareRead(
              `SELECT project_id, event_type, payload_json FROM (
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopPaused' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopResumed' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'MainChatMigrated' AND project_id = ?
               )
               ORDER BY seq ASC`,
            )
            .all(projectId, projectId, projectId)
    ) as Array<{ project_id: string; event_type: string; payload_json: string }>;
  } else if (coordThreads.size > 0) {
    eventRows = db
      .prepareRead(
        `SELECT project_id, event_type, payload_json FROM (
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'TurnRequested'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopPaused'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopResumed'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'MainChatMigrated'
         )
         ORDER BY seq ASC`,
      )
      .all() as Array<{
      project_id: string;
      event_type: string;
      payload_json: string;
    }>;
  } else {
    eventRows = db
      .prepareRead(
        `SELECT project_id, event_type, payload_json FROM (
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopPaused'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopResumed'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'MainChatMigrated'
         )
         ORDER BY seq ASC`,
      )
      .all() as Array<{ project_id: string; event_type: string; payload_json: string }>;
  }

  let singleCoordFastId: string | null = null;
  if (projectId !== undefined && coordThreads.size === 1) {
    for (const cid of coordThreads) {
      if (canFastSubstringMatchJson(cid)) {
        singleCoordFastId = cid;
      }
    }
  }

  // 旧メインも移行イベントに到達するまで管理役だった。移行前の自律回数を保持し、
  // その後の Chat への発話で Coordinator の回数をリセットしない。
  let activeCoordThreads: ReadonlySet<string> = coordThreads;
  let activeCoordProjects: ReadonlySet<string> | undefined = coordProjects;
  let migratedProjects: Set<string> | null = null;
  let migratedThreadIdsByIndex: Map<number, string> | null = null;
  for (let i = 0; i < eventRows.length; i += 1) {
    const row = eventRows[i] as { project_id: string; event_type: string; payload_json: string };
    if (row.event_type !== "MainChatMigrated") continue;
    const threadId = parseJsonRecord(row.payload_json)?.["threadId"];
    if (typeof threadId === "string") {
      if (activeCoordThreads === coordThreads) {
        activeCoordThreads = new Set(coordThreads);
      }
      (activeCoordThreads as Set<string>).add(threadId);
      if (!migratedProjects) {
        migratedProjects = new Set();
      }
      migratedProjects.add(row.project_id);
      if (!migratedThreadIdsByIndex) {
        migratedThreadIdsByIndex = new Map();
      }
      migratedThreadIdsByIndex.set(i, threadId);
      if (activeCoordProjects && !activeCoordProjects.has(row.project_id)) {
        if (activeCoordProjects === coordProjects) {
          activeCoordProjects = new Set(coordProjects);
        }
        (activeCoordProjects as Set<string>).add(row.project_id);
      }
    }
  }
  for (let i = 0; i < eventRows.length; i += 1) {
    const row = eventRows[i] as { project_id: string; event_type: string; payload_json: string };
    if (row.event_type === "MainChatMigrated") {
      const threadId = migratedThreadIdsByIndex?.get(i);
      if (threadId !== undefined && activeCoordThreads !== coordThreads) {
        (activeCoordThreads as Set<string>).delete(threadId);
      }
    } else if (row.event_type === "TurnRequested") {
      if (activeCoordProjects && !activeCoordProjects.has(row.project_id)) {
        continue;
      }
      const fastId = migratedProjects?.has(row.project_id)
        ? null
        : (singleCoordFastId ?? singleCoordByProject?.get(row.project_id) ?? null);
      if (
        fastId !== null &&
        !row.payload_json.includes(fastId) &&
        !row.payload_json.includes("triage:")
      ) {
        continue;
      }
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      const turn = parsed["turn"] as { threadId?: string; triggerKind?: string } | undefined;
      if (
        turn?.threadId &&
        (activeCoordThreads.has(turn.threadId) || turn.threadId === `triage:${row.project_id}`)
      ) {
        // 移行前の停止後に新しい発話・自律実行が始まった場合、古い停止を復元しない。
        if (
          turn.triggerKind === "user" ||
          turn.triggerKind === "inbox" ||
          turn.triggerKind === "subscription"
        ) {
          pausedByProject[row.project_id] = false;
        }
        if (turn.triggerKind === "user") {
          turnsByProject[row.project_id] = 0;
        } else if (turn.triggerKind === "inbox" || turn.triggerKind === "subscription") {
          turnsByProject[row.project_id] = (turnsByProject[row.project_id] ?? 0) + 1;
        }
      }
    } else if (row.event_type === "AutonomousLoopPaused") {
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      pausedByProject[row.project_id] = true;
      if (typeof parsed["consecutiveTurns"] === "number") {
        turnsByProject[row.project_id] = parsed["consecutiveTurns"];
      }
    } else if (row.event_type === "AutonomousLoopResumed") {
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      pausedByProject[row.project_id] = false;
      if (typeof parsed["consecutiveTurns"] === "number") {
        turnsByProject[row.project_id] = parsed["consecutiveTurns"];
      }
    }
  }

  // 移行前の停止イベントは履歴に残る。移行後に大きい上限を設定しても再停止させない。
  for (const [id, paused] of Object.entries(pausedByProject)) {
    if (
      paused &&
      db
        .prepareRead(
          "SELECT 1 FROM projects WHERE id = ? AND (max_autonomous_turns = 0 OR max_autonomous_turns > ?)",
        )
        .get(id, turnsByProject[id] ?? 0)
    ) {
      pausedByProject[id] = false;
    }
  }
  return { turnsByProject, pausedByProject };
}

export function readViolationsMap(
  db: DbReader,
  projectId?: string,
): Record<string, CoordinatorViolation[]> {
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT project_id, payload_json FROM event_log
             WHERE project_id = ? AND event_type = 'CoordinatorViolationRecorded'
             ORDER BY seq ASC`,
          )
          .all(projectId)
      : db
          .prepareRead(
            `SELECT project_id, payload_json FROM event_log
             WHERE event_type = 'CoordinatorViolationRecorded'
             ORDER BY seq ASC`,
          )
          .all()
  ) as Array<{ project_id: string; payload_json: string }>;

  const map: Record<string, CoordinatorViolation[]> = {};
  for (const row of rows) {
    const parsed = parseJsonRecord(row.payload_json) as {
      violation?: CoordinatorViolation;
    } | null;
    if (parsed?.violation) {
      const list = map[row.project_id] ?? [];
      list.push(parsed.violation);
      map[row.project_id] = list;
    }
  }
  return map;
}

export function readConflictsMap(
  db: DbReader,
  projectId?: string,
): Record<string, ThreadConflictInfo[]> {
  // ConflictsUpdated replaces the entire conflict list for a thread, so scanning newest-first
  // lets us skip JSON.parse for every superseded historical event on already-seen threads.
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT aggregate_id, payload_json FROM event_log
             WHERE project_id = ? AND event_type = 'ConflictsUpdated'
             ORDER BY seq DESC`,
          )
          .all(projectId)
      : db
          .prepareRead(
            `SELECT aggregate_id, payload_json FROM event_log
             WHERE event_type = 'ConflictsUpdated'
             ORDER BY seq DESC`,
          )
          .all()
  ) as Array<{ aggregate_id: string; payload_json: string }>;

  const map: Record<string, ThreadConflictInfo[]> = {};
  const seenAggregates = new Set<string>();
  for (const row of rows) {
    if (row.aggregate_id && seenAggregates.has(row.aggregate_id)) {
      continue;
    }
    const parsed = parseJsonRecord(row.payload_json) as {
      threadId?: string;
      conflicts?: ThreadConflictInfo[];
    } | null;
    if (parsed && typeof parsed.threadId === "string" && Array.isArray(parsed.conflicts)) {
      if (row.aggregate_id) {
        seenAggregates.add(row.aggregate_id);
      }
      if (!(parsed.threadId in map)) {
        map[parsed.threadId] = parsed.conflicts;
      }
    }
  }
  return map;
}

export function readPullRequestsMap(
  db: DbReader,
  projectId?: string,
): Record<string, PullRequestInfo[]> {
  const rows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT payload_json FROM event_log
             WHERE project_id = ? AND event_type IN ('PullRequestCreated','PullRequestMerged')
             ORDER BY seq ASC`,
          )
          .all(projectId)
      : db
          .prepareRead(
            `SELECT payload_json FROM event_log
             WHERE event_type IN ('PullRequestCreated','PullRequestMerged')
             ORDER BY seq ASC`,
          )
          .all()
  ) as Array<{ payload_json: string }>;

  if (rows.length === 0) {
    return {};
  }
  const byThread = new Map<string, Map<string, PullRequestInfo>>();
  for (const row of rows) {
    const parsed = parseJsonRecord(row.payload_json) as { pr?: PullRequestInfo } | null;
    const pr = parsed?.pr;
    if (pr && typeof pr.threadId === "string" && typeof pr.prUrl === "string") {
      let prMap = byThread.get(pr.threadId);
      if (!prMap) {
        prMap = new Map<string, PullRequestInfo>();
        byThread.set(pr.threadId, prMap);
      }
      prMap.delete(pr.prUrl);
      prMap.set(pr.prUrl, pr);
    }
  }
  const map: Record<string, PullRequestInfo[]> = {};
  for (const [threadId, prMap] of byThread) {
    map[threadId] = Array.from(prMap.values());
  }
  return map;
}
