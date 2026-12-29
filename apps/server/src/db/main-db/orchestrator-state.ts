import type {
  OrchestratorState,
  PendingFailoverHandover,
} from "../../orchestrator/state-machine.js";
import {
  mapElicitationRow,
  mapMediaArtifactRow,
  type RawElicitationRow,
  type RawMediaArtifactRow,
} from "../phase7-rows.js";
import type { DbReader } from "./connection.js";
import type {
  ArenaGroup,
  BtwChipItem,
  CoordinatorInboxItem,
  Decision,
  Elicitation,
  ExecutionPlan,
  ExecutionPlanNode,
  FailoverSuggestion,
  IntegrationTrain,
  MediaArtifact,
  MessageItem,
  Permission,
  Project,
  ProjectRepository,
  RepositoryVerificationSpec,
  ReviewVerdict,
  RoutingOutcome,
  TaskItem,
  Thread,
  ToolCallItem,
  TrustLevel,
  Turn,
  VerificationRun,
  WorkspaceVerificationRun,
} from "./contracts.js";
import { readAutonomousStateMapWithCoords } from "./coordinator-activity.js";
import { canFastSubstringMatchJson } from "./event-log.js";
import type { ProjectionQueries } from "./projection-queries.js";
import {
  mapBtwChipRow,
  mapInboxRow,
  mapMessage,
  mapPermission,
  mapProject,
  mapRepo,
  mapThread,
  mapToolCall,
  mapTurn,
  parseJsonRecord,
  type RawBtwChipRow,
  type RawInboxRow,
  type RawMessageRow,
  type RawPermissionRow,
  type RawProjectRow,
  type RawRepoRow,
  type RawThreadRow,
  type RawToolCallRow,
  type RawTurnRow,
  type RawWorktreeRow,
} from "./row-mappers.js";
import { readAllSharedContexts } from "./shared-context.js";
import { readSubscriptionDedupeKeyMap } from "./subscriptions.js";
import { readWorkRequestLedger } from "./tasks-and-inbox.js";
import {
  selectPreferredWorktrees,
  VISIBLE_THREAD_JOIN,
  VISIBLE_THREAD_WHERE,
} from "./thread-sql.js";

export function readOrchestratorStateImpl(
  db: DbReader,
  queries: ProjectionQueries,
): OrchestratorState {
  const projects: Record<string, Project> = {};
  const projectIds: string[] = [];
  for (const row of db.prepareRead(`SELECT * FROM projects`).all() as RawProjectRow[]) {
    const p = mapProject(row);
    projects[p.id] = p;
    projectIds.push(p.id);
  }

  const repositories: Record<string, ProjectRepository> = {};
  const detachedRepositories: Record<string, ProjectRepository> = {};
  for (const row of db.prepareRead(`SELECT * FROM project_repositories`).all() as RawRepoRow[]) {
    const r = mapRepo(row);
    (row.attached ? repositories : detachedRepositories)[r.id] = r;
  }

  const threads: Record<string, Thread> = {};
  const nextOrdinalByThread: Record<string, number> = {};
  const coordThreadIds = new Set<string>();
  const coordProjectIds = new Set<string>();
  const singleCoordByProject = new Map<string, string | null>();
  for (const row of db.prepareRead(`SELECT * FROM threads`).all() as RawThreadRow[]) {
    const t = mapThread(row);
    threads[t.id] = t;
    nextOrdinalByThread[t.id] = 0;
    if (t.role === "coordinator") {
      coordThreadIds.add(t.id);
      coordProjectIds.add(t.projectId);
      if (singleCoordByProject.has(t.projectId)) {
        singleCoordByProject.set(t.projectId, null);
      } else {
        singleCoordByProject.set(t.projectId, canFastSubstringMatchJson(t.id) ? t.id : null);
      }
    }
  }

  const turns: Record<string, Turn> = {};
  for (const row of db.prepareRead(`SELECT * FROM turns`).all() as RawTurnRow[]) {
    const turn = mapTurn(row);
    turns[turn.id] = turn;
  }

  // Preserve exact nextOrdinalByThread for every thread (including archived/trashed threads
  // that may later be restored) using covering (thread_id, ordinal) indexes without loading
  // heavy historical text/tool payloads into OrchestratorState RAM.
  for (const row of db
    .prepareRead(`SELECT thread_id, MAX(ordinal) + 1 AS next_ord FROM messages GROUP BY thread_id`)
    .all() as Array<{ thread_id: string; next_ord: number }>) {
    const cur = nextOrdinalByThread[row.thread_id] ?? 0;
    if (row.next_ord > cur) {
      nextOrdinalByThread[row.thread_id] = row.next_ord;
    }
  }
  for (const row of db
    .prepareRead(
      `SELECT thread_id, MAX(ordinal) + 1 AS next_ord FROM tool_calls GROUP BY thread_id
       UNION ALL SELECT thread_id, MAX(ordinal) + 1 AS next_ord FROM html_artifacts GROUP BY thread_id`,
    )
    .all() as Array<{ thread_id: string; next_ord: number }>) {
    const cur = nextOrdinalByThread[row.thread_id] ?? 0;
    if (row.next_ord > cur) {
      nextOrdinalByThread[row.thread_id] = row.next_ord;
    }
  }

  // Omit durable messages/toolCalls of archived or hidden/trashed threads (and hidden projects)
  // from in-memory OrchestratorState while keeping SQLite authoritative for snapshots & history.
  // Always include streaming messages / running tool calls so startup recovery never misses them.
  const messages: Record<string, MessageItem> = {};
  for (const row of db
    .prepareRead(
      `SELECT m.*
       FROM messages m
       INNER JOIN threads th ON th.id = m.thread_id
       ${VISIBLE_THREAD_JOIN}
       WHERE m.status = 'streaming'
          OR (th.status <> 'archived' AND ${VISIBLE_THREAD_WHERE})`,
    )
    .all() as RawMessageRow[]) {
    const m = mapMessage(row);
    messages[m.id] = m;
  }

  const toolCalls: Record<string, ToolCallItem> = {};
  for (const row of db
    .prepareRead(
      `SELECT tc.*
       FROM tool_calls tc
       INNER JOIN threads th ON th.id = tc.thread_id
       ${VISIBLE_THREAD_JOIN}
       WHERE tc.status = 'running'
          OR (th.status <> 'archived' AND ${VISIBLE_THREAD_WHERE})`,
    )
    .all() as RawToolCallRow[]) {
    const tc = mapToolCall(row);
    toolCalls[tc.id] = tc;
  }

  const permissions: Record<string, Permission> = {};
  for (const row of db.prepareRead(`SELECT * FROM permissions`).all() as RawPermissionRow[]) {
    const perm = mapPermission(row);
    permissions[perm.id] = perm;
  }

  const elicitations: Record<string, Elicitation> = {};
  for (const row of db
    .prepareRead(`SELECT * FROM elicitations ORDER BY created_at ASC, id ASC`)
    .all() as RawElicitationRow[]) {
    const elicitation = mapElicitationRow(row);
    elicitations[elicitation.id] = elicitation;
  }

  const worktrees = selectPreferredWorktrees(
    db
      .prepareRead(
        `SELECT tw.*, COALESCE(pr.is_primary, 0) AS _is_primary
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         ORDER BY tw.thread_id ASC, tw.repo_id ASC`,
      )
      .all() as Array<RawWorktreeRow & { _is_primary: number }>,
  );

  const conflicts = queries.readConflictsMap();
  for (const [tid, list] of Object.entries(conflicts)) {
    const existing = threads[tid];
    if (existing) {
      threads[tid] = { ...existing, conflictDetails: list };
    }
  }

  const prs = queries.readPullRequestsMap();

  const tasks: Record<string, TaskItem> = {};
  for (const task of queries.listTasks()) {
    tasks[task.id] = task;
  }

  const sharedContextByProject = readAllSharedContexts(db, projectIds);

  const inboxItems: Record<string, CoordinatorInboxItem> = {};
  const inboxRows = db
    .prepareRead(`SELECT * FROM coordinator_inbox ORDER BY created_seq ASC`)
    .all() as RawInboxRow[];
  for (const row of inboxRows) {
    const th = threads[row.thread_id];
    inboxItems[row.id] = mapInboxRow(row, th?.projectId);
  }

  const autonomous = readAutonomousStateMapWithCoords(
    db,
    undefined,
    coordThreadIds,
    coordProjectIds,
    singleCoordByProject,
  );
  for (const pid of projectIds) {
    if (!(pid in autonomous.turnsByProject)) {
      autonomous.turnsByProject[pid] = 0;
    }
    if (!(pid in autonomous.pausedByProject)) {
      autonomous.pausedByProject[pid] = false;
    }
  }

  const violations = queries.readViolationsMap();

  const btwChips: Record<string, BtwChipItem> = {};
  for (const row of db.prepareRead(`SELECT * FROM btw_chips`).all() as RawBtwChipRow[]) {
    const chip = mapBtwChipRow(row);
    btwChips[chip.id] = chip;
    const cur = nextOrdinalByThread[chip.threadId] ?? 0;
    if (row.ordinal + 1 > cur) {
      nextOrdinalByThread[chip.threadId] = row.ordinal + 1;
    }
  }

  const arenas: Record<string, ArenaGroup> = {};
  for (const arena of queries.listArenas()) {
    arenas[arena.id] = arena;
  }

  const engineCircuits = queries.readEngineCircuits();

  const failoverSuggestions: Record<string, FailoverSuggestion> = {};
  for (const suggestion of queries.listFailoverSuggestions()) {
    failoverSuggestions[suggestion.id] = suggestion;
  }

  const pendingHandoverByThread: Record<string, PendingFailoverHandover> = {};
  const hasFailoverEvents =
    db
      .prepareRead(
        `SELECT 1 FROM event_log
         WHERE event_type IN ('FailoverSuggested', 'FailoverResolved')
         LIMIT 1`,
      )
      .get() !== undefined;

  if (hasFailoverEvents) {
    const activeTurnsByThread = new Map<string, Set<string>>();
    const activeTurnTrustByThread = new Map<string, TrustLevel>();
    const handoverHistoryRows = db
      .prepareRead(
        `SELECT event_type, payload_json
         FROM event_log
         WHERE event_type IN (
           'TurnRequested',
           'TurnCompleted',
           'TurnInterrupted',
           'TurnFailed',
           'ThreadEngineSwitched',
           'ThreadStatusChanged',
           'FailoverSuggested',
           'FailoverResolved'
         )
         ORDER BY seq ASC`,
      )
      .all() as Array<{ event_type: string; payload_json: string }>;
    for (const row of handoverHistoryRows) {
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      switch (row.event_type) {
        case "TurnRequested": {
          const turnObj = parsed["turn"] as
            | { id?: unknown; threadId?: unknown; trustLevel?: unknown }
            | undefined;
          if (typeof turnObj?.threadId === "string" && typeof turnObj?.id === "string") {
            let set = activeTurnsByThread.get(turnObj.threadId);
            if (!set) {
              set = new Set<string>();
              activeTurnsByThread.set(turnObj.threadId, set);
            }
            set.add(turnObj.id);
            const tl: TrustLevel = turnObj.trustLevel === "untrusted" ? "untrusted" : "trusted";
            activeTurnTrustByThread.set(turnObj.threadId, tl);
            delete pendingHandoverByThread[turnObj.threadId];
          }
          break;
        }
        case "TurnCompleted":
        case "TurnInterrupted":
        case "TurnFailed": {
          const tid = parsed["threadId"];
          const turnId = parsed["turnId"];
          if (typeof tid === "string" && typeof turnId === "string") {
            const set = activeTurnsByThread.get(tid);
            set?.delete(turnId);
            if (!set || set.size === 0) {
              activeTurnTrustByThread.delete(tid);
            }
            if (
              row.event_type === "TurnInterrupted" &&
              (parsed["clearPendingHandover"] === true || parsed["reason"] === "cancelled_by_user")
            ) {
              delete pendingHandoverByThread[tid];
            }
          }
          break;
        }
        case "ThreadEngineSwitched": {
          const tid = parsed["threadId"];
          const engine = parsed["engine"];
          if (
            typeof tid === "string" &&
            typeof engine === "string" &&
            pendingHandoverByThread[tid] &&
            pendingHandoverByThread[tid].targetEngine !== engine
          ) {
            delete pendingHandoverByThread[tid];
          }
          break;
        }
        case "ThreadStatusChanged": {
          const tid = parsed["threadId"];
          const status = parsed["status"];
          if (typeof tid === "string" && status === "archived") {
            delete pendingHandoverByThread[tid];
          }
          break;
        }
        case "FailoverSuggested":
        case "FailoverResolved": {
          const sug = parsed["suggestion"] as FailoverSuggestion | undefined;
          if (!sug || typeof sug.threadId !== "string" || typeof sug.id !== "string") {
            break;
          }
          if (sug.status === "accepted" && sug.suggestedEngine !== null) {
            const resolvedTrustLevel: TrustLevel =
              sug.trustLevel === "untrusted"
                ? "untrusted"
                : sug.trustLevel === "trusted"
                  ? "trusted"
                  : activeTurnTrustByThread.get(sug.threadId) === "untrusted"
                    ? "untrusted"
                    : "trusted";
            pendingHandoverByThread[sug.threadId] = {
              suggestionId: sug.id,
              failedEngine: sug.failedEngine,
              targetEngine: sug.suggestedEngine,
              reason: sug.reason,
              isAuto: row.event_type === "FailoverSuggested",
              trustLevel: resolvedTrustLevel,
            };
          } else if (
            sug.status === "dismissed" &&
            pendingHandoverByThread[sug.threadId]?.suggestionId === sug.id
          ) {
            delete pendingHandoverByThread[sug.threadId];
          }
          break;
        }
      }
    }
  }

  const verificationSpecs: Record<string, RepositoryVerificationSpec> = {};
  for (const spec of queries.listRepositoryVerificationSpecs()) {
    verificationSpecs[spec.repoId] = spec;
  }

  const verificationRuns: Record<string, VerificationRun> = {};
  for (const run of queries.listVerificationRuns()) {
    verificationRuns[run.id] = run;
  }

  const reviewVerdicts: Record<string, ReviewVerdict> = {};
  for (const verdict of queries.listReviewVerdicts()) {
    reviewVerdicts[verdict.id] = verdict;
  }

  const decisions: Record<string, Decision> = {};
  for (const dec of queries.listDecisions()) {
    decisions[dec.id] = dec;
  }

  const executionPlans: Record<string, ExecutionPlan> = {};
  for (const plan of queries.listExecutionPlans()) {
    executionPlans[plan.id] = plan;
  }

  const executionPlanNodes: Record<string, ExecutionPlanNode[]> = {};
  for (const node of queries.listExecutionPlanNodes()) {
    const list = executionPlanNodes[node.planId] ?? [];
    list.push(node);
    executionPlanNodes[node.planId] = list;
  }

  const routingOutcomes: Record<string, RoutingOutcome> = {};
  for (const outcome of queries.listRoutingOutcomes()) {
    routingOutcomes[outcome.id] = outcome;
  }

  const integrationTrains: Record<string, IntegrationTrain> = {};
  for (const train of queries.listIntegrationTrains()) {
    integrationTrains[train.id] = train;
  }

  const workspaceVerificationRuns: Record<string, WorkspaceVerificationRun> = {};
  for (const run of queries.listWorkspaceVerificationRuns()) {
    workspaceVerificationRuns[run.id] = run;
  }

  const mediaArtifacts: Record<string, MediaArtifact> = {};
  for (const row of db
    .prepareRead(`SELECT * FROM media_artifacts ORDER BY created_at ASC, id ASC`)
    .all() as RawMediaArtifactRow[]) {
    const mapped = mapMediaArtifactRow(row);
    mediaArtifacts[mapped.id] = mapped;
  }

  const repoBaseShaByRepoId: Record<string, string> = {};
  const baseAdvancedRows = db
    .prepareRead(
      `SELECT payload_json
       FROM event_log
       WHERE event_type = 'RepositoryBaseAdvanced'
       ORDER BY seq ASC`,
    )
    .all() as Array<{ payload_json: string }>;
  for (const row of baseAdvancedRows) {
    const parsed = parseJsonRecord(row.payload_json);
    if (
      parsed &&
      typeof parsed["repoId"] === "string" &&
      typeof parsed["currentBaseSha"] === "string"
    ) {
      repoBaseShaByRepoId[parsed["repoId"]] = parsed["currentBaseSha"];
    }
  }

  return {
    projects,
    repositories,
    detachedRepositories,
    threads,
    turns,
    messages,
    toolCalls,
    privilegedCommands: Object.fromEntries(
      queries.listActivePrivilegedCommands().map((item) => [item.operationId, item]),
    ),
    permissions,
    elicitations,
    worktrees,
    conflicts,
    prs,
    nextOrdinalByThread,
    tasks,
    ...readWorkRequestLedger(db),
    sharedContextByProject,
    inboxItems,
    autonomousTurnsSinceUserByProject: autonomous.turnsByProject,
    autonomousPausedByProject: autonomous.pausedByProject,
    spawnDedupKeys: {},
    violations,
    btwChips,
    arenas,
    engineCircuits,
    failoverSuggestions,
    pendingHandoverByThread,
    subscriptions: queries.readSubscriptionsMap(),
    subscriptionDedupeKeys: readSubscriptionDedupeKeyMap(db),
    verificationSpecs,
    verificationRuns,
    reviewVerdicts,
    decisions,
    executionPlans,
    executionPlanNodes,
    routingOutcomes,
    repoBaseShaByRepoId,
    integrationTrains,
    workspaceVerificationRuns,
    mediaArtifacts,
  };
}
