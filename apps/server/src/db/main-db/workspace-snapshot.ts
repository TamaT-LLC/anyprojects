import { isTurnActive } from "../../orchestrator/state-machine.js";
import { workRequestViews } from "../../orchestrator/work-request-view.js";
import { mapElicitationRow, type RawElicitationRow } from "../phase7-rows.js";
import type { DbReader } from "./connection.js";
import {
  type ArenaGroup,
  CHAT_SCOPE,
  type CoordinatorInboxItem,
  DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
  type Decision,
  type Elicitation,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type FailoverSuggestion,
  type IntegrationTrain,
  isHidden,
  type MediaArtifact,
  type Permission,
  type ProjectRepository,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type SafeModeState,
  type TaskItem,
  type Thread,
  type ThreadTimelinePagination,
  type ThreadWorktreeInfo,
  type TimelineItem,
  type Turn,
  type VerificationRun,
  type WorkRequestView,
  type WorkspaceProjectionSnapshot,
  type WorkspaceVerificationRun,
} from "./contracts.js";
import { readAutonomousStateMapWithCoords } from "./coordinator-activity.js";
import type { ProjectionQueries } from "./projection-queries.js";
import {
  mapInboxRow,
  mapPermission,
  mapRepo,
  mapThread,
  mapToolCall,
  mapTurn,
  type RawInboxRow,
  type RawPermissionRow,
  type RawRepoRow,
  type RawThreadRow,
  type RawToolCallRow,
  type RawTurnRow,
  type RawWorktreeRow,
} from "./row-mappers.js";
import { readSharedContextImpl } from "./shared-context.js";
import { readWorkRequestLedger } from "./tasks-and-inbox.js";
import {
  EXCLUDE_GROUP_ROOT,
  LATEST_TURN_ORDER,
  selectPreferredWorktrees,
  VISIBLE_THREAD_JOIN,
  VISIBLE_THREAD_WHERE,
} from "./thread-sql.js";
import { readSidebarInternal } from "./thread-summaries.js";
import { readOlderUserMessageHints, readThreadTimelineSlice, readTurnsByIds } from "./timeline.js";
import type { ReadWorkspaceSnapshotOptions } from "./types.js";

const MAX_SNAPSHOT_RESOLVED_PERMISSIONS = 50;
const MAX_SNAPSHOT_SETTLED_ELICITATIONS = 50;

export function readWorkspaceSnapshotImpl(
  db: DbReader,
  queries: ProjectionQueries,
  requestedProjectId: string,
  liveInflightText?: ReadonlyMap<string, string>,
  safeMode?: SafeModeState,
  options?: ReadWorkspaceSnapshotOptions,
): { readonly seq: number; readonly state: WorkspaceProjectionSnapshot } {
  const { projects, libraryItems, threadSummaries, hiddenProjects } = readSidebarInternal(db);
  let projectId = requestedProjectId;
  if (projectId && projectId !== CHAT_SCOPE && hiddenProjects.has(projectId)) {
    projectId = CHAT_SCOPE;
  }
  // Foreign-key constrained project tables cannot hold rows for CHAT_SCOPE or nonexistent projects.
  const isUnregisteredScope = projectId !== "" && !Object.hasOwn(projects, projectId);
  const seq = queries.readLatestSeq(projectId);

  const repositories: Record<string, ProjectRepository> = {};
  if (!isUnregisteredScope) {
    const repoRows = (
      projectId
        ? db
            .prepareRead(`SELECT * FROM project_repositories WHERE attached = 1 AND project_id = ?`)
            .all(projectId)
        : db
            .prepareRead(
              `SELECT r.*
               FROM project_repositories r
               INNER JOIN projects p ON p.id = r.project_id
               WHERE r.attached = 1 AND p.library_status = 'active'`,
            )
            .all()
    ) as RawRepoRow[];
    for (const row of repoRows) {
      const r = mapRepo(row);
      repositories[r.id] = r;
    }
  }

  const threadProjectParam = projectId === CHAT_SCOPE ? null : projectId;
  const threads: Record<string, Thread> = {};
  const threadRows = (
    projectId
      ? db
          .prepareRead(
            `SELECT * FROM threads th WHERE ${EXCLUDE_GROUP_ROOT} AND project_id IS ? AND library_status = 'active' ORDER BY created_at ASC`,
          )
          .all(threadProjectParam)
      : hiddenProjects.size === 0
        ? db
            .prepareRead(
              `SELECT * FROM threads th WHERE ${EXCLUDE_GROUP_ROOT} AND library_status = 'active' ORDER BY created_at ASC`,
            )
            .all()
        : db
            .prepareRead(
              `SELECT th.*
               FROM threads th
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE}
               ORDER BY th.created_at ASC`,
            )
            .all()
  ) as RawThreadRow[];
  const timeline: Record<string, string[]> = {};
  const timelinePagination: Record<string, ThreadTimelinePagination> = {};
  const coordThreadIds = new Set<string>();
  const excludeArchived = options?.excludeArchivedHistory === true;
  const includeThreadIds = options?.includeThreadIds;
  const rawTimelineLimit = options?.timelineLimitPerThread;
  const timelineLimit =
    rawTimelineLimit === null || rawTimelineLimit === Number.POSITIVE_INFINITY
      ? null
      : rawTimelineLimit !== undefined && Number.isFinite(rawTimelineLimit) && rawTimelineLimit >= 1
        ? Math.floor(rawTimelineLimit)
        : DEFAULT_SNAPSHOT_TIMELINE_LIMIT;
  const omittedHistoryThreadIds: string[] = [];
  const hydratedThreadIds: string[] = [];
  let primaryCoord: Thread | undefined;
  let threadCount = 0;

  for (const row of threadRows) {
    const t = mapThread(row);
    threads[t.id] = t;
    timeline[t.id] = [];
    threadCount += 1;
    if (excludeArchived && t.status === "archived" && !includeThreadIds?.has(t.id)) {
      omittedHistoryThreadIds.push(t.id);
    } else {
      hydratedThreadIds.push(t.id);
    }
    if (t.role === "coordinator") {
      coordThreadIds.add(t.id);
      if (!primaryCoord) {
        primaryCoord = t;
      }
    }
  }

  const latestTurnTieBreaks: Record<string, string> = Object.create(null);
  const turns: Record<string, Turn> = {};
  const permissions: Record<string, Permission> = {};
  const elicitations: Record<string, Elicitation> = {};
  const items: Record<string, TimelineItem> = {};
  let worktrees: Record<string, ThreadWorktreeInfo> = {};

  const arenas: Record<string, ArenaGroup> = {};
  const activeArenaWorkerIds = new Set<string>();
  if (!isUnregisteredScope) {
    for (const arena of queries.listArenas(projectId || undefined)) {
      if (isHidden(arena)) continue;
      arenas[arena.id] = arena;
      if (arena.status === "running" || arena.status === "ready") {
        for (const wid of arena.workerThreadIds) {
          activeArenaWorkerIds.add(wid);
        }
      }
    }
  }

  const tasks: Record<string, TaskItem> = {};
  if (!isUnregisteredScope) {
    for (const task of queries.listTasks(projectId || undefined)) {
      tasks[task.id] = task;
    }
  }

  const verificationSpecs: Record<string, RepositoryVerificationSpec> = {};
  const verificationRuns: Record<string, VerificationRun> = {};
  const reviewVerdicts: Record<string, ReviewVerdict> = {};
  const executionPlans: Record<string, ExecutionPlan> = {};
  const executionPlanNodes: Record<string, ExecutionPlanNode[]> = {};
  const integrationTrains: Record<string, IntegrationTrain> = {};
  const workspaceVerificationRuns: Record<string, WorkspaceVerificationRun> = {};
  if (!isUnregisteredScope) {
    for (const spec of queries.listRepositoryVerificationSpecs(projectId || undefined)) {
      verificationSpecs[spec.repoId] = spec;
    }
    for (const run of queries.listVerificationRuns(projectId || undefined)) {
      verificationRuns[run.id] = run;
    }
    for (const verdict of queries.listReviewVerdicts(projectId || undefined)) {
      reviewVerdicts[verdict.id] = verdict;
    }
    for (const plan of queries.listExecutionPlans(projectId || undefined)) {
      executionPlans[plan.id] = plan;
      executionPlanNodes[plan.id] = [];
    }
    for (const node of queries.listExecutionPlanNodes()) {
      const list = executionPlanNodes[node.planId];
      if (list) {
        list.push(node);
      }
    }
    for (const train of queries.listIntegrationTrains(projectId || undefined)) {
      integrationTrains[train.id] = train;
    }
    for (const wRun of queries.listWorkspaceVerificationRuns(projectId || undefined)) {
      workspaceVerificationRuns[wRun.id] = wRun;
    }
  }

  if (threadCount > 0) {
    const neededTurnIds = new Set<string>();
    const windowTurnIds = new Set<string>();
    for (const run of Object.values(verificationRuns)) {
      if (run.turnId && Object.hasOwn(threads, run.threadId)) {
        neededTurnIds.add(run.turnId);
      }
    }
    for (const wRun of Object.values(workspaceVerificationRuns)) {
      if (wRun.turnId && Object.hasOwn(threads, wRun.threadId)) {
        neededTurnIds.add(wRun.turnId);
      }
    }

    for (const tid of hydratedThreadIds) {
      const slice = readThreadTimelineSlice(db, {
        threadId: tid,
        limit: timelineLimit,
        beforeOrdinal: null,
        liveInflightText,
        includeBtwChips: !isUnregisteredScope,
        includeInflightOutsideWindow: true,
      });
      timeline[tid] = slice.itemIds;
      let olderUserHints: { readonly ids: string[]; readonly hasMore: boolean } | undefined;
      if (slice.hasMore && slice.oldestOrdinal !== null) {
        olderUserHints = readOlderUserMessageHints(db, tid, slice.oldestOrdinal);
      }
      timelinePagination[tid] = {
        hasMore: slice.hasMore,
        oldestOrdinal: slice.oldestOrdinal,
        ...(olderUserHints && olderUserHints.ids.length > 0
          ? { olderUserMessageIds: olderUserHints.ids }
          : {}),
        ...(olderUserHints?.hasMore ? { hasMoreUserMessages: true } : {}),
      };
      for (const [itemId, item] of Object.entries(slice.items)) {
        items[itemId] = item;
      }
      for (const turnId of slice.referencedTurnIds) {
        neededTurnIds.add(turnId);
        windowTurnIds.add(turnId);
      }
    }

    // Permissions: ALWAYS include every pending permission, plus recent resolved permissions.
    const pendingPermRows = (
      projectId
        ? db
            .prepareRead(
              `SELECT p.*
               FROM permissions p
               INNER JOIN threads th ON th.id = p.thread_id
               WHERE ${EXCLUDE_GROUP_ROOT} AND th.project_id IS ? AND th.library_status = 'active' AND p.status = 'pending'`,
            )
            .all(threadProjectParam)
        : db
            .prepareRead(
              `SELECT perm.*
               FROM permissions perm
               INNER JOIN threads th ON th.id = perm.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND perm.status = 'pending'`,
            )
            .all()
    ) as RawPermissionRow[];
    const resolvedPermRows = (
      projectId
        ? db
            .prepareRead(
              `SELECT p.*
               FROM permissions p
               INNER JOIN threads th ON th.id = p.thread_id
               WHERE ${EXCLUDE_GROUP_ROOT} AND th.project_id IS ? AND th.library_status = 'active' AND p.status <> 'pending'
               ORDER BY COALESCE(p.resolved_at, p.created_at) DESC, p.created_at DESC
               LIMIT ?`,
            )
            .all(threadProjectParam, MAX_SNAPSHOT_RESOLVED_PERMISSIONS)
        : db
            .prepareRead(
              `SELECT perm.*
               FROM permissions perm
               INNER JOIN threads th ON th.id = perm.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND perm.status <> 'pending'
               ORDER BY COALESCE(perm.resolved_at, perm.created_at) DESC, perm.created_at DESC
               LIMIT ?`,
            )
            .all(MAX_SNAPSHOT_RESOLVED_PERMISSIONS)
    ) as RawPermissionRow[];
    const permRows =
      resolvedPermRows.length > 0 ? [...pendingPermRows, ...resolvedPermRows] : pendingPermRows;
    if (permRows.length > 1) {
      permRows.sort((a, b) => a.created_at - b.created_at);
    }
    for (const row of permRows) {
      const perm = mapPermission(row);
      permissions[perm.id] = perm;
      neededTurnIds.add(perm.turnId);
    }

    // Elicitations: ALWAYS include every pending elicitation, plus settled ones for window turns
    // and recent settled elicitations.
    const pendingElicitRows = (
      projectId
        ? db
            .prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               WHERE ${EXCLUDE_GROUP_ROOT} AND th.project_id IS ? AND th.library_status = 'active' AND e.status = 'pending'`,
            )
            .all(threadProjectParam)
        : db
            .prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND e.status = 'pending'`,
            )
            .all()
    ) as RawElicitationRow[];
    const settledElicitRows = (
      projectId
        ? db
            .prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               WHERE ${EXCLUDE_GROUP_ROOT} AND th.project_id IS ? AND th.library_status = 'active' AND e.status <> 'pending'
               ORDER BY COALESCE(e.resolved_at, e.created_at) DESC, e.created_at DESC
               LIMIT ?`,
            )
            .all(threadProjectParam, MAX_SNAPSHOT_SETTLED_ELICITATIONS)
        : db
            .prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND e.status <> 'pending'
               ORDER BY COALESCE(e.resolved_at, e.created_at) DESC, e.created_at DESC
               LIMIT ?`,
            )
            .all(MAX_SNAPSHOT_SETTLED_ELICITATIONS)
    ) as RawElicitationRow[];
    const elicitById = new Map<string, RawElicitationRow>();
    for (const row of pendingElicitRows) {
      elicitById.set(row.id, row);
    }
    for (const row of settledElicitRows) {
      elicitById.set(row.id, row);
    }
    if (windowTurnIds.size > 0) {
      const windowElicitRows = db
        .prepareRead(
          `SELECT * FROM elicitations
           WHERE status <> 'pending' AND turn_id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(Array.from(windowTurnIds))) as RawElicitationRow[];
      for (const row of windowElicitRows) {
        if (Object.hasOwn(threads, row.thread_id)) {
          elicitById.set(row.id, row);
        }
      }
    }
    const elicitRows = Array.from(elicitById.values());
    if (elicitRows.length > 1) {
      elicitRows.sort((a, b) => a.created_at - b.created_at);
    }
    for (const row of elicitRows) {
      const elicitation = mapElicitationRow(row);
      elicitations[elicitation.id] = elicitation;
      neededTurnIds.add(elicitation.turnId);
    }

    // Turns: include all inflight turns, latest turn of every active thread, and all turns
    // referenced by included timeline items, permissions, and elicitations.
    const inflightTurnRows = (
      projectId
        ? db
            .prepareRead(
              `SELECT tu.*
               FROM turns tu
               INNER JOIN threads th ON th.id = tu.thread_id
               WHERE ${EXCLUDE_GROUP_ROOT} AND th.project_id IS ? AND th.library_status = 'active'
                 AND tu.status IN ('requested', 'dispatched', 'streaming')`,
            )
            .all(threadProjectParam)
        : db
            .prepareRead(
              `SELECT tu.*
               FROM turns tu
               INNER JOIN threads th ON th.id = tu.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE}
                 AND tu.status IN ('requested', 'dispatched', 'streaming')`,
            )
            .all()
    ) as RawTurnRow[];
    for (const row of inflightTurnRows) {
      const turn = mapTurn(row);
      turns[turn.id] = turn;
      neededTurnIds.delete(turn.id);
    }

    const latestTurnStmt = db.prepareRead(
      `SELECT * FROM turns WHERE thread_id = ? ORDER BY ${LATEST_TURN_ORDER} LIMIT 1`,
    );
    const latestTurnByThread = new Map<string, Turn>();
    for (const tid in threads) {
      const row = latestTurnStmt.get(tid) as RawTurnRow | undefined;
      if (row) {
        const turn = mapTurn(row);
        turns[turn.id] = turn;
        latestTurnByThread.set(tid, turn);
        neededTurnIds.delete(turn.id);
      }
    }

    // Preserve all turns and latest-turn tool calls for active Arena workers so Compare
    // evidence, latest-turn checks (recordedChecks), and adoption gates remain complete.
    if (activeArenaWorkerIds.size > 0) {
      const arenaWorkerTurnsStmt = db.prepareRead(
        `SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC`,
      );
      const arenaLatestTurnToolsStmt = db.prepareRead(
        `SELECT * FROM tool_calls WHERE thread_id = ? AND turn_id = ? ORDER BY ordinal ASC`,
      );
      for (const wid of activeArenaWorkerIds) {
        if (!Object.hasOwn(threads, wid)) continue;
        const workerTurnRows = arenaWorkerTurnsStmt.all(wid) as RawTurnRow[];
        for (const row of workerTurnRows) {
          const turn = mapTurn(row);
          turns[turn.id] = turn;
          neededTurnIds.delete(turn.id);
        }
        const latestTurn = latestTurnByThread.get(wid);
        const pagination = timelinePagination[wid];
        if (latestTurn && pagination?.hasMore) {
          const existingList = timeline[wid] ?? [];
          const existingSet = new Set(existingList);
          const extraToolEntries: Array<{ id: string; ordinal: number }> = [];
          const toolRows = arenaLatestTurnToolsStmt.all(wid, latestTurn.id) as RawToolCallRow[];
          for (const row of toolRows) {
            if (existingSet.has(row.id)) continue;
            const mapped = mapToolCall(row);
            items[mapped.id] = mapped;
            existingSet.add(mapped.id);
            extraToolEntries.push({ id: mapped.id, ordinal: row.ordinal });
          }
          if (extraToolEntries.length > 0) {
            const mergedEntries: Array<{ id: string; ordinal: number }> = existingList.map(
              (id) => ({
                id,
                ordinal: items[id]?.ordinal ?? Number.MAX_SAFE_INTEGER,
              }),
            );
            mergedEntries.push(...extraToolEntries);
            mergedEntries.sort(
              (a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            );
            timeline[wid] = mergedEntries.map((entry) => entry.id);
          }
        }
      }
    }

    if (neededTurnIds.size > 0) {
      const referencedTurns = readTurnsByIds(db, neededTurnIds);
      for (const [turnId, turn] of Object.entries(referencedTurns)) {
        turns[turnId] = turn;
      }
    }

    for (const turn of Object.values(turns)) {
      const latest = latestTurnByThread.get(turn.threadId);
      if (
        latest &&
        latest.id !== turn.id &&
        latest.startedAt === turn.startedAt &&
        (latest.ordinal ?? -1) === (turn.ordinal ?? -1)
      )
        latestTurnTieBreaks[turn.threadId] = latest.id;
    }
    if (!isUnregisteredScope) {
      const wtRows = (
        projectId
          ? db
              .prepareRead(
                `SELECT tw.*, COALESCE(pr.is_primary, 0) AS _is_primary
                 FROM thread_worktrees tw
                 INNER JOIN threads th ON th.id = tw.thread_id
                 LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
                 WHERE ${EXCLUDE_GROUP_ROOT} AND th.project_id IS ? AND th.library_status = 'active'`,
              )
              .all(threadProjectParam)
          : db
              .prepareRead(
                `SELECT tw.*, COALESCE(pr.is_primary, 0) AS _is_primary
                 FROM thread_worktrees tw
                 INNER JOIN threads th ON th.id = tw.thread_id
                 ${VISIBLE_THREAD_JOIN}
                 LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
                 WHERE ${VISIBLE_THREAD_WHERE}`,
              )
              .all()
      ) as Array<RawWorktreeRow & { _is_primary: number }>;
      worktrees = selectPreferredWorktrees(wtRows);
    }
  }

  const conflicts = queries.readConflictsMap(projectId || undefined);
  for (const [tid, list] of Object.entries(conflicts)) {
    const existing = threads[tid];
    if (existing) {
      threads[tid] = { ...existing, conflictDetails: list };
    }
  }

  const prs = queries.readPullRequestsMap(projectId || undefined);

  const sharedContext =
    projectId && !isUnregisteredScope
      ? readSharedContextImpl(db, projectId)
      : { docs: {}, entries: [], proposals: [], overallVersion: 0 };

  const inboxPendingCount = primaryCoord ? queries.countPendingInboxItems(primaryCoord.id) : 0;

  let autonomousPaused = false;
  let autonomousTurnsSinceUser = 0;
  if (projectId && projectId !== CHAT_SCOPE) {
    const autonomous = readAutonomousStateMapWithCoords(db, projectId, coordThreadIds);
    autonomousPaused = autonomous.pausedByProject[projectId] ?? false;
    autonomousTurnsSinceUser = autonomous.turnsByProject[projectId] ?? 0;
  }

  const engineCircuits = queries.readEngineCircuits();

  const failoverSuggestions: Record<string, FailoverSuggestion> = {};
  if (!isUnregisteredScope) {
    for (const suggestion of queries.listFailoverSuggestions(projectId || undefined)) {
      failoverSuggestions[suggestion.id] = suggestion;
    }
  }

  const decisions: Record<string, Decision> = {};
  if (projectId === CHAT_SCOPE) {
    for (const dec of queries.listDecisions({ projectId: null })) {
      decisions[dec.id] = dec;
    }
  } else if (projectId === "") {
    for (const dec of queries.listDecisions()) {
      if (dec.projectId === null || Object.hasOwn(projects, dec.projectId)) {
        decisions[dec.id] = dec;
      }
    }
  } else if (!isUnregisteredScope) {
    for (const dec of queries.listDecisions({ projectId })) {
      decisions[dec.id] = dec;
    }
  }

  const mediaArtifacts: Record<string, MediaArtifact> = {};
  for (const artifact of queries.listMediaArtifactsForSnapshot(projectId)) {
    mediaArtifacts[artifact.id] = artifact;
  }

  const subscriptions = isUnregisteredScope
    ? {}
    : queries.readSubscriptionsMap(projectId || undefined);
  const privilegedCommands = queries
    .listActivePrivilegedCommands()
    .filter((item) => Object.hasOwn(threads, item.threadId));
  const workRequests: Record<string, WorkRequestView> = {};
  if (!isUnregisteredScope) {
    const ledger = readWorkRequestLedger(db, projectId);
    const requests = Object.values(ledger.workRequests).filter(
      (r) => !hiddenProjects.has(r.projectId),
    );
    if (requests.length) {
      const inboxItems: Record<string, CoordinatorInboxItem> = {};
      for (const id of coordThreadIds)
        for (const item of queries.listInboxItems(id, "pending")) inboxItems[item.id] = item;
      // 履歴を省略した購読でも状態の導出に必要なターンだけは読む。
      const missing = requests.flatMap((r) => {
        const id = r.latestCoordinatorTurnId ?? r.originTurnId;
        return !r.closure && id && !turns[id] ? [id] : [];
      });
      const requestTurns = { ...turns };
      if (missing.length)
        for (const row of db
          .prepareRead("SELECT * FROM turns WHERE id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify(missing)) as RawTurnRow[])
          requestTurns[row.id] = mapTurn(row);
      // 稼働中の Coordinator に配達済みの通知だけ、未配達分に加えて導出に使う。
      for (const turn of Object.values(requestTurns)) {
        if (!coordThreadIds.has(turn.threadId) || !isTurnActive(turn.status)) continue;
        const delivered = db
          .prepareRead(
            "SELECT * FROM coordinator_inbox WHERE thread_id = ? AND status = 'delivered' AND delivered_turn_id = ?",
          )
          .all(turn.threadId, turn.id) as RawInboxRow[];
        for (const row of delivered)
          inboxItems[row.id] = mapInboxRow(row, threads[turn.threadId]?.projectId);
      }
      const facts = {
        ...ledger,
        integrationTrains,
        workspaceVerificationRuns,
        threads,
        turns: requestTurns,
        permissions,
        elicitations,
        arenas,
        decisions,
        subscriptions,
        executionPlans,
        executionPlanNodes,
        verificationRuns,
        inboxItems,
        privilegedCommands: Object.fromEntries(privilegedCommands.map((p) => [p.operationId, p])),
      };
      for (const pid of new Set(requests.map((r) => r.projectId)))
        for (const view of workRequestViews(facts, pid)) workRequests[view.id] = view;
    }
  }
  const state: WorkspaceProjectionSnapshot = {
    workRequests,
    privilegedCommands,
    privilegedCommandsSupported: false,
    projectId,
    libraryItems,
    projects,
    repositories,
    threads,
    threadSummaries,
    ...(Object.keys(latestTurnTieBreaks).length ? { latestTurnTieBreaks } : {}),
    turns,
    permissions,
    elicitations,
    timeline,
    items,
    ...(Object.keys(timelinePagination).length > 0 ? { timelinePagination } : {}),
    ...(omittedHistoryThreadIds.length > 0 ? { omittedHistoryThreadIds } : {}),
    worktrees,
    conflicts,
    prs,
    tasks,
    sharedContext,
    inboxPendingCount,
    autonomousPaused,
    autonomousTurnsSinceUser,
    arenas,
    engineCircuits,
    failoverSuggestions,
    subscriptions,
    verificationSpecs,
    verificationRuns,
    reviewVerdicts,
    decisions,
    executionPlans,
    executionPlanNodes,
    integrationTrains,
    workspaceVerificationRuns,
    mediaArtifacts,
    ...(safeMode !== undefined ? { safeMode } : {}),
  };

  return { seq, state };
}
