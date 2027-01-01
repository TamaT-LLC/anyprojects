import {
  CHAT_SCOPE,
  type CircuitBreakerState,
  type DomainEvent,
  type EngineCircuitStatus,
  type EngineId,
  isHidden,
  type ModelFamily,
  type Project,
  type ProjectRepository,
  projectRootConflict,
  type RecordToolCallCompletedCommand,
  type SharedContextState,
  type TaskItem,
  type Thread,
  type ThreadStatus,
  type ToolCallItem,
  type TrustLevel,
  type Turn,
  type TurnExecutionRoute,
  type TurnStatus,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { emitInvalidateDecision, findPendingDecisionBySourceRef } from "../evidence.js";
import { isTurnActive } from "../turn-status.js";
import { getStateIndex } from "./state-index.js";
import {
  type DecisionContext,
  ENGINE_PRIORITY_ORDER,
  MAX_SPAWN_DEDUP_KEYS,
  type OrchestratorState,
  type SpawnDedupEntry,
} from "./types.js";

/** 未指定は既定、null は Git なし。明示された ID を別の接続先に読み替えない。 */
export function selectRepository(
  state: OrchestratorState,
  projectId: string,
  repoId?: string | null,
): ProjectRepository | undefined {
  if (repoId === null) return undefined;
  if (repoId === undefined) {
    return findPrimaryRepo(state, projectId);
  }
  const repo = typeof repoId === "string" ? state.repositories[repoId] : undefined;
  if (!repo || repo.projectId !== projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      "Repository is not connected to this project. Reconnect it before continuing.",
    );
  }
  return repo;
}

export function selectGitRepository(
  state: OrchestratorState,
  projectId: string,
  repoId?: string | null,
) {
  const repo = selectRepository(state, projectId, repoId);
  if (repo?.kind === "folder")
    throw new OrchestratorError(
      "INVALID_STATE",
      "Local folders have no Git worktree. Choose a Git repository for this operation.",
    );
  return repo;
}

export function selectArenaRepository(
  state: OrchestratorState,
  projectId: string,
  requested: string | null | undefined,
  source?: string | null,
) {
  if (requested !== undefined) return selectGitRepository(state, projectId, requested);
  if (source != null) {
    const repo = state.repositories[source];
    if (!repo || repo.projectId !== projectId)
      throw new OrchestratorError(
        "INVALID_STATE",
        "Source repository is not connected to this project.",
      );
    if (repo.kind !== "folder") return repo;
  }
  const primary = findPrimaryRepo(state, projectId);
  if (primary && primary.kind !== "folder") return primary;
  return Object.values(state.repositories).find(
    (r) => r.projectId === projectId && r.kind !== "folder",
  );
}

export function threadRepository(state: OrchestratorState, thread: Thread) {
  return selectRepository(state, thread.projectId, thread.repoId);
}

export function sameCheckout(
  previous: ProjectRepository,
  current: Pick<ProjectRepository, "projectId" | "rootPath" | "checkoutIdentity">,
) {
  return (
    previous.projectId === current.projectId &&
    previous.rootPath === current.rootPath &&
    !!previous.checkoutIdentity &&
    previous.checkoutIdentity === current.checkoutIdentity
  );
}

export function validateRepository(state: OrchestratorState, repo: ProjectRepository) {
  for (const id of getStateIndex(state).repoIdsByProject.get(repo.projectId) ?? []) {
    const existing = state.repositories[id];
    const conflict = existing && projectRootConflict(repo, existing);
    if (conflict) throw new OrchestratorError("ALREADY_EXISTS", conflict);
  }
  const previous = state.detachedRepositories[repo.id];
  if (
    typeof repo.id !== "string" ||
    !repo.id.trim() ||
    state.repositories[repo.id] ||
    (previous && !sameCheckout(previous, repo))
  ) {
    throw new OrchestratorError("ALREADY_EXISTS", "Repository ID is already in use");
  }
  if (
    !repo.rootPath.trim() ||
    (repo.kind === "folder" ? repo.defaultBaseBranch !== "" : !repo.defaultBaseBranch.trim())
  ) {
    throw new OrchestratorError("INVALID_STATE", "Repository path and base branch are required");
  }
}

/** 終了イベントは切断後でも元の作業先に記録する。 */
export function turnRepositoryId(
  state: OrchestratorState,
  command: {
    readonly projectId: string;
    readonly threadId: string;
    readonly repoId?: string | null;
  },
) {
  if (command.repoId !== undefined) return command.repoId;
  const pinned = state.threads[command.threadId]?.repoId;
  return pinned === undefined ? (selectRepository(state, command.projectId)?.id ?? null) : pinned;
}

export const ALLOWED_TURN_TRANSITIONS: Readonly<Record<TurnStatus, readonly TurnStatus[]>> = {
  requested: ["dispatched", "failed", "interrupted"],
  dispatched: ["streaming", "completed", "failed", "interrupted"],
  streaming: ["completed", "failed", "interrupted"],
  completed: [],
  failed: [],
  interrupted: [],
};

export function canTransitionTurn(from: TurnStatus, to: TurnStatus): boolean {
  return ALLOWED_TURN_TRANSITIONS[from].includes(to);
}

/**
 * Returns true when a thread's durable messages/toolCalls should be omitted from
 * in-memory `OrchestratorState` (archived workers, archived/trashed threads, or
 * threads inside archived/trashed projects). SQLite remains authoritative for
 * snapshot & on-demand thread history reads.
 */
export function isThreadHistoryPruned(
  thread: Thread | undefined,
  projects: Readonly<Record<string, Project>>,
): boolean {
  if (!thread) {
    return false;
  }
  if (thread.status === "archived" || isHidden(thread)) {
    return true;
  }
  if (thread.projectId !== CHAT_SCOPE && isHidden(projects[thread.projectId])) {
    return true;
  }
  return false;
}

function hasOwnEntries(record: Readonly<Record<string, unknown>>): boolean {
  for (const _ in record) {
    return true;
  }
  return false;
}

export function pruneSpawnDedupKeys(
  record: Readonly<Record<string, SpawnDedupEntry>>,
  shouldDelete: (key: string, entry: SpawnDedupEntry) => boolean,
): Readonly<Record<string, SpawnDedupEntry>> {
  if (!hasOwnEntries(record)) {
    return record;
  }
  let next: Record<string, SpawnDedupEntry> | null = null;
  for (const key in record) {
    const entry = record[key];
    if (!entry || !shouldDelete(key, entry)) {
      continue;
    }
    if (!next) {
      next = { ...record };
    }
    delete next[key];
  }
  return next ?? record;
}

function parseSpawnDedupTurnId(key: string): string | null {
  const firstSep = key.indexOf("::");
  if (firstSep === -1) {
    return null;
  }
  const secondSep = key.indexOf("::", firstSep + 2);
  if (secondSep === -1) {
    return null;
  }
  return key.slice(firstSep + 2, secondSep);
}

export function recordSpawnDedupKeyBounded(
  state: Pick<OrchestratorState, "spawnDedupKeys" | "threads" | "projects" | "turns">,
  dedupKey: string,
  entry: SpawnDedupEntry,
): Readonly<Record<string, SpawnDedupEntry>> {
  let keys = Object.keys(state.spawnDedupKeys);
  let base: Readonly<Record<string, SpawnDedupEntry>> = state.spawnDedupKeys;
  if (keys.length >= MAX_SPAWN_DEDUP_KEYS) {
    base = pruneSpawnDedupKeys(base, (key, existing) => {
      const worker = state.threads[existing.workerThreadId];
      if (!worker || isThreadHistoryPruned(worker, state.projects)) {
        return true;
      }
      const turnId = parseSpawnDedupTurnId(key);
      if (turnId) {
        const turn = state.turns[turnId];
        if (turn && !isTurnActive(turn.status)) {
          return true;
        }
      }
      return false;
    });
    keys = Object.keys(base);
  }
  const next: Record<string, SpawnDedupEntry> = {};
  const dropCount = Math.max(0, keys.length - (MAX_SPAWN_DEDUP_KEYS - 1));
  for (let i = dropCount; i < keys.length; i += 1) {
    const k = keys[i];
    if (k !== undefined && k !== dedupKey) {
      const existing = base[k];
      if (existing) {
        next[k] = existing;
      }
    }
  }
  next[dedupKey] = entry;
  return next;
}

export function orderedCandidateIds(
  record: Readonly<Record<string, unknown>>,
  ids: ReadonlySet<string>,
): Iterable<string> {
  if (ids.size <= 1) {
    return ids;
  }
  const ordered: string[] = [];
  for (const id in record) {
    if (ids.has(id)) {
      ordered.push(id);
    }
  }
  return ordered;
}

export function hasThreadStartedExecution(
  state: Pick<OrchestratorState, "threads" | "turns">,
  threadId: string,
): boolean {
  const thread = state.threads[threadId];
  if (!thread || thread.status === "queued" || thread.status === "awaiting_permission") {
    return false;
  }
  if ("projects" in state) {
    return getStateIndex(state as OrchestratorState).threadIdsWithTurns.has(threadId);
  }
  for (const turnId in state.turns) {
    if (state.turns[turnId]?.threadId === threadId) {
      return true;
    }
  }
  return false;
}

export function assertTurnTransition(turn: Turn, to: TurnStatus): void {
  if (!canTransitionTurn(turn.status, to)) {
    throw new OrchestratorError(
      "INVALID_TURN_TRANSITION",
      `Illegal turn transition for ${turn.id}: ${turn.status} -> ${to}`,
    );
  }
}

export function createEmptySharedContextState(): SharedContextState {
  return {
    docs: {},
    entries: [],
    proposals: [],
    curationProposals: [],
    latestAppliedCuration: null,
    lastRewriteVersion: 0,
    overallVersion: 0,
  };
}

export interface SpawnDedupIntent {
  readonly repoId?: string | null;
  readonly role?: string;
  readonly workClass?: string;
  readonly workClassReason?: string | null;
  readonly targetPaths?: readonly string[];
  readonly profileId?: string | null;
  readonly baseBranch?: string | null;
  readonly reviewOfThreadId?: string | null;
  readonly retryOfThreadId?: string | null;
}

export function buildNormalizedSpawnIntentKey(intent: SpawnDedupIntent): string {
  const normalizedPaths = Array.from(
    new Set(
      (intent.targetPaths ?? [])
        .map((p) =>
          p
            .trim()
            .replaceAll("\\", "/")
            .replace(/^(?:\.\/)+/, ""),
        )
        .filter((p) => p.length > 0),
    ),
  ).sort();
  return JSON.stringify({
    repoId: intent.repoId,
    role: intent.role ?? "implement",
    workClass: intent.workClass ?? "standard",
    workClassReason: intent.workClassReason?.trim() || null,
    targetPaths: normalizedPaths,
    profileId: intent.profileId?.trim() || null,
    baseBranch: intent.baseBranch?.trim() || null,
    reviewOfThreadId: intent.reviewOfThreadId?.trim() || null,
    retryOfThreadId: intent.retryOfThreadId?.trim() || null,
  });
}

export function buildSpawnDedupKey(
  projectId: string,
  coordinatorTurnId: string,
  taskTitle: string,
  promptHash: string,
  intentKey?: string,
): string {
  const base = `${projectId}::${coordinatorTurnId}::${taskTitle}::${promptHash}`;
  return intentKey ? `${base}::${intentKey}` : base;
}

export function getEngineCircuitStatus(
  circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>,
  engine: EngineId,
): EngineCircuitStatus {
  return (
    circuits[engine] ?? {
      engine,
      state: "closed",
      consecutiveQuotaErrors: 0,
      openedAt: null,
      cooldownUntil: null,
      lastError: null,
    }
  );
}

export function effectiveCircuitState(
  circuit: EngineCircuitStatus | undefined,
  now?: number,
): CircuitBreakerState {
  if (!circuit) {
    return "closed";
  }
  if (
    circuit.state === "open" &&
    now !== undefined &&
    circuit.cooldownUntil !== null &&
    now >= circuit.cooldownUntil
  ) {
    return "half_open";
  }
  return circuit.state;
}

export function canDispatchEngine(
  circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>,
  engine: EngineId,
  now?: number,
): boolean {
  return effectiveCircuitState(circuits[engine], now) !== "open";
}

/**
 * Selects the first healthy (`state === "closed"`) fallback engine strictly different
 * from `failedEngine`. Never returns `failedEngine` or any non-closed engine.
 * Returns `null` when all fallback engines are non-closed (forcing human escalation).
 */
export function selectHealthyFallbackEngine(
  circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>,
  failedEngine: EngineId,
  order: readonly EngineId[] = ENGINE_PRIORITY_ORDER,
): EngineId | null {
  for (const candidate of order) {
    if (candidate === failedEngine) {
      continue;
    }
    const status = circuits[candidate];
    const circuitState = status?.state ?? "closed";
    if (circuitState === "closed") {
      return candidate;
    }
  }
  return null;
}

export function getSharedContext(state: OrchestratorState, projectId: string): SharedContextState {
  return state.sharedContextByProject[projectId] ?? createEmptySharedContextState();
}

export function findPrimaryCoordinatorThread(
  state: OrchestratorState,
  projectId: string,
): Thread | undefined {
  const tid = getStateIndex(state).coordinatorThreadIdByProject.get(projectId);
  return tid !== undefined ? state.threads[tid] : undefined;
}

export function findPrimaryRepo(
  state: OrchestratorState,
  projectId: string,
): ProjectRepository | undefined {
  const repoId = getStateIndex(state).primaryRepoIdByProject.get(projectId);
  return repoId !== undefined ? state.repositories[repoId] : undefined;
}

export function findAssignedTask(
  state: OrchestratorState,
  projectId: string,
  assignedThreadId: string,
): TaskItem | undefined {
  const ids = getStateIndex(state).taskIdsByAssignedThread.get(assignedThreadId);
  if (!ids || ids.size === 0) {
    return undefined;
  }
  for (const id of orderedCandidateIds(state.tasks, ids)) {
    const task = state.tasks[id];
    if (task && task.projectId === projectId && task.assignedThreadId === assignedThreadId) {
      return task;
    }
  }
  return undefined;
}

export function hasActiveWriterOnFolder(
  state: OrchestratorState,
  repoId: string,
  excludeThreadId?: string,
): boolean {
  const folder = state.repositories[repoId];
  if (folder?.kind !== "folder") return false;
  const index = getStateIndex(state);
  for (const id of index.threadIdsByProject.get(folder.projectId) ?? []) {
    const thread = state.threads[id];
    if (
      !thread ||
      id === excludeThreadId ||
      thread.role !== "worker" ||
      thread.readOnly ||
      (thread.repoId !== repoId && !thread.additionalWriteRepoIds?.includes(repoId)) ||
      thread.status === "archived" ||
      isHidden(thread)
    )
      continue;
    if (
      thread.status === "running" ||
      thread.status === "awaiting_permission" ||
      index.activeTurnIdsByThread.get(id)?.size ||
      index.pendingPermissionsByThread.get(id)?.size ||
      index.pendingElicitationsByThread.get(id)?.size
    )
      return true;
  }
  return false;
}

export function folderWriterBusy(state: OrchestratorState, thread: Thread): boolean {
  return (
    thread.role === "worker" &&
    !thread.readOnly &&
    !!thread.repoId &&
    hasActiveWriterOnFolder(state, thread.repoId, thread.id)
  );
}

export function assertFolderWriterAvailable(state: OrchestratorState, thread: Thread) {
  if (folderWriterBusy(state, thread))
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Another worker is currently editing this local folder. Wait for it to finish before starting another edit turn.",
    );
}

// 稼働状態は TurnRequested 前の予約も含む。枠をまだ取得していない待ち行列は除く。
export function countGroupWorkers(
  state: OrchestratorState,
  groupId: string,
  excludeThreadId?: string,
  includeQueued = false,
) {
  let used = 0;
  for (const p of Object.values(state.projects))
    if (p.repoGroupId === groupId) {
      used += occupiedSlots(state, p.id, excludeThreadId);
      if (includeQueued) {
        const index = getStateIndex(state);
        for (const id of index.threadIdsByProject.get(p.id) ?? []) {
          const t = state.threads[id];
          if (
            t?.role === "worker" &&
            t.status === "queued" &&
            id !== excludeThreadId &&
            !index.activeTurnIdsByThread.get(id)?.size
          )
            used++;
        }
      }
    }
  return used;
}
// Project の残り枠がグループの空き枠を超えないように使用枠へ換算する。
export function countRunningWorkers(
  state: OrchestratorState,
  projectId: string,
  excludeThreadId?: string,
) {
  const p = state.projects[projectId];
  const g = p?.repoGroupId ? state.repoGroups[p.repoGroupId] : undefined;
  const own = occupiedSlots(state, projectId, excludeThreadId);
  if (!g || !p) return own;
  return Math.max(
    own,
    p.maxConcurrentWorkers -
      g.maxConcurrentWorkers +
      countGroupWorkers(state, g.id, excludeThreadId),
  );
}
function occupiedSlots(
  state: OrchestratorState,
  projectId: string,
  excludeThreadId?: string,
): number {
  const index = getStateIndex(state);
  const runningSet = index.runningStatusWorkersByProject.get(projectId);
  let count = 0;
  if (runningSet) {
    for (const tid of runningSet) {
      if (tid !== excludeThreadId) {
        count += 1;
      }
    }
  }
  for (const [tid, turnIds] of index.activeTurnIdsByThread) {
    if (turnIds.size === 0 || tid === excludeThreadId || runningSet?.has(tid)) {
      continue;
    }
    const thread = state.threads[tid];
    if (thread && thread.projectId === projectId && thread.role === "worker") {
      count += 1;
    }
  }
  return count;
}

export function hasWorkerCapacityForFailover(
  state: OrchestratorState,
  projectId: string,
  threadId: string,
  replacingActiveTurn: boolean,
): boolean {
  const project = state.projects[projectId];
  const thread = state.threads[threadId];
  if (!project || !thread) {
    return false;
  }
  if (thread.role !== "worker") {
    return true;
  }
  // 即時の自動切り替えと保留していた引き継ぎで同じ書き込み制約を使う。
  if (folderWriterBusy(state, thread)) return false;
  const runningCount = countRunningWorkers(state, projectId);
  const occupiesWorkerSlot =
    thread.status === "running" || findActiveTurnForThread(state, threadId) !== undefined;
  if (replacingActiveTurn && occupiesWorkerSlot) {
    return runningCount <= project.maxConcurrentWorkers;
  }
  return runningCount < project.maxConcurrentWorkers;
}

export function isAutonomousTrigger(triggerKind: Turn["triggerKind"]): boolean {
  return triggerKind === "inbox" || triggerKind === "subscription";
}

export function getNextOrdinal(state: OrchestratorState, threadId: string, offset = 0): number {
  return (state.nextOrdinalByThread[threadId] ?? 0) + offset;
}

export function getNextTurnOrdinal(state: OrchestratorState, threadId: string): number {
  return (getStateIndex(state).maxTurnOrdinalByThread.get(threadId) ?? 0) + 1;
}

export function findActiveTurnForThread(
  state: OrchestratorState,
  threadId: string,
): Turn | undefined {
  const activeIds = getStateIndex(state).activeTurnIdsByThread.get(threadId);
  if (!activeIds || activeIds.size === 0) {
    return undefined;
  }
  for (const id of activeIds) {
    const turn = state.turns[id];
    if (turn && isTurnActive(turn.status)) {
      return turn;
    }
  }
  return undefined;
}

export function hasOtherActiveTurnForThread(
  state: OrchestratorState,
  threadId: string,
  endingTurnId?: string,
): boolean {
  const activeIds = getStateIndex(state).activeTurnIdsByThread.get(threadId);
  if (!activeIds || activeIds.size === 0) {
    return false;
  }
  for (const id of activeIds) {
    if (id !== endingTurnId) {
      const turn = state.turns[id];
      if (turn && isTurnActive(turn.status)) {
        return true;
      }
    }
  }
  return false;
}

function hasOtherPendingPermissions(
  state: OrchestratorState,
  threadId: string,
  excludePermissionIds: ReadonlySet<string>,
): boolean {
  const pendingIds = getStateIndex(state).pendingPermissionsByThread.get(threadId);
  if (!pendingIds || pendingIds.size === 0) {
    return false;
  }
  for (const id of pendingIds) {
    if (!excludePermissionIds.has(id)) {
      return true;
    }
  }
  return false;
}

export function deriveRestoredThreadStatusAfterPermission(
  state: OrchestratorState,
  threadId: string,
  excludePermissionIds: ReadonlySet<string>,
): ThreadStatus | null {
  if (hasOtherPendingPermissions(state, threadId, excludePermissionIds)) {
    return null;
  }
  const thread = state.threads[threadId];
  if (
    !thread ||
    thread.status === "archived" ||
    thread.status === "completed" ||
    thread.status === "failed" ||
    thread.status === "blocked" ||
    thread.status === "needs_input"
  ) {
    return null;
  }
  if (findActiveTurnForThread(state, threadId)) {
    return "running";
  }
  if (thread.status === "awaiting_permission") {
    return "idle";
  }
  return null;
}

export function makeToolCallCompletedEvent(
  ctx: DecisionContext,
  projectId: string,
  tc: ToolCallItem,
  result: Pick<
    RecordToolCallCompletedCommand,
    | "status"
    | "failureAttribution"
    | "outputSummary"
    | "outputBlobSha256"
    | "toolName"
    | "toolKind"
    | "inputSummary"
  >,
): DomainEvent {
  return {
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "turn",
    aggregateId: tc.turnId,
    eventType: "ToolCallCompleted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      toolCallId: tc.id,
      threadId: tc.threadId,
      turnId: tc.turnId,
      status: result.status,
      failureAttribution: result.failureAttribution ?? null,
      outputSummary: result.outputSummary ?? null,
      outputBlobSha256: result.outputBlobSha256 ?? null,
      ...(result.toolName !== undefined ? { toolName: result.toolName } : {}),
      ...(result.toolKind !== undefined ? { toolKind: result.toolKind } : {}),
      ...(result.inputSummary !== undefined ? { inputSummary: result.inputSummary } : {}),
    },
  };
}

export function closeRunningToolCallsForTurn(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  turnId: string,
  status: "failed" | "cancelled",
  events: DomainEvent[],
): void {
  const ids = getStateIndex(state).runningToolCallsByTurn.get(turnId);
  if (!ids) return;
  for (const id of ids) {
    const tc = state.toolCalls[id];
    if (tc?.turnId === turnId && tc.status === "running") {
      events.push(
        makeToolCallCompletedEvent(ctx, projectId, tc, {
          status,
          failureAttribution: ctx.toolDenials?.get(tc.id) ?? null,
          outputBlobSha256: tc.outputBlobSha256,
        }),
      );
    }
  }
}

export function cancelPendingElicitationsForTurn(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  turnId: string,
  reason: string,
  events: DomainEvent[],
): void {
  const pendingElicitIds = getStateIndex(state).pendingElicitationsByTurn.get(turnId);
  if (!pendingElicitIds || pendingElicitIds.size === 0) {
    return;
  }
  for (const elicitId of orderedCandidateIds(state.elicitations, pendingElicitIds)) {
    const elicitation = state.elicitations[elicitId];
    if (elicitation && elicitation.turnId === turnId && elicitation.status === "pending") {
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turnId,
        eventType: "ElicitationCancelled",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          elicitationId: elicitation.id,
          threadId: elicitation.threadId,
          turnId: elicitation.turnId,
          resolvedAt: ctx.now,
        },
      });
      const pendingDec = findPendingDecisionBySourceRef(state, "question", elicitation.id);
      if (pendingDec && pendingDec.reason === "elicitation") {
        emitInvalidateDecision(ctx, pendingDec, "expired", reason, events);
      }
    }
  }
}

export function resolveFailoverTrustLevelFromTurns(
  turns: Readonly<Record<string, Turn>>,
  threadId: string,
  activeTurnIds?: ReadonlySet<string>,
  preferredTurnId?: string | null,
): TrustLevel {
  if (preferredTurnId) {
    const preferredTurn = turns[preferredTurnId];
    if (preferredTurn && preferredTurn.threadId === threadId) {
      return preferredTurn.trustLevel;
    }
  }
  if (activeTurnIds && activeTurnIds.size > 0) {
    for (const id of activeTurnIds) {
      const turn = turns[id];
      if (turn && isTurnActive(turn.status)) {
        return turn.trustLevel;
      }
    }
  }
  let latestTurn: Turn | undefined;
  for (const turnId in turns) {
    const turn = turns[turnId];
    if (!turn || turn.threadId !== threadId) {
      continue;
    }
    if (!activeTurnIds && isTurnActive(turn.status)) {
      return turn.trustLevel;
    }
    if (!latestTurn || turn.startedAt >= latestTurn.startedAt) {
      latestTurn = turn;
    }
  }
  return latestTurn?.trustLevel ?? "trusted";
}

export function resolveFailoverTrustLevel(
  state: OrchestratorState,
  threadId: string,
  preferredTurnId?: string | null,
): TrustLevel {
  return resolveFailoverTrustLevelFromTurns(
    state.turns,
    threadId,
    getStateIndex(state).activeTurnIdsByThread.get(threadId),
    preferredTurnId,
  );
}

/** スレッドの現在の設定で起動した場合の経路。 */
export function executionRouteOf(
  thread: Pick<Thread, "preferredEngine" | "preferredModel" | "preferredEffort">,
): TurnExecutionRoute {
  return {
    executionEngine: thread.preferredEngine,
    executionModel: thread.preferredModel,
    executionEffort: thread.preferredEffort,
  };
}

export function mergeModelFamilies(
  existing: readonly ModelFamily[] | undefined,
  ...additions: readonly (ModelFamily | null | undefined)[]
): ModelFamily[] {
  const seen = new Set<ModelFamily>(existing ?? []);
  for (const family of additions) {
    if (family) {
      seen.add(family);
    }
  }
  return Array.from(seen);
}

export function makeThreadStatusEvent(
  ctx: DecisionContext,
  projectId: string,
  threadId: string,
  status: ThreadStatus,
): DomainEvent {
  return {
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: threadId,
    eventType: "ThreadStatusChanged",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { threadId, status },
  };
}

export function isChatId(value: string): boolean {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}
