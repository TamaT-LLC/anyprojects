import type {
  ProjectIntakeReceipt,
  RecordedGroupDispatch,
  RepoGroup,
  RepoGroupContextDoc,
  RepoGroupContextEntry,
  RepoGroupRepository,
} from "@anyprojects/contracts";
import {
  isGitOid,
  MAX_PROJECT_INTAKE_TEXT_LENGTH,
  upcastGroupDispatchV1,
} from "@anyprojects/contracts";
import { retainedCheckpointRefs } from "../../orchestrator/state-machine/state-index.js";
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
  SharedContextSection,
  SharedContextState,
  TaskItem,
  Thread,
  ToolCallItem,
  TrustLevel,
  Turn,
  VerificationRun,
  WorkspaceVerificationRun,
} from "./contracts.js";
import { DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET } from "./contracts.js";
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
  parseSharedContextSections,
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
import type { SharedContextPromptSummary } from "./types.js";

export function readOrchestratorStateImpl(
  db: DbReader,
  queries: ProjectionQueries,
): OrchestratorState {
  const projects: Record<string, Project> = {};
  const projectIds: string[] = [];
  for (const row of db.prepareRead(`SELECT * FROM projects`).all() as (RawProjectRow &
    ProjectLink)[]) {
    const p = { ...mapProject(row), ...projectLink(row) };
    projects[p.id] = p;
    projectIds.push(p.id);
  }

  const repositories: Record<string, ProjectRepository> = {};
  const detachedRepositories: Record<string, ProjectRepository> = {};
  for (const row of db.prepareRead(`SELECT * FROM project_repositories`).all() as (RawRepoRow &
    RepoLink)[]) {
    const r = { ...mapRepo(row), ...(row.group_repo_id ? { groupRepoId: row.group_repo_id } : {}) };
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

  const landedCheckpoints: Record<string, string> = {};
  const repoBaseShaByRepoId: Record<string, string> = {};
  const landingRows = db
    .prepareRead(
      `SELECT event_type, payload_json
       FROM event_log
       WHERE event_type IN ('RepositoryBaseAdvanced','PullRequestMerged')
       ORDER BY seq ASC`,
    )
    .all() as Array<{ event_type: string; payload_json: string }>;
  for (const row of landingRows) {
    const parsed = parseJsonRecord(row.payload_json);
    if (row.event_type === "PullRequestMerged") {
      const proof = parsed?.landing;
      if (
        proof &&
        typeof proof === "object" &&
        "key" in proof &&
        "headOid" in proof &&
        typeof proof.key === "string" &&
        isGitOid(proof.headOid)
      )
        landedCheckpoints[proof.key] = proof.headOid;
      continue;
    }
    if (
      parsed &&
      typeof parsed["repoId"] === "string" &&
      typeof parsed["currentBaseSha"] === "string"
    ) {
      repoBaseShaByRepoId[parsed["repoId"]] = parsed["currentBaseSha"];
      if (Array.isArray(parsed.landedCheckpoints))
        for (const key of parsed.landedCheckpoints)
          if (typeof key === "string") landedCheckpoints[key] = parsed["currentBaseSha"];
    }
  }

  // 分岐元がアーカイブ済みでも、今使われている参照の差分を復元する。
  const refs = retainedCheckpointRefs({ projects, threads });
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
    ...(Object.keys(landedCheckpoints).length ? { landedCheckpoints } : {}),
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

type ProjectLink = { id: string; repo_group_id: string | null; alias: string | null };
type RepoLink = { id: string; group_repo_id: string | null };
function projectLink(row: ProjectLink) {
  return {
    ...(row.repo_group_id ? { repoGroupId: row.repo_group_id } : {}),
    ...(row.alias ? { alias: row.alias } : {}),
  };
}

// 一覧の取得と同じトランザクション内で、新規に生成した投影に所属と対応先だけを補う。
export function projectGroupLinks(db: DbReader, projects: Readonly<Record<string, Project>>) {
  for (const row of db
    .prepareRead(
      "SELECT id, repo_group_id, alias FROM projects WHERE library_status='active' AND (repo_group_id IS NOT NULL OR alias IS NOT NULL)",
    )
    .all() as ProjectLink[]) {
    const p = projects[row.id];
    if (p && Object.hasOwn(projects, row.id)) Object.assign(p, projectLink(row));
  }
}

export function repositoryGroupLinks(
  db: DbReader,
  repos: Readonly<Record<string, ProjectRepository>>,
  projectId?: string,
) {
  const sql =
    "SELECT id,group_repo_id FROM project_repositories WHERE group_repo_id IS NOT NULL AND attached=1";
  const rows = projectId
    ? db.prepareRead(`${sql} AND project_id=?`).all(projectId)
    : db.prepareRead(sql).all();
  for (const row of rows as RepoLink[]) {
    const r = repos[row.id];
    if (r && Object.hasOwn(repos, row.id)) Object.assign(r, { groupRepoId: row.group_repo_id });
  }
}

// 所属変更や親の書き換えを Project 固有の文書版とは別に数える。
// 同版の別グループへの移動と離脱でも、以前に注入した版を必ず超える。
export function groupContextOffset(db: DbReader, projectId: string): number {
  const row = db
    .prepareRead(`SELECT max(
    coalesce((SELECT seq FROM event_log WHERE event_type='ProjectGroupAssigned' AND project_id=p.id ORDER BY seq DESC LIMIT 1),0),
    CASE WHEN p.repo_group_id IS NULL THEN 0 ELSE coalesce((
      SELECT seq FROM event_log WHERE event_type='RepoGroupContextUpdated' AND project_id='@global'
        AND aggregate_id=p.repo_group_id AND json_extract(payload_json,'$.doc.docName')='architecture'
      ORDER BY seq DESC LIMIT 1),0) END
    ) AS offset FROM projects p WHERE p.id=?`)
    .get(projectId) as { offset: number } | undefined;
  return row?.offset ?? 0;
}

function groupDoc(db: DbReader, projectId: string, docName: RepoGroupContextDoc["docName"]) {
  const row = db
    .prepareRead(`SELECT d.repo_group_id repoGroupId, d.version, d.last_rewrite_version lastRewriteVersion, d.sections_json, d.updated_at updatedAt
    FROM projects p JOIN repo_group_context_docs d ON d.repo_group_id=p.repo_group_id
    WHERE p.id=? AND d.doc_name=?`)
    .get(projectId, docName) as
    | {
        repoGroupId: string;
        version: number;
        lastRewriteVersion: number;
        sections_json: string;
        updatedAt: number;
      }
    | undefined;
  if (!row) return;
  const { sections_json, ...doc } = row;
  return { ...doc, docName, sections: parseSharedContextSections(sections_json) };
}

// Project の同名セクションや CAS 用の版を上書きせず、親の文書を読み取り専用で添える。
export function withGroupContext(
  db: DbReader,
  projectId: string,
  local: SharedContextState,
  requested?: keyof SharedContextState["docs"],
): SharedContextState & {
  readonly group?: {
    readonly architecture?: RepoGroupContextDoc;
    readonly discoveries?: RepoGroupContextDoc & {
      readonly entries: readonly RepoGroupContextEntry[];
    };
  };
} {
  const architecture =
    !requested || requested === "architecture"
      ? groupDoc(db, projectId, "architecture")
      : undefined;
  const doc =
    !requested || requested === "discoveries" ? groupDoc(db, projectId, "discoveries") : undefined;
  if (!architecture && !doc) return local;
  const discoveries = doc && {
    ...doc,
    entries: db
      .prepareRead(`SELECT id, repo_group_id repoGroupId, doc_name docName, author_role authorRole,
        source_project_id sourceProjectId,source_thread_id sourceThreadId,title,body,status,version_added versionAdded,created_at createdAt
        FROM repo_group_context_entries WHERE repo_group_id=? AND doc_name='discoveries' AND status='active'
        ORDER BY version_added,created_at,id`)
      .all(doc.repoGroupId) as RepoGroupContextEntry[],
  };
  return {
    ...local,
    group: { ...(architecture ? { architecture } : {}), ...(discoveries ? { discoveries } : {}) },
  };
}

function sectionText(s: SharedContextSection) {
  return [s.heading ? `#### ${s.heading}` : "", s.body].filter(Boolean).join("\n");
}

export function withGroupPrompt(
  db: DbReader,
  projectId: string,
  local: SharedContextPromptSummary,
): SharedContextPromptSummary {
  const offset = groupContextOffset(db, projectId);
  if (!offset) return local;
  // 書き換え後に追記された decisions は、従来通り差分を送る。
  const previous = db
    .prepareRead(`SELECT json_extract(payload_json,'$.overallVersion') AS v
      FROM event_log WHERE event_type='SharedContextEntryAppended' AND project_id=? AND seq<=?
      ORDER BY seq DESC LIMIT 1`)
    .get(projectId, offset) as { v: number } | undefined;
  const summary = {
    ...local,
    version: offset + local.version,
    lastRewriteVersion: offset + Math.max(local.lastRewriteVersion, previous?.v ?? 0),
  };
  const doc = groupDoc(db, projectId, "architecture");
  if (!doc?.sections.length) return summary;
  const own = db
    .prepareRead(
      "SELECT sections_json FROM shared_context_docs WHERE project_id=? AND doc_name='architecture'",
    )
    .get(projectId) as { sections_json: string } | undefined;
  const used = own
    ? parseSharedContextSections(own.sections_json).reduce(
        (n, s) => n + sectionText(s).length + 1,
        0,
      )
    : 0;
  const remaining = Math.max(0, DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET - used);
  const text = doc.sections.map(sectionText).join("\n");
  const clipped = text.length > remaining;
  const body = clipped
    ? remaining
      ? `${text.slice(0, remaining - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`
      : ""
    : text;
  return {
    ...summary,
    architectureSections: local.architectureSections + doc.sections.length,
    snapshotText: [
      local.snapshotText,
      `### Group architecture v${doc.version}`,
      body,
      clipped ? '(… call read_shared_context({ docName: "architecture" }) for full text)' : null,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

export function readGroupState(db: DbReader) {
  // 自動命名や出所不明の既存名は、明示的な改名と区別する。
  const groupLedger: Record<string, { confirmedTitle?: string; closeGroupId?: string }> = {};
  for (const row of db
    .prepareRead(`SELECT project_id, event_type, payload_json FROM event_log
    WHERE event_type IN ('GroupProjectCloseProposed','LibraryItemChanged','ProjectClosed','ProjectGroupAssigned') ORDER BY seq`)
    .all() as { project_id: string; event_type: string; payload_json: string }[]) {
    if (row.event_type === "ProjectClosed" || row.event_type === "ProjectGroupAssigned") {
      delete groupLedger[row.project_id]?.closeGroupId;
      continue;
    }
    const value = JSON.parse(row.payload_json);
    if (row.event_type === "GroupProjectCloseProposed")
      groupLedger[value.projectId] = {
        ...groupLedger[value.projectId],
        closeGroupId: value.repoGroupId,
      };
    else if (value.target?.kind === "project") {
      if (value.library.status !== "active") delete groupLedger[row.project_id]?.closeGroupId;
      if (value.operation === "rename")
        groupLedger[row.project_id] = {
          ...groupLedger[row.project_id],
          confirmedTitle: value.name,
        };
    }
  }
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
      `SELECT id,dispatch_id dispatchId,project_id projectId,coordinator_thread_id coordinatorThreadId,wire_body_sha256 wireBodySha256,created_at createdAt,delivered_turn_id deliveredTurnId,origin_kind originKind,origin_message_id originMessageId,
        COALESCE(hold_status,'ready') holdStatus, after_intake_ids_json dependencies,
        COALESCE(release_gate,'landed') releaseGate, settled_outcome settledOutcome, settled_at settledAt FROM project_intakes`,
    )
    .all() as (Omit<ProjectIntakeReceipt, "afterIntakeIds"> & { dependencies: string | null })[]) {
    const { dependencies, ...row } = i;
    const afterIntakeIds: unknown = JSON.parse(dependencies ?? "[]");
    if (
      !Array.isArray(afterIntakeIds) ||
      !afterIntakeIds.every((id) => typeof id === "string" && id.length > 0) ||
      (row.holdStatus === "held" && !afterIntakeIds.length)
    )
      throw new Error("INVALID_INTAKE_DEPENDENCIES");
    projectIntakeReceipts[JSON.stringify([i.projectId, i.dispatchId])] = { ...row, afterIntakeIds };
  }
  const groupDispatchReceipts: Record<string, RecordedGroupDispatch> = {};
  for (const row of db
    .prepareRead(
      "SELECT event_version,payload_json FROM event_log WHERE project_id='@global' AND event_type='RepoGroupDispatchAccepted' ORDER BY seq",
    )
    .all() as { event_version: number; payload_json: string }[]) {
    const payload: { receipt: RecordedGroupDispatch } = JSON.parse(row.payload_json);
    const { receipt } = row.event_version === 1 ? upcastGroupDispatchV1(payload) : payload;
    groupDispatchReceipts[receipt.dispatchId] = receipt;
  }
  return {
    groupLedger,
    repoGroups,
    repoGroupRepositories,
    repoGroupContextDocs,
    repoGroupContextEntries,
    projectIntakeReceipts,
    groupDispatchReceipts,
  };
}

// command_receipts の targetKey は既存の Arena 操作と同様に確定イベントから復元する。
export function readManualIntakeTarget(
  db: import("better-sqlite3").Database,
  commandId: string,
  resultSeq: number,
  type: "ReleaseProjectIntake" | "CancelProjectIntakeReservation",
) {
  return db
    .prepare(
      `SELECT project_id projectId, aggregate_id intakeId, json_extract(payload_json, '$.dispatchId') dispatchId
     FROM event_log WHERE command_id=? AND seq<=? AND event_type=?
       AND json_extract(payload_json, '$.actor')='user' ORDER BY seq DESC LIMIT 1`,
    )
    .get(
      commandId,
      resultSeq,
      type === "ReleaseProjectIntake"
        ? "ProjectIntakeReleased"
        : "ProjectIntakeReservationCancelled",
    ) as { projectId: string; intakeId: string; dispatchId: string } | undefined;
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
      "SELECT id,body_text body FROM project_intakes WHERE project_id=? AND coordinator_thread_id=? AND delivered_turn_id IS NULL AND COALESCE(hold_status,'ready') IN ('ready','released') ORDER BY created_at,id",
    )
    .iterate(projectId, threadId) as Iterable<{ id: string; body: string }>) {
    size += body.length + (size ? 2 : 0);
    if (size > MAX_PROJECT_INTAKE_TEXT_LENGTH) break;
    bodies.set(id, body);
  }
  return bodies;
}
