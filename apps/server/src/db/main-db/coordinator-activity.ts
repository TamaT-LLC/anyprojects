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

  type MigrationEntry = { readonly seq: number; readonly threadId: string };
  type LoopEventEntry = {
    readonly seq: number;
    readonly paused: boolean;
    readonly consecutiveTurns: number | null;
  };

  // Fetch sparse control events (MainChatMigrated, AutonomousLoopPaused/Resumed) first via
  // idx_event_log_type_project_seq so we can scan TurnRequested in reverse (ORDER BY seq DESC)
  // per project and stop as soon as the latest reset boundary is reached.
  const migrationsByProject = new Map<string, MigrationEntry[]>();
  const migrationRows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT seq, project_id, payload_json FROM event_log
             WHERE event_type = 'MainChatMigrated' AND project_id = ?
             ORDER BY seq DESC`,
          )
          .all(projectId)
      : db
          .prepareRead(
            `SELECT seq, project_id, payload_json FROM event_log
             WHERE event_type = 'MainChatMigrated'
             ORDER BY seq DESC`,
          )
          .all()
  ) as Array<{ seq: number; project_id: string; payload_json: string }>;
  for (const row of migrationRows) {
    const threadId = parseJsonRecord(row.payload_json)?.["threadId"];
    if (typeof threadId !== "string") continue;
    let list = migrationsByProject.get(row.project_id);
    if (!list) {
      list = [];
      migrationsByProject.set(row.project_id, list);
    }
    list.push({ seq: row.seq, threadId });
  }
  if (projectId === undefined && migrationsByProject.size > 0) {
    for (const list of migrationsByProject.values()) {
      if (list.length > 1) list.sort((a, b) => b.seq - a.seq);
    }
  }

  const loopEventsByProject = new Map<string, LoopEventEntry[]>();
  const loopRows = (
    projectId !== undefined
      ? db
          .prepareRead(
            `SELECT seq, project_id, event_type, payload_json FROM (
               SELECT seq, project_id, event_type, payload_json FROM event_log
               WHERE event_type = 'AutonomousLoopPaused' AND project_id = ?
               UNION ALL
               SELECT seq, project_id, event_type, payload_json FROM event_log
               WHERE event_type = 'AutonomousLoopResumed' AND project_id = ?
             )
             ORDER BY seq DESC`,
          )
          .all(projectId, projectId)
      : db
          .prepareRead(
            `SELECT seq, project_id, event_type, payload_json FROM (
               SELECT seq, project_id, event_type, payload_json FROM event_log
               WHERE event_type = 'AutonomousLoopPaused'
               UNION ALL
               SELECT seq, project_id, event_type, payload_json FROM event_log
               WHERE event_type = 'AutonomousLoopResumed'
             )
             ORDER BY seq DESC`,
          )
          .all()
  ) as Array<{ seq: number; project_id: string; event_type: string; payload_json: string }>;
  for (const row of loopRows) {
    const parsed = parseJsonRecord(row.payload_json);
    if (!parsed) continue;
    const entry: LoopEventEntry = {
      seq: row.seq,
      paused: row.event_type === "AutonomousLoopPaused",
      consecutiveTurns:
        typeof parsed["consecutiveTurns"] === "number" ? parsed["consecutiveTurns"] : null,
    };
    let list = loopEventsByProject.get(row.project_id);
    if (!list) {
      list = [];
      loopEventsByProject.set(row.project_id, list);
    }
    list.push(entry);
  }

  const targetProjects = new Set<string>();
  if (projectId !== undefined) {
    targetProjects.add(projectId);
  } else {
    if (coordProjects) {
      for (const pid of coordProjects) targetProjects.add(pid);
    } else if (coordThreads.size > 0) {
      const rows = db
        .prepareRead(`SELECT DISTINCT project_id FROM threads WHERE role = 'coordinator'`)
        .all() as Array<{ project_id: string }>;
      for (const row of rows) targetProjects.add(row.project_id);
    }
    for (const pid of migrationsByProject.keys()) targetProjects.add(pid);
    for (const pid of loopEventsByProject.keys()) targetProjects.add(pid);
  }

  let singleCoordFastId: string | null = null;
  if (projectId !== undefined && coordThreads.size === 1) {
    for (const cid of coordThreads) {
      if (canFastSubstringMatchJson(cid)) {
        singleCoordFastId = cid;
      }
    }
  }

  const hasAnyCoordOrMigration = coordThreads.size > 0 || migrationsByProject.size > 0;
  const turnStmt = hasAnyCoordOrMigration
    ? db.prepareRead(
        `SELECT seq, payload_json FROM event_log
         WHERE event_type = 'TurnRequested' AND project_id = ?
         ORDER BY seq DESC`,
      )
    : null;

  for (const pid of targetProjects) {
    const migrations = migrationsByProject.get(pid);
    const loopEvents = loopEventsByProject.get(pid);
    const canScanTurns =
      turnStmt !== null &&
      (coordThreads.size > 0 || (migrations !== undefined && migrations.length > 0)) &&
      (projectId !== undefined ||
        coordProjects === undefined ||
        coordProjects.has(pid) ||
        (migrations !== undefined && migrations.length > 0));

    let pausedDecided = false;
    let paused = false;
    let turnsDecided = false;
    let sawTurnsEvent = false;
    let accruedTurns = 0;
    let loopIdx = 0;

    const applyLoopEvent = (ev: LoopEventEntry): void => {
      if (!pausedDecided) {
        paused = ev.paused;
        pausedDecided = true;
      }
      if (!turnsDecided && ev.consecutiveTurns !== null) {
        turnsByProject[pid] = ev.consecutiveTurns + accruedTurns;
        turnsDecided = true;
        sawTurnsEvent = true;
      }
    };

    if (canScanTurns) {
      // 旧メインは移行イベント (seq = M) より前では管理役だった。降順走査で seq < M に入った時点で
      // activeCoordThreads に戻すことで、正順リプレイと完全に同一の帰属判定を保つ。
      let activeCoordThreads: ReadonlySet<string> = coordThreads;
      let migIdx = 0;
      const baseFastId = singleCoordFastId ?? singleCoordByProject?.get(pid) ?? null;
      const triageThreadId = `triage:${pid}`;
      const iter = turnStmt.iterate(pid) as IterableIterator<{
        seq: number;
        payload_json: string;
      }>;

      for (const row of iter) {
        if (loopEvents) {
          while (loopIdx < loopEvents.length) {
            const ev = loopEvents[loopIdx] as LoopEventEntry;
            if (ev.seq <= row.seq) break;
            loopIdx += 1;
            applyLoopEvent(ev);
          }
          if (pausedDecided && turnsDecided) {
            break;
          }
        }

        if (migrations) {
          while (migIdx < migrations.length) {
            const mig = migrations[migIdx] as MigrationEntry;
            if (mig.seq <= row.seq) break;
            migIdx += 1;
            if (activeCoordThreads === coordThreads) {
              activeCoordThreads = new Set(coordThreads);
            }
            (activeCoordThreads as Set<string>).add(mig.threadId);
          }
        }

        const fastId = migIdx === 0 ? baseFastId : null;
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
          (activeCoordThreads.has(turn.threadId) || turn.threadId === triageThreadId)
        ) {
          // 配送時は受理後の消費回数と停止状態を維持する。
          if (turn.triggerKind === "user" && parsed["intakeDelivery"] !== true) {
            if (!pausedDecided) {
              paused = false;
              pausedDecided = true;
            }
            if (!turnsDecided) {
              turnsByProject[pid] = accruedTurns;
              turnsDecided = true;
              sawTurnsEvent = true;
            }
            break;
          }
          if (turn.triggerKind === "inbox" || turn.triggerKind === "subscription") {
            if (!pausedDecided) {
              paused = false;
              pausedDecided = true;
            }
            if (!turnsDecided) {
              accruedTurns += 1;
              sawTurnsEvent = true;
            }
          }
        }
      }
    }

    if (loopEvents) {
      while (loopIdx < loopEvents.length && (!pausedDecided || !turnsDecided)) {
        applyLoopEvent(loopEvents[loopIdx] as LoopEventEntry);
        loopIdx += 1;
      }
    }

    if (pausedDecided) {
      pausedByProject[pid] = paused;
    }
    if (!turnsDecided && sawTurnsEvent) {
      turnsByProject[pid] = accruedTurns;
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
