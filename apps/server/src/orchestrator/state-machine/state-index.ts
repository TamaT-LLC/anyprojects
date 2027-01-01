import { isHidden, type Thread } from "@anyprojects/contracts";
import { isTurnActive } from "../turn-status.js";
import type { OrchestratorState } from "./types.js";

const checkpointPrefix = "refs/anyprojects/checkpoints/";
type CheckpointState = Pick<OrchestratorState, "threads" | "projects">;

// 読取専用でも、切り離した Worktree には分岐元の未採用の変更が含まれ得る。
export function canCarryWorkerChanges(thread: Thread) {
  return thread.role === "worker" && (!thread.readOnly || thread.requiresDetachedWorktree === true);
}

// アーカイブ済みの親も参照元になり得る。所有者が不明な場合も照合に残す。
export function writableCheckpointRef(state: CheckpointState, ref: string | null | undefined) {
  if (!ref?.startsWith(checkpointPrefix)) return;
  const end = ref.indexOf("/", checkpointPrefix.length);
  const ownerId = end < 0 ? "" : ref.slice(checkpointPrefix.length, end);
  const owner = Object.hasOwn(state.threads, ownerId) ? state.threads[ownerId] : undefined;
  if (owner && !canCarryWorkerChanges(owner)) return;
  return ref;
}

export function retainedCheckpointRef(state: CheckpointState, thread: Thread | undefined) {
  if (!thread || !canCarryWorkerChanges(thread) || thread.status === "archived" || isHidden(thread))
    return;
  return writableCheckpointRef(state, thread.latestCheckpointRef);
}

// 参照を保持する読取専用 Worker 自身は競合の当事者にしない。
export function activeWorkerCheckpointRef(state: CheckpointState, thread: Thread | undefined) {
  return thread?.readOnly ? undefined : retainedCheckpointRef(state, thread);
}

export function retainedCheckpointRefs(state: CheckpointState) {
  const refs = new Set<string>();
  for (const id in state.threads) {
    const thread = state.threads[id];
    if (!thread || isHidden(state.projects[thread.projectId])) continue;
    const ref = retainedCheckpointRef(state, thread);
    if (ref) refs.add(ref);
  }
  return refs;
}

export interface OrchestratorStateIndex {
  readonly activeTurnIdsByThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly maxTurnOrdinalByThread: ReadonlyMap<string, number>;
  readonly threadIdsWithTurns: ReadonlySet<string>;
  readonly runningStatusWorkersByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly coordinatorThreadIdByProject: ReadonlyMap<string, string>;
  readonly coordinatorThreadIdsByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly threadIdsByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly repoIdsByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly detachedRepoIdsByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly primaryRepoIdByProject: ReadonlyMap<string, string>;
  readonly pendingPermissionsByThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pendingPermissionsByTurn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pendingElicitationsByThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pendingElicitationsByTurn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly intakeKeysByProject: ReadonlyMap<string, ReadonlySet<string>>;
  readonly assistantRepliesByTurn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly streamingMessagesByTurn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly runningToolCallsByTurn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pendingInboxByThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly deliveredInboxByTurn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly btwChipsByWorker: ReadonlyMap<string, ReadonlySet<string>>;
  readonly taskIdsByAssignedThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pendingFailoversByThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly arenaIdByProjectDedupKey: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly reviewThreadsByTarget: ReadonlyMap<string, ReadonlySet<string>>;
}

export type StateIndex = OrchestratorStateIndex;

export const stateIndexCache = new WeakMap<OrchestratorState, StateIndex>();

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function createEmptyStateIndex(): StateIndex {
  return {
    activeTurnIdsByThread: new Map(),
    maxTurnOrdinalByThread: new Map(),
    threadIdsWithTurns: new Set(),
    runningStatusWorkersByProject: new Map(),
    coordinatorThreadIdByProject: new Map(),
    coordinatorThreadIdsByProject: new Map(),
    threadIdsByProject: new Map(),
    repoIdsByProject: new Map(),
    detachedRepoIdsByProject: new Map(),
    primaryRepoIdByProject: new Map(),
    pendingPermissionsByThread: new Map(),
    pendingPermissionsByTurn: new Map(),
    pendingElicitationsByThread: new Map(),
    pendingElicitationsByTurn: new Map(),
    intakeKeysByProject: new Map(),
    assistantRepliesByTurn: new Map(),
    streamingMessagesByTurn: new Map(),
    runningToolCallsByTurn: new Map(),
    pendingInboxByThread: new Map(),
    deliveredInboxByTurn: new Map(),
    btwChipsByWorker: new Map(),
    taskIdsByAssignedThread: new Map(),
    pendingFailoversByThread: new Map(),
    arenaIdByProjectDedupKey: new Map(),
    reviewThreadsByTarget: new Map(),
  };
}

function buildStateIndex(state: OrchestratorState): StateIndex {
  const activeTurnIdsByThread = new Map<string, Set<string>>();
  const maxTurnOrdinalByThread = new Map<string, number>();
  const threadIdsWithTurns = new Set<string>();
  const runningStatusWorkersByProject = new Map<string, Set<string>>();
  const coordinatorThreadIdByProject = new Map<string, string>();
  const coordinatorThreadIdsByProject = new Map<string, Set<string>>();
  const threadIdsByProject = new Map<string, Set<string>>();
  const repoIdsByProject = new Map<string, Set<string>>();
  const detachedRepoIdsByProject = new Map<string, Set<string>>();
  const primaryRepoIdByProject = new Map<string, string>();
  const pendingPermissionsByThread = new Map<string, Set<string>>();
  const pendingPermissionsByTurn = new Map<string, Set<string>>();
  const pendingElicitationsByThread = new Map<string, Set<string>>();
  const pendingElicitationsByTurn = new Map<string, Set<string>>();
  const intakeKeysByProject = new Map<string, Set<string>>();
  const assistantRepliesByTurn = new Map<string, Set<string>>();
  const streamingMessagesByTurn = new Map<string, Set<string>>();
  const runningToolCallsByTurn = new Map<string, Set<string>>();
  const pendingInboxByThread = new Map<string, Set<string>>();
  const deliveredInboxByTurn = new Map<string, Set<string>>();
  const btwChipsByWorker = new Map<string, Set<string>>();
  const taskIdsByAssignedThread = new Map<string, Set<string>>();
  const pendingFailoversByThread = new Map<string, Set<string>>();
  const arenaIdByProjectDedupKey = new Map<string, Map<string, string>>();
  const reviewThreadsByTarget = new Map<string, Set<string>>();

  for (const repoId in state.repositories) {
    const repo = state.repositories[repoId];
    if (!repo) {
      continue;
    }
    addToSetMap(repoIdsByProject, repo.projectId, repo.id);
    if (repo.isPrimary && !primaryRepoIdByProject.has(repo.projectId)) {
      primaryRepoIdByProject.set(repo.projectId, repo.id);
    }
  }

  for (const repoId in state.detachedRepositories) {
    const repo = state.detachedRepositories[repoId];
    if (repo) {
      addToSetMap(detachedRepoIdsByProject, repo.projectId, repo.id);
    }
  }

  for (const threadId in state.threads) {
    const thread = state.threads[threadId];
    if (!thread) {
      continue;
    }
    addToSetMap(threadIdsByProject, thread.projectId, thread.id);
    if (thread.role === "coordinator") {
      addToSetMap(coordinatorThreadIdsByProject, thread.projectId, thread.id);
      if (!coordinatorThreadIdByProject.has(thread.projectId)) {
        coordinatorThreadIdByProject.set(thread.projectId, thread.id);
      }
    } else if (thread.role === "worker" && thread.status === "running") {
      addToSetMap(runningStatusWorkersByProject, thread.projectId, thread.id);
    }
    if (thread.routing?.slot === "review" && thread.routing.reviewOfThreadId) {
      addToSetMap(reviewThreadsByTarget, thread.routing.reviewOfThreadId, thread.id);
    }
  }

  for (const turnId in state.turns) {
    const turn = state.turns[turnId];
    if (!turn) {
      continue;
    }
    threadIdsWithTurns.add(turn.threadId);
    if (typeof turn.ordinal === "number") {
      const prev = maxTurnOrdinalByThread.get(turn.threadId) ?? 0;
      if (turn.ordinal > prev) {
        maxTurnOrdinalByThread.set(turn.threadId, turn.ordinal);
      }
    }
    if (isTurnActive(turn.status)) {
      addToSetMap(activeTurnIdsByThread, turn.threadId, turn.id);
    }
  }

  for (const [key, item] of Object.entries(state.projectIntakeReceipts ?? {}))
    addToSetMap(intakeKeysByProject, item.projectId, key);
  for (const msgId in state.messages) {
    const msg = state.messages[msgId];
    if (
      msg?.role === "assistant" &&
      msg.status === "complete" &&
      state.threads[msg.threadId]?.role === "coordinator"
    )
      addToSetMap(assistantRepliesByTurn, msg.turnId, msg.id);
    if (msg?.status === "streaming") {
      addToSetMap(streamingMessagesByTurn, msg.turnId, msg.id);
    }
  }

  for (const id in state.toolCalls) {
    const call = state.toolCalls[id];
    if (call?.status === "running") {
      addToSetMap(runningToolCallsByTurn, call.turnId, call.id);
    }
  }

  for (const permId in state.permissions) {
    const perm = state.permissions[permId];
    if (perm?.status === "pending") {
      addToSetMap(pendingPermissionsByThread, perm.threadId, perm.id);
      addToSetMap(pendingPermissionsByTurn, perm.turnId, perm.id);
    }
  }

  for (const elicitId in state.elicitations) {
    const elicit = state.elicitations[elicitId];
    if (elicit?.status === "pending") {
      addToSetMap(pendingElicitationsByThread, elicit.threadId, elicit.id);
      addToSetMap(pendingElicitationsByTurn, elicit.turnId, elicit.id);
    }
  }

  for (const itemId in state.inboxItems) {
    const item = state.inboxItems[itemId];
    if (!item) {
      continue;
    }
    if (item.status === "pending") {
      addToSetMap(pendingInboxByThread, item.threadId, item.id);
    } else if (item.status === "delivered" && item.deliveredTurnId !== null) {
      addToSetMap(deliveredInboxByTurn, item.deliveredTurnId, item.id);
    }
  }

  for (const chipId in state.btwChips) {
    const chip = state.btwChips[chipId];
    if (chip) {
      addToSetMap(btwChipsByWorker, chip.workerThreadId, chip.id);
    }
  }

  for (const taskId in state.tasks) {
    const task = state.tasks[taskId];
    if (task && task.assignedThreadId !== null) {
      addToSetMap(taskIdsByAssignedThread, task.assignedThreadId, task.id);
    }
  }

  for (const sugId in state.failoverSuggestions) {
    const sug = state.failoverSuggestions[sugId];
    if (sug?.status === "pending") {
      addToSetMap(pendingFailoversByThread, sug.threadId, sug.id);
    }
  }

  for (const arenaId in state.arenas) {
    const arena = state.arenas[arenaId];
    if (arena?.dedupKey) {
      let byDedup = arenaIdByProjectDedupKey.get(arena.projectId);
      if (!byDedup) {
        byDedup = new Map<string, string>();
        arenaIdByProjectDedupKey.set(arena.projectId, byDedup);
      }
      if (!byDedup.has(arena.dedupKey)) {
        byDedup.set(arena.dedupKey, arena.id);
      }
    }
  }

  return {
    activeTurnIdsByThread,
    maxTurnOrdinalByThread,
    threadIdsWithTurns,
    runningStatusWorkersByProject,
    coordinatorThreadIdByProject,
    coordinatorThreadIdsByProject,
    threadIdsByProject,
    repoIdsByProject,
    detachedRepoIdsByProject,
    primaryRepoIdByProject,
    pendingPermissionsByThread,
    pendingPermissionsByTurn,
    pendingElicitationsByThread,
    pendingElicitationsByTurn,
    intakeKeysByProject,
    assistantRepliesByTurn,
    streamingMessagesByTurn,
    runningToolCallsByTurn,
    pendingInboxByThread,
    deliveredInboxByTurn,
    btwChipsByWorker,
    taskIdsByAssignedThread,
    pendingFailoversByThread,
    arenaIdByProjectDedupKey,
    reviewThreadsByTarget,
  };
}

export function getStateIndex(state: OrchestratorState): StateIndex {
  let index = stateIndexCache.get(state);
  if (!index) {
    index = buildStateIndex(state);
    stateIndexCache.set(state, index);
  }
  return index;
}

/** Exposes the cached secondary index for an immutable `OrchestratorState` to runtime consumers. */
export function getOrchestratorStateIndex(state: OrchestratorState): OrchestratorStateIndex {
  return getStateIndex(state);
}

class SetMapDraft {
  private map: Map<string, ReadonlySet<string>> | null = null;
  private clonedKeys: Set<string> | null = null;

  constructor(private readonly source: ReadonlyMap<string, ReadonlySet<string>>) {}

  add(key: string, value: string): boolean {
    const curMap = this.map ?? this.source;
    const existing = curMap.get(key);
    if (existing?.has(value)) {
      return false;
    }
    if (!this.map) {
      this.map = new Map(this.source);
    }
    let nextSet: Set<string>;
    if (existing && this.clonedKeys?.has(key)) {
      nextSet = existing as Set<string>;
    } else {
      nextSet = existing ? new Set(existing) : new Set<string>();
      if (!this.clonedKeys) {
        this.clonedKeys = new Set<string>();
      }
      this.clonedKeys.add(key);
      this.map.set(key, nextSet);
    }
    nextSet.add(value);
    return true;
  }

  delete(key: string, value: string): boolean {
    const curMap = this.map ?? this.source;
    const existing = curMap.get(key);
    if (!existing?.has(value)) {
      return false;
    }
    if (!this.map) {
      this.map = new Map(this.source);
    }
    if (existing.size === 1) {
      this.map.delete(key);
      this.clonedKeys?.delete(key);
      return true;
    }
    let nextSet: Set<string>;
    if (this.clonedKeys?.has(key)) {
      nextSet = existing as Set<string>;
    } else {
      nextSet = new Set(existing);
      if (!this.clonedKeys) {
        this.clonedKeys = new Set<string>();
      }
      this.clonedKeys.add(key);
      this.map.set(key, nextSet);
    }
    nextSet.delete(value);
    return true;
  }

  get(key: string): ReadonlySet<string> | undefined {
    return (this.map ?? this.source).get(key);
  }

  canonicalizeKey(key: string, record: Readonly<Record<string, unknown>>): void {
    const curMap = this.map ?? this.source;
    const existing = curMap.get(key);
    if (!existing || existing.size <= 1) {
      return;
    }
    const ordered = new Set<string>();
    for (const id in record) {
      if (existing.has(id)) {
        ordered.add(id);
      }
    }
    if (!this.map) {
      this.map = new Map(this.source);
    }
    if (!this.clonedKeys) {
      this.clonedKeys = new Set<string>();
    }
    this.clonedKeys.add(key);
    this.map.set(key, ordered);
  }

  finish(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.map ?? this.source;
  }
}

export function isArrayIndexKey(key: string): boolean {
  if (key.length === 0 || key.length > 10) {
    return false;
  }
  const first = key.charCodeAt(0);
  if (first < 48 || first > 57) {
    return false;
  }
  if (first === 48) {
    return key.length === 1;
  }
  const num = Number(key);
  return Number.isInteger(num) && num >= 0 && num < 0xffff_ffff && String(num) === key;
}

export function createEmptyOrchestratorState(): OrchestratorState {
  const state: OrchestratorState = {
    projects: {},
    checkpointPathsByRef: {},
    repoGroups: {},
    repoGroupRepositories: {},
    repoGroupContextDocs: {},
    repoGroupContextEntries: {},
    groupDispatchReceipts: {},
    projectIntakeReceipts: {},
    repositories: {},
    detachedRepositories: {},
    threads: {},
    turns: {},
    messages: {},
    toolCalls: {},
    privilegedCommands: {},
    permissions: {},
    elicitations: {},
    worktrees: {},
    conflicts: {},
    prs: {},
    nextOrdinalByThread: {},
    workRequests: {},
    promptIntakes: {},
    tasks: {},
    sharedContextByProject: {},
    inboxItems: {},
    autonomousTurnsSinceUserByProject: {},
    autonomousPausedByProject: {},
    spawnDedupKeys: {},
    violations: {},
    btwChips: {},
    arenas: {},
    engineCircuits: {},
    failoverSuggestions: {},
    pendingHandoverByThread: {},
    subscriptions: {},
    subscriptionDedupeKeys: {},
    verificationSpecs: {},
    verificationRuns: {},
    reviewVerdicts: {},
    decisions: {},
    executionPlans: {},
    executionPlanNodes: {},
    routingOutcomes: {},
    repoBaseShaByRepoId: {},
    integrationTrains: {},
    workspaceVerificationRuns: {},
    mediaArtifacts: {},
  };
  stateIndexCache.set(state, createEmptyStateIndex());
  return state;
}

export class IndexDraft {
  private _activeTurnIdsByThread: SetMapDraft | null = null;
  private _runningStatusWorkersByProject: SetMapDraft | null = null;
  private _coordinatorThreadIdsByProject: SetMapDraft | null = null;
  private _threadIdsByProject: SetMapDraft | null = null;
  private _repoIdsByProject: SetMapDraft | null = null;
  private _detachedRepoIdsByProject: SetMapDraft | null = null;
  private _pendingPermissionsByThread: SetMapDraft | null = null;
  private _pendingPermissionsByTurn: SetMapDraft | null = null;
  private _pendingElicitationsByThread: SetMapDraft | null = null;
  private _pendingElicitationsByTurn: SetMapDraft | null = null;
  private _intakeKeysByProject: SetMapDraft | null = null;
  private _assistantRepliesByTurn: SetMapDraft | null = null;
  private _streamingMessagesByTurn: SetMapDraft | null = null;
  private _runningToolCallsByTurn: SetMapDraft | null = null;
  private _pendingInboxByThread: SetMapDraft | null = null;
  private _deliveredInboxByTurn: SetMapDraft | null = null;
  private _btwChipsByWorker: SetMapDraft | null = null;
  private _taskIdsByAssignedThread: SetMapDraft | null = null;
  private _pendingFailoversByThread: SetMapDraft | null = null;
  private _reviewThreadsByTarget: SetMapDraft | null = null;

  private maxTurnOrdinalMap: Map<string, number> | null = null;
  private threadIdsWithTurnsSet: Set<string> | null = null;
  private coordinatorMap: Map<string, string> | null = null;
  private primaryRepoMap: Map<string, string> | null = null;
  private arenaDedupMap: Map<string, ReadonlyMap<string, string>> | null = null;
  private clonedArenaDedupProjects: Set<string> | null = null;
  private dirty = false;

  constructor(private readonly prev: StateIndex) {}

  get activeTurnIdsByThread(): SetMapDraft {
    this.dirty = true;
    if (!this._activeTurnIdsByThread) {
      this._activeTurnIdsByThread = new SetMapDraft(this.prev.activeTurnIdsByThread);
    }
    return this._activeTurnIdsByThread;
  }

  get runningStatusWorkersByProject(): SetMapDraft {
    this.dirty = true;
    if (!this._runningStatusWorkersByProject) {
      this._runningStatusWorkersByProject = new SetMapDraft(
        this.prev.runningStatusWorkersByProject,
      );
    }
    return this._runningStatusWorkersByProject;
  }

  get coordinatorThreadIdsByProject(): SetMapDraft {
    this.dirty = true;
    if (!this._coordinatorThreadIdsByProject) {
      this._coordinatorThreadIdsByProject = new SetMapDraft(
        this.prev.coordinatorThreadIdsByProject,
      );
    }
    return this._coordinatorThreadIdsByProject;
  }

  getCoordinatorIdsForProject(projectId: string): ReadonlySet<string> | undefined {
    return this._coordinatorThreadIdsByProject
      ? this._coordinatorThreadIdsByProject.get(projectId)
      : this.prev.coordinatorThreadIdsByProject.get(projectId);
  }

  get threadIdsByProject(): SetMapDraft {
    this.dirty = true;
    if (!this._threadIdsByProject) {
      this._threadIdsByProject = new SetMapDraft(this.prev.threadIdsByProject);
    }
    return this._threadIdsByProject;
  }

  getThreadIdsForProject(projectId: string): ReadonlySet<string> | undefined {
    return this._threadIdsByProject
      ? this._threadIdsByProject.get(projectId)
      : this.prev.threadIdsByProject.get(projectId);
  }

  get repoIdsByProject(): SetMapDraft {
    this.dirty = true;
    if (!this._repoIdsByProject) {
      this._repoIdsByProject = new SetMapDraft(this.prev.repoIdsByProject);
    }
    return this._repoIdsByProject;
  }

  getRepoIdsForProject(projectId: string): ReadonlySet<string> | undefined {
    return this._repoIdsByProject
      ? this._repoIdsByProject.get(projectId)
      : this.prev.repoIdsByProject.get(projectId);
  }

  get detachedRepoIdsByProject(): SetMapDraft {
    this.dirty = true;
    if (!this._detachedRepoIdsByProject) {
      this._detachedRepoIdsByProject = new SetMapDraft(this.prev.detachedRepoIdsByProject);
    }
    return this._detachedRepoIdsByProject;
  }

  get pendingPermissionsByThread(): SetMapDraft {
    this.dirty = true;
    if (!this._pendingPermissionsByThread) {
      this._pendingPermissionsByThread = new SetMapDraft(this.prev.pendingPermissionsByThread);
    }
    return this._pendingPermissionsByThread;
  }

  get pendingPermissionsByTurn(): SetMapDraft {
    this.dirty = true;
    if (!this._pendingPermissionsByTurn) {
      this._pendingPermissionsByTurn = new SetMapDraft(this.prev.pendingPermissionsByTurn);
    }
    return this._pendingPermissionsByTurn;
  }

  get pendingElicitationsByThread(): SetMapDraft {
    this.dirty = true;
    if (!this._pendingElicitationsByThread) {
      this._pendingElicitationsByThread = new SetMapDraft(this.prev.pendingElicitationsByThread);
    }
    return this._pendingElicitationsByThread;
  }

  get pendingElicitationsByTurn(): SetMapDraft {
    this.dirty = true;
    if (!this._pendingElicitationsByTurn) {
      this._pendingElicitationsByTurn = new SetMapDraft(this.prev.pendingElicitationsByTurn);
    }
    return this._pendingElicitationsByTurn;
  }

  get intakeKeysByProject(): SetMapDraft {
    this.dirty = true;
    this._intakeKeysByProject ??= new SetMapDraft(this.prev.intakeKeysByProject);
    return this._intakeKeysByProject;
  }

  get assistantRepliesByTurn(): SetMapDraft {
    this.dirty = true;
    this._assistantRepliesByTurn ??= new SetMapDraft(this.prev.assistantRepliesByTurn);
    return this._assistantRepliesByTurn;
  }

  get streamingMessagesByTurn(): SetMapDraft {
    this.dirty = true;
    if (!this._streamingMessagesByTurn) {
      this._streamingMessagesByTurn = new SetMapDraft(this.prev.streamingMessagesByTurn);
    }
    return this._streamingMessagesByTurn;
  }

  get runningToolCallsByTurn(): SetMapDraft {
    this.dirty = true;
    if (!this._runningToolCallsByTurn) {
      this._runningToolCallsByTurn = new SetMapDraft(this.prev.runningToolCallsByTurn);
    }
    return this._runningToolCallsByTurn;
  }

  get pendingInboxByThread(): SetMapDraft {
    this.dirty = true;
    if (!this._pendingInboxByThread) {
      this._pendingInboxByThread = new SetMapDraft(this.prev.pendingInboxByThread);
    }
    return this._pendingInboxByThread;
  }

  get deliveredInboxByTurn(): SetMapDraft {
    this.dirty = true;
    if (!this._deliveredInboxByTurn) {
      this._deliveredInboxByTurn = new SetMapDraft(this.prev.deliveredInboxByTurn);
    }
    return this._deliveredInboxByTurn;
  }

  get btwChipsByWorker(): SetMapDraft {
    this.dirty = true;
    if (!this._btwChipsByWorker) {
      this._btwChipsByWorker = new SetMapDraft(this.prev.btwChipsByWorker);
    }
    return this._btwChipsByWorker;
  }

  getBtwChipsForWorker(workerThreadId: string): ReadonlySet<string> | undefined {
    return this._btwChipsByWorker
      ? this._btwChipsByWorker.get(workerThreadId)
      : this.prev.btwChipsByWorker.get(workerThreadId);
  }

  getActiveTurnsForThread(threadId: string): ReadonlySet<string> | undefined {
    return this._activeTurnIdsByThread
      ? this._activeTurnIdsByThread.get(threadId)
      : this.prev.activeTurnIdsByThread.get(threadId);
  }

  get taskIdsByAssignedThread(): SetMapDraft {
    this.dirty = true;
    if (!this._taskIdsByAssignedThread) {
      this._taskIdsByAssignedThread = new SetMapDraft(this.prev.taskIdsByAssignedThread);
    }
    return this._taskIdsByAssignedThread;
  }

  get pendingFailoversByThread(): SetMapDraft {
    this.dirty = true;
    if (!this._pendingFailoversByThread) {
      this._pendingFailoversByThread = new SetMapDraft(this.prev.pendingFailoversByThread);
    }
    return this._pendingFailoversByThread;
  }

  get reviewThreadsByTarget(): SetMapDraft {
    this.dirty = true;
    if (!this._reviewThreadsByTarget) {
      this._reviewThreadsByTarget = new SetMapDraft(this.prev.reviewThreadsByTarget);
    }
    return this._reviewThreadsByTarget;
  }

  maxTurnOrdinal(threadId: string, ordinal: number): void {
    const cur = (this.maxTurnOrdinalMap ?? this.prev.maxTurnOrdinalByThread).get(threadId) ?? 0;
    if (ordinal > cur) {
      if (!this.maxTurnOrdinalMap) {
        this.maxTurnOrdinalMap = new Map(this.prev.maxTurnOrdinalByThread);
      }
      this.maxTurnOrdinalMap.set(threadId, ordinal);
      this.dirty = true;
    }
  }

  markThreadHasTurn(threadId: string): void {
    if ((this.threadIdsWithTurnsSet ?? this.prev.threadIdsWithTurns).has(threadId)) {
      return;
    }
    if (!this.threadIdsWithTurnsSet) {
      this.threadIdsWithTurnsSet = new Set(this.prev.threadIdsWithTurns);
    }
    this.threadIdsWithTurnsSet.add(threadId);
    this.dirty = true;
  }

  setCoordinator(projectId: string, threadId: string | null): void {
    const cur = this.coordinatorMap ?? this.prev.coordinatorThreadIdByProject;
    if (threadId === null) {
      if (!cur.has(projectId)) {
        return;
      }
      if (!this.coordinatorMap) {
        this.coordinatorMap = new Map(this.prev.coordinatorThreadIdByProject);
      }
      this.coordinatorMap.delete(projectId);
      this.dirty = true;
      return;
    }
    if (cur.get(projectId) === threadId) {
      return;
    }
    if (!this.coordinatorMap) {
      this.coordinatorMap = new Map(this.prev.coordinatorThreadIdByProject);
    }
    this.coordinatorMap.set(projectId, threadId);
    this.dirty = true;
  }

  getPrimaryRepoId(projectId: string): string | undefined {
    return (this.primaryRepoMap ?? this.prev.primaryRepoIdByProject).get(projectId);
  }

  setPrimaryRepoIfAbsent(projectId: string, repoId: string): void {
    if ((this.primaryRepoMap ?? this.prev.primaryRepoIdByProject).has(projectId)) {
      return;
    }
    if (!this.primaryRepoMap) {
      this.primaryRepoMap = new Map(this.prev.primaryRepoIdByProject);
    }
    this.primaryRepoMap.set(projectId, repoId);
    this.dirty = true;
  }

  setPrimaryRepo(projectId: string, repoId: string | null): void {
    const cur = this.primaryRepoMap ?? this.prev.primaryRepoIdByProject;
    if (repoId === null) {
      if (!cur.has(projectId)) {
        return;
      }
      if (!this.primaryRepoMap) {
        this.primaryRepoMap = new Map(this.prev.primaryRepoIdByProject);
      }
      this.primaryRepoMap.delete(projectId);
      this.dirty = true;
      return;
    }
    if (cur.get(projectId) === repoId) {
      return;
    }
    if (!this.primaryRepoMap) {
      this.primaryRepoMap = new Map(this.prev.primaryRepoIdByProject);
    }
    this.primaryRepoMap.set(projectId, repoId);
    this.dirty = true;
  }

  setArenaDedupKey(projectId: string, dedupKey: string, arenaId: string): void {
    const curOuter = this.arenaDedupMap ?? this.prev.arenaIdByProjectDedupKey;
    const existingInner = curOuter.get(projectId);
    if (existingInner?.has(dedupKey)) {
      return;
    }
    if (!this.arenaDedupMap) {
      this.arenaDedupMap = new Map(this.prev.arenaIdByProjectDedupKey);
    }
    let nextInner: Map<string, string>;
    if (existingInner && this.clonedArenaDedupProjects?.has(projectId)) {
      nextInner = existingInner as Map<string, string>;
    } else {
      nextInner = existingInner ? new Map(existingInner) : new Map<string, string>();
      if (!this.clonedArenaDedupProjects) {
        this.clonedArenaDedupProjects = new Set<string>();
      }
      this.clonedArenaDedupProjects.add(projectId);
      this.arenaDedupMap.set(projectId, nextInner);
    }
    nextInner.set(dedupKey, arenaId);
    this.dirty = true;
  }

  deleteArenaDedupKey(projectId: string, dedupKey: string, arenaId: string): boolean {
    const curOuter = this.arenaDedupMap ?? this.prev.arenaIdByProjectDedupKey;
    const existingInner = curOuter.get(projectId);
    if (existingInner?.get(dedupKey) !== arenaId) {
      return false;
    }
    if (!this.arenaDedupMap) {
      this.arenaDedupMap = new Map(this.prev.arenaIdByProjectDedupKey);
    }
    if (existingInner.size === 1) {
      this.arenaDedupMap.delete(projectId);
      this.clonedArenaDedupProjects?.delete(projectId);
      this.dirty = true;
      return true;
    }
    let nextInner: Map<string, string>;
    if (this.clonedArenaDedupProjects?.has(projectId)) {
      nextInner = existingInner as Map<string, string>;
    } else {
      nextInner = new Map(existingInner);
      if (!this.clonedArenaDedupProjects) {
        this.clonedArenaDedupProjects = new Set<string>();
      }
      this.clonedArenaDedupProjects.add(projectId);
      this.arenaDedupMap.set(projectId, nextInner);
    }
    nextInner.delete(dedupKey);
    this.dirty = true;
    return true;
  }

  finish(): StateIndex {
    if (!this.dirty) {
      return this.prev;
    }
    return {
      activeTurnIdsByThread: this._activeTurnIdsByThread
        ? this._activeTurnIdsByThread.finish()
        : this.prev.activeTurnIdsByThread,
      maxTurnOrdinalByThread: this.maxTurnOrdinalMap ?? this.prev.maxTurnOrdinalByThread,
      threadIdsWithTurns: this.threadIdsWithTurnsSet ?? this.prev.threadIdsWithTurns,
      runningStatusWorkersByProject: this._runningStatusWorkersByProject
        ? this._runningStatusWorkersByProject.finish()
        : this.prev.runningStatusWorkersByProject,
      coordinatorThreadIdByProject: this.coordinatorMap ?? this.prev.coordinatorThreadIdByProject,
      coordinatorThreadIdsByProject: this._coordinatorThreadIdsByProject
        ? this._coordinatorThreadIdsByProject.finish()
        : this.prev.coordinatorThreadIdsByProject,
      threadIdsByProject: this._threadIdsByProject
        ? this._threadIdsByProject.finish()
        : this.prev.threadIdsByProject,
      repoIdsByProject: this._repoIdsByProject
        ? this._repoIdsByProject.finish()
        : this.prev.repoIdsByProject,
      detachedRepoIdsByProject: this._detachedRepoIdsByProject
        ? this._detachedRepoIdsByProject.finish()
        : this.prev.detachedRepoIdsByProject,
      primaryRepoIdByProject: this.primaryRepoMap ?? this.prev.primaryRepoIdByProject,
      pendingPermissionsByThread: this._pendingPermissionsByThread
        ? this._pendingPermissionsByThread.finish()
        : this.prev.pendingPermissionsByThread,
      pendingPermissionsByTurn: this._pendingPermissionsByTurn
        ? this._pendingPermissionsByTurn.finish()
        : this.prev.pendingPermissionsByTurn,
      pendingElicitationsByThread: this._pendingElicitationsByThread
        ? this._pendingElicitationsByThread.finish()
        : this.prev.pendingElicitationsByThread,
      pendingElicitationsByTurn: this._pendingElicitationsByTurn
        ? this._pendingElicitationsByTurn.finish()
        : this.prev.pendingElicitationsByTurn,
      intakeKeysByProject: this._intakeKeysByProject?.finish() ?? this.prev.intakeKeysByProject,
      assistantRepliesByTurn:
        this._assistantRepliesByTurn?.finish() ?? this.prev.assistantRepliesByTurn,
      streamingMessagesByTurn: this._streamingMessagesByTurn
        ? this._streamingMessagesByTurn.finish()
        : this.prev.streamingMessagesByTurn,
      runningToolCallsByTurn: this._runningToolCallsByTurn
        ? this._runningToolCallsByTurn.finish()
        : this.prev.runningToolCallsByTurn,
      pendingInboxByThread: this._pendingInboxByThread
        ? this._pendingInboxByThread.finish()
        : this.prev.pendingInboxByThread,
      deliveredInboxByTurn: this._deliveredInboxByTurn
        ? this._deliveredInboxByTurn.finish()
        : this.prev.deliveredInboxByTurn,
      btwChipsByWorker: this._btwChipsByWorker
        ? this._btwChipsByWorker.finish()
        : this.prev.btwChipsByWorker,
      taskIdsByAssignedThread: this._taskIdsByAssignedThread
        ? this._taskIdsByAssignedThread.finish()
        : this.prev.taskIdsByAssignedThread,
      pendingFailoversByThread: this._pendingFailoversByThread
        ? this._pendingFailoversByThread.finish()
        : this.prev.pendingFailoversByThread,
      arenaIdByProjectDedupKey: this.arenaDedupMap ?? this.prev.arenaIdByProjectDedupKey,
      reviewThreadsByTarget: this._reviewThreadsByTarget
        ? this._reviewThreadsByTarget.finish()
        : this.prev.reviewThreadsByTarget,
    };
  }
}
