import type {
  ProjectIntakeReceipt,
  RepoGroup,
  RepoGroupContextDoc,
  RepoGroupContextEntry,
  RepoGroupDispatchReceipt,
  RepoGroupRepository,
} from "@anyprojects/contracts";
import { MAX_PROJECT_INTAKE_TEXT_LENGTH } from "@anyprojects/contracts";
import { activeWorkerCheckpointRefs } from "../../orchestrator/state-machine/state-index.js";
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
import { selectPreferredWorktrees } from "./thread-sql.js";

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
  const visibleNonArchivedThreadIds: string[] = [];
  for (const row of db.prepareRead(`SELECT * FROM threads`).all() as RawThreadRow[]) {
    const t = mapThread(row);
    threads[t.id] = t;
    nextOrdinalByThread[t.id] = 0;
    const projectVisible =
      row.project_id === null ||
      (projects[row.project_id] !== undefined &&
        (projects[row.project_id]?.library?.status ?? "active") === "active");
    if (row.status !== "archived" && row.library_status === "active" && projectVisible) {
      visibleNonArchivedThreadIds.push(t.id);
    }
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
  // Split streaming/running lookups from visible non-archived thread lookups so SQLite uses
  // partial status indexes and (thread_id, ordinal) indexes instead of full-table OR scans.
  const visibleThreadIdsJson =
    visibleNonArchivedThreadIds.length > 0 ? JSON.stringify(visibleNonArchivedThreadIds) : null;
  const messages: Record<string, MessageItem> = {};
  for (const row of db
    .prepareRead(`SELECT * FROM messages WHERE status = 'streaming'`)
    .all() as RawMessageRow[]) {
    const m = mapMessage(row);
    messages[m.id] = m;
  }
  if (visibleThreadIdsJson !== null) {
    for (const row of db
      .prepareRead(`SELECT * FROM messages WHERE thread_id IN (SELECT value FROM json_each(?))`)
      .all(visibleThreadIdsJson) as RawMessageRow[]) {
      const m = mapMessage(row);
      messages[m.id] = m;
    }
  }

  const toolCalls: Record<string, ToolCallItem> = {};
  for (const row of db
    .prepareRead(`SELECT * FROM tool_calls WHERE status = 'running'`)
    .all() as RawToolCallRow[]) {
    const tc = mapToolCall(row);
    toolCalls[tc.id] = tc;
  }
  if (visibleThreadIdsJson !== null) {
    for (const row of db
      .prepareRead(`SELECT * FROM tool_calls WHERE thread_id IN (SELECT value FROM json_each(?))`)
      .all(visibleThreadIdsJson) as RawToolCallRow[]) {
      const tc = mapToolCall(row);
      toolCalls[tc.id] = tc;
    }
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
  const failoverEventRows = db
    .prepareRead(
      `SELECT seq, project_id, event_type, payload_json
       FROM event_log
       WHERE event_type IN ('FailoverSuggested', 'FailoverResolved')
       ORDER BY seq ASC`,
    )
    .all() as Array<{ seq: number; project_id: string; event_type: string; payload_json: string }>;

  if (failoverEventRows.length > 0) {
    // Only threads whose latest failover event is an accepted handover with a suggestedEngine
    // can possibly remain in pendingHandoverByThread. Avoid scanning the entire Turn/Thread
    // history across all projects when no candidate handovers exist or prior to acceptedSeq.
    interface HandoverCandidate {
      readonly seq: number;
      readonly projectId: string;
      readonly isAuto: boolean;
      readonly suggestion: FailoverSuggestion;
    }
    const candidatesByThread = new Map<string, HandoverCandidate>();
    for (const row of failoverEventRows) {
      const parsed = parseJsonRecord(row.payload_json);
      const sug = parsed?.["suggestion"] as FailoverSuggestion | undefined;
      if (!sug || typeof sug.threadId !== "string" || typeof sug.id !== "string") {
        continue;
      }
      if (sug.status === "accepted" && sug.suggestedEngine !== null) {
        candidatesByThread.set(sug.threadId, {
          seq: row.seq,
          projectId: row.project_id,
          isAuto: row.event_type === "FailoverSuggested",
          suggestion: sug,
        });
      } else if (
        sug.status === "dismissed" &&
        candidatesByThread.get(sug.threadId)?.suggestion.id === sug.id
      ) {
        candidatesByThread.delete(sug.threadId);
      }
    }

    if (candidatesByThread.size > 0) {
      const minSeqByProject = new Map<string, number>();
      const candidateThreadsByProject = new Map<string, Set<string>>();
      const registerProjectCandidate = (pid: string, tid: string, seq: number): void => {
        const prevMin = minSeqByProject.get(pid);
        if (prevMin === undefined || seq < prevMin) {
          minSeqByProject.set(pid, seq);
        }
        let set = candidateThreadsByProject.get(pid);
        if (!set) {
          set = new Set<string>();
          candidateThreadsByProject.set(pid, set);
        }
        set.add(tid);
      };
      for (const [tid, cand] of candidatesByThread) {
        registerProjectCandidate(cand.projectId, tid, cand.seq);
        const currentProjectId = threads[tid]?.projectId;
        if (currentProjectId && currentProjectId !== cand.projectId) {
          registerProjectCandidate(currentProjectId, tid, cand.seq);
        }
      }

      const clearedThreads = new Set<string>();
      const clearStmt = db.prepareRead(
        `SELECT seq, event_type, payload_json
         FROM event_log
         WHERE project_id = ? AND seq > ?
           AND event_type IN (
             'TurnRequested',
             'TurnInterrupted',
             'ThreadEngineSwitched',
             'ThreadStatusChanged'
           )
         ORDER BY seq ASC`,
      );
      for (const [pid, minSeq] of minSeqByProject) {
        const projectCandidates = candidateThreadsByProject.get(pid);
        if (!projectCandidates || projectCandidates.size === 0) continue;
        const singleTid =
          projectCandidates.size === 1 ? Array.from(projectCandidates)[0] : undefined;
        const fastSingleTid = singleTid && canFastSubstringMatchJson(singleTid) ? singleTid : null;
        const rows = clearStmt.all(pid, minSeq) as Array<{
          seq: number;
          event_type: string;
          payload_json: string;
        }>;
        for (const row of rows) {
          if (fastSingleTid !== null && !row.payload_json.includes(fastSingleTid)) {
            continue;
          }
          const parsed = parseJsonRecord(row.payload_json);
          if (!parsed) continue;
          let tid: string | undefined;
          let clears = false;
          if (row.event_type === "TurnRequested") {
            const turnObj = parsed["turn"] as { id?: unknown; threadId?: unknown } | undefined;
            if (typeof turnObj?.threadId === "string" && typeof turnObj?.id === "string") {
              tid = turnObj.threadId;
              clears = true;
            }
          } else if (row.event_type === "TurnInterrupted") {
            const rawTid = parsed["threadId"];
            const rawTurnId = parsed["turnId"];
            if (
              typeof rawTid === "string" &&
              typeof rawTurnId === "string" &&
              (parsed["clearPendingHandover"] === true || parsed["reason"] === "cancelled_by_user")
            ) {
              tid = rawTid;
              clears = true;
            }
          } else if (row.event_type === "ThreadEngineSwitched") {
            const rawTid = parsed["threadId"];
            const engine = parsed["engine"];
            if (typeof rawTid === "string" && typeof engine === "string") {
              const cand = candidatesByThread.get(rawTid);
              if (cand && row.seq > cand.seq && cand.suggestion.suggestedEngine !== engine) {
                tid = rawTid;
                clears = true;
              }
            }
          } else if (row.event_type === "ThreadStatusChanged") {
            const rawTid = parsed["threadId"];
            if (typeof rawTid === "string" && parsed["status"] === "archived") {
              tid = rawTid;
              clears = true;
            }
          }
          if (clears && tid) {
            const cand = candidatesByThread.get(tid);
            if (cand && row.seq > cand.seq) {
              clearedThreads.add(tid);
              projectCandidates.delete(tid);
              if (projectCandidates.size === 0) break;
            }
          }
        }
      }

      // Only resolve legacy missing suggestion.trustLevel from pre-failover active turns if needed.
      const legacyTrustNeeded = new Map<string, HandoverCandidate>();
      for (const [tid, cand] of candidatesByThread) {
        if (clearedThreads.has(tid)) continue;
        const tl = cand.suggestion.trustLevel;
        if (tl !== "trusted" && tl !== "untrusted") {
          legacyTrustNeeded.set(tid, cand);
        }
      }

      const activeTurnTrustByThread = new Map<string, TrustLevel>();
      if (legacyTrustNeeded.size > 0) {
        const legacyStmt = db.prepareRead(
          `SELECT event_type, payload_json
           FROM event_log
           WHERE project_id = ? AND seq < ?
             AND event_type IN ('TurnRequested', 'TurnCompleted', 'TurnInterrupted', 'TurnFailed')
           ORDER BY seq ASC`,
        );
        for (const [tid, cand] of legacyTrustNeeded) {
          const fastTid = canFastSubstringMatchJson(tid) ? tid : null;
          const activeTurns = new Set<string>();
          let currentTrust: TrustLevel | undefined;
          const rows = legacyStmt.all(cand.projectId, cand.seq) as Array<{
            event_type: string;
            payload_json: string;
          }>;
          for (const row of rows) {
            if (fastTid !== null && !row.payload_json.includes(fastTid)) continue;
            const parsed = parseJsonRecord(row.payload_json);
            if (!parsed) continue;
            if (row.event_type === "TurnRequested") {
              const turnObj = parsed["turn"] as
                | { id?: unknown; threadId?: unknown; trustLevel?: unknown }
                | undefined;
              if (turnObj?.threadId === tid && typeof turnObj.id === "string") {
                activeTurns.add(turnObj.id);
                currentTrust = turnObj.trustLevel === "untrusted" ? "untrusted" : "trusted";
              }
            } else if (parsed["threadId"] === tid && typeof parsed["turnId"] === "string") {
              activeTurns.delete(parsed["turnId"]);
              if (activeTurns.size === 0) {
                currentTrust = undefined;
              }
            }
          }
          if (currentTrust !== undefined) {
            activeTurnTrustByThread.set(tid, currentTrust);
          }
        }
      }

      for (const [tid, cand] of candidatesByThread) {
        if (clearedThreads.has(tid)) continue;
        const sug = cand.suggestion;
        if (sug.suggestedEngine === null) continue;
        const resolvedTrustLevel: TrustLevel =
          sug.trustLevel === "untrusted"
            ? "untrusted"
            : sug.trustLevel === "trusted"
              ? "trusted"
              : activeTurnTrustByThread.get(tid) === "untrusted"
                ? "untrusted"
                : "trusted";
        pendingHandoverByThread[tid] = {
          suggestionId: sug.id,
          failedEngine: sug.failedEngine,
          targetEngine: sug.suggestedEngine,
          reason: sug.reason,
          isAuto: cand.isAuto,
          trustLevel: resolvedTrustLevel,
        };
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

  // 分岐元がアーカイブ済みでも、今使われている参照の差分を復元する。
  const refs = activeWorkerCheckpointRefs({ projects, threads });
  const checkpointPathsByRef = readCheckpointPaths(db, refs);
  return {
    projects,
    ...readGroupState(db),
    checkpointPathsByRef,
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

export function readCheckpointPaths(db: DbReader, refs: ReadonlySet<string>) {
  const paths: Record<string, OrchestratorState["checkpointPathsByRef"][string]> = {};
  if (!refs.size) return paths;
  const checkpoints = db.prepareRead(
    `SELECT e.payload_json FROM event_log e JOIN turns t ON t.id=e.aggregate_id
     WHERE e.event_type = 'TurnCompleted' AND t.end_checkpoint_ref IN (SELECT value FROM json_each(?))
     ORDER BY e.seq`,
  );
  for (const row of checkpoints.iterate(JSON.stringify([...refs])) as Iterable<{
    payload_json: string;
  }>) {
    const p: import("@anyprojects/contracts").TurnCompletedEvent["payload"] = JSON.parse(
      row.payload_json,
    );
    if (p.endCheckpointRef && refs.has(p.endCheckpointRef) && p.checkpointPaths)
      paths[p.endCheckpointRef] = {
        paths: p.checkpointPaths,
        ...(p.checkpointDiffUnreadable ? { unreadable: true } : {}),
      };
  }
  return paths;
}

// /btw の parentThreadId は常に Coordinator。初回以降も分岐の有無は作成時の参照で判定する。
export function btwStartedFromCheckpoint(db: import("better-sqlite3").Database, thread: Thread) {
  const row = db
    .prepare(
      `SELECT json_extract(payload_json,'$.thread.latestCheckpointRef') AS ref FROM event_log
     WHERE project_id=? AND event_type='ThreadCreated' AND aggregate_id=? LIMIT 1`,
    )
    .get(thread.projectId, thread.id) as { ref: string | null } | undefined;
  return !row || !!row.ref?.startsWith("refs/anyprojects/checkpoints/");
}

export function readGroupState(db: DbReader) {
  const repoGroups: Record<string, RepoGroup> = {};
  for (const row of db.prepareRead("SELECT * FROM repo_groups").all() as (RawProjectRow & {
    version: number;
    coordinator_thread_id: string | null;
  })[]) {
    const {
      autoFailoverEnabled,
      maxAutonomousTurns,
      requireIndependentReview,
      autoRepairEnabled,
      maxRepairAttempts,
      ...defaults
    } = mapProject(row);
    repoGroups[row.id] = {
      ...defaults,
      version: row.version,
      coordinatorThreadId: row.coordinator_thread_id,
    };
  }
  const repoGroupRepositories: Record<string, RepoGroupRepository> = {};
  for (const row of db.prepareRead("SELECT * FROM repo_group_repositories").all() as (RawRepoRow & {
    repo_group_id: string;
    verification_spec_json: string | null;
  })[]) {
    const { projectId, ...repo } = mapRepo(row);
    repoGroupRepositories[row.id] = {
      ...repo,
      repoGroupId: row.repo_group_id,
      ...(row.verification_spec_json
        ? { verificationSpec: JSON.parse(row.verification_spec_json) }
        : {}),
    };
  }
  const repoGroupContextDocs: Record<string, RepoGroupContextDoc> = {};
  for (const { sectionsJson, ...doc } of db
    .prepareRead(
      `SELECT repo_group_id repoGroupId,doc_name docName, version,last_rewrite_version lastRewriteVersion,sections_json sectionsJson,updated_at updatedAt FROM repo_group_context_docs`,
    )
    .all() as (Omit<RepoGroupContextDoc, "sections"> & { sectionsJson: string })[]) {
    repoGroupContextDocs[`${doc.repoGroupId}:${doc.docName}`] = {
      ...doc,
      sections: JSON.parse(sectionsJson),
    };
  }
  const repoGroupContextEntries: Record<string, RepoGroupContextEntry> = {};
  for (const e of db
    .prepareRead(
      `SELECT id,repo_group_id repoGroupId,doc_name docName, author_role authorRole,source_project_id sourceProjectId,source_thread_id sourceThreadId,title,body,status,retired_reason retiredReason,absorbed_into absorbedInto,version_added versionAdded,retired_at_version retiredAtVersion,created_at createdAt FROM repo_group_context_entries`,
    )
    .all() as RepoGroupContextEntry[])
    repoGroupContextEntries[e.id] = e;
  const projectIntakeReceipts: Record<string, ProjectIntakeReceipt> = {};
  for (const i of db
    .prepareRead(
      `SELECT id,dispatch_id dispatchId,project_id projectId,coordinator_thread_id coordinatorThreadId,wire_body_sha256 wireBodySha256,created_at createdAt,delivered_turn_id deliveredTurnId,origin_kind originKind,origin_message_id originMessageId FROM project_intakes`,
    )
    .all() as ProjectIntakeReceipt[])
    projectIntakeReceipts[JSON.stringify([i.projectId, i.dispatchId])] = i;
  const groupDispatchReceipts: Record<string, RepoGroupDispatchReceipt> = {};
  for (const row of db
    .prepareRead(
      "SELECT payload_json FROM event_log WHERE project_id='@global' AND event_type='RepoGroupDispatchAccepted' ORDER BY seq",
    )
    .all() as { payload_json: string }[]) {
    const { receipt }: { receipt: RepoGroupDispatchReceipt } = JSON.parse(row.payload_json);
    groupDispatchReceipts[receipt.dispatchId] = receipt;
  }
  return {
    repoGroups,
    repoGroupRepositories,
    repoGroupContextDocs,
    repoGroupContextEntries,
    projectIntakeReceipts,
    groupDispatchReceipts,
  };
}

export function readIntakeBodies(
  db: import("better-sqlite3").Database,
  projectId: string,
  threadId: string,
) {
  const bodies = new Map<string, string>();
  let size = 0;
  for (const { id, body } of db
    .prepare(
      "SELECT id,body_text body FROM project_intakes WHERE project_id=? AND coordinator_thread_id=? AND delivered_turn_id IS NULL ORDER BY created_at,id",
    )
    .iterate(projectId, threadId) as Iterable<{ id: string; body: string }>) {
    size += body.length + (size ? 2 : 0);
    if (size > MAX_PROJECT_INTAKE_TEXT_LENGTH) break;
    bodies.set(id, body);
  }
  return bodies;
}
