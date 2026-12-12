import type {
  Command,
  CoordinatorInboxItem,
  CoordinatorViolation,
  DomainEvent,
  InboxItemKind,
  MessageItem,
  OutboxEffect,
  Permission,
  Project,
  ProjectRepository,
  PullRequestInfo,
  SharedContextDoc,
  SharedContextDocName,
  SharedContextEntry,
  SharedContextProposal,
  SharedContextSection,
  SharedContextState,
  TaskItem,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ThreadWorktreeInfo,
  ToolCallItem,
  Turn,
  TurnStatus,
} from "@anyprojects/contracts";

export interface DecisionContext {
  readonly now: number;
  readonly commandId: string;
  readonly nextId: () => string;
}

export interface SpawnDedupEntry {
  readonly workerThreadId: string;
  readonly taskId: string;
  readonly status: ThreadStatus;
  readonly permissionId: string | null;
}

export interface OrchestratorState {
  readonly projects: Readonly<Record<string, Project>>;
  readonly repositories: Readonly<Record<string, ProjectRepository>>;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly messages: Readonly<Record<string, MessageItem>>;
  readonly toolCalls: Readonly<Record<string, ToolCallItem>>;
  readonly permissions: Readonly<Record<string, Permission>>;
  readonly worktrees: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly conflicts: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prs: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly nextOrdinalByThread: Readonly<Record<string, number>>;
  readonly tasks: Readonly<Record<string, TaskItem>>;
  readonly sharedContextByProject: Readonly<Record<string, SharedContextState>>;
  readonly inboxItems: Readonly<Record<string, CoordinatorInboxItem>>;
  readonly autonomousTurnsSinceUserByProject: Readonly<Record<string, number>>;
  readonly autonomousPausedByProject: Readonly<Record<string, boolean>>;
  readonly spawnDedupKeys: Readonly<Record<string, SpawnDedupEntry>>;
  readonly violations: Readonly<Record<string, readonly CoordinatorViolation[]>>;
}

export interface DecisionResult {
  readonly events: readonly DomainEvent[];
  readonly outboxEffects: readonly OutboxEffect[];
  readonly nextState: OrchestratorState;
}

export type OrchestratorErrorCode =
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "INVALID_TURN_TRANSITION"
  | "INVALID_STATE"
  | "THREAD_BUSY"
  | "FORBIDDEN"
  | "VERSION_CONFLICT";

export class OrchestratorError extends Error {
  readonly code: OrchestratorErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: OrchestratorErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "OrchestratorError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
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

export function isTurnActive(status: TurnStatus): boolean {
  return status === "requested" || status === "dispatched" || status === "streaming";
}

function assertTurnTransition(turn: Turn, to: TurnStatus): void {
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
    overallVersion: 0,
  };
}

export function buildSpawnDedupKey(
  projectId: string,
  coordinatorTurnId: string,
  taskTitle: string,
  promptHash: string,
): string {
  return `${projectId}::${coordinatorTurnId}::${taskTitle}::${promptHash}`;
}

export function createEmptyOrchestratorState(): OrchestratorState {
  return {
    projects: {},
    repositories: {},
    threads: {},
    turns: {},
    messages: {},
    toolCalls: {},
    permissions: {},
    worktrees: {},
    conflicts: {},
    prs: {},
    nextOrdinalByThread: {},
    tasks: {},
    sharedContextByProject: {},
    inboxItems: {},
    autonomousTurnsSinceUserByProject: {},
    autonomousPausedByProject: {},
    spawnDedupKeys: {},
    violations: {},
  };
}

function getSharedContext(state: OrchestratorState, projectId: string): SharedContextState {
  return state.sharedContextByProject[projectId] ?? createEmptySharedContextState();
}

function findPrimaryCoordinatorThread(
  state: OrchestratorState,
  projectId: string,
): Thread | undefined {
  return Object.values(state.threads).find(
    (t) => t.projectId === projectId && t.role === "coordinator",
  );
}

function countRunningWorkers(state: OrchestratorState, projectId: string): number {
  let count = 0;
  for (const thread of Object.values(state.threads)) {
    if (thread.projectId === projectId && thread.role === "worker" && thread.status === "running") {
      count += 1;
    }
  }
  return count;
}

function countPendingInboxForThread(
  state: OrchestratorState,
  threadId: string,
  excludeIds?: ReadonlySet<string>,
): number {
  let count = 0;
  for (const item of Object.values(state.inboxItems)) {
    if (item.threadId === threadId && item.status === "pending" && !excludeIds?.has(item.id)) {
      count += 1;
    }
  }
  return count;
}

function findCoalescableInboxIds(
  state: OrchestratorState,
  threadId: string,
  kind: InboxItemKind,
  refId: string,
): string[] {
  const ids: string[] = [];
  for (const item of Object.values(state.inboxItems)) {
    if (
      item.threadId === threadId &&
      item.status === "pending" &&
      item.kind === kind &&
      item.refId === refId
    ) {
      ids.push(item.id);
    }
  }
  return ids;
}

function isAutonomousTrigger(triggerKind: Turn["triggerKind"]): boolean {
  return triggerKind === "inbox" || triggerKind === "subscription";
}

function getNextOrdinal(state: OrchestratorState, threadId: string, offset = 0): number {
  return (state.nextOrdinalByThread[threadId] ?? 0) + offset;
}

function findActiveTurnForThread(state: OrchestratorState, threadId: string): Turn | undefined {
  for (const turn of Object.values(state.turns)) {
    if (turn.threadId === threadId && isTurnActive(turn.status)) {
      return turn;
    }
  }
  return undefined;
}

function hasOtherPendingPermissions(
  state: OrchestratorState,
  threadId: string,
  excludePermissionIds: ReadonlySet<string>,
): boolean {
  for (const permission of Object.values(state.permissions)) {
    if (
      permission.threadId === threadId &&
      permission.status === "pending" &&
      !excludePermissionIds.has(permission.id)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure state reducer applying a single DomainEvent to an immutable OrchestratorState.
 */
export function applyEventToState(state: OrchestratorState, event: DomainEvent): OrchestratorState {
  switch (event.eventType) {
    case "ProjectCreated": {
      const { project, repository, primaryThread } = event.payload;
      return {
        ...state,
        projects: { ...state.projects, [project.id]: project },
        repositories: { ...state.repositories, [repository.id]: repository },
        threads: { ...state.threads, [primaryThread.id]: primaryThread },
        nextOrdinalByThread: {
          ...state.nextOrdinalByThread,
          [primaryThread.id]: state.nextOrdinalByThread[primaryThread.id] ?? 0,
        },
        sharedContextByProject: {
          ...state.sharedContextByProject,
          [project.id]: state.sharedContextByProject[project.id] ?? createEmptySharedContextState(),
        },
        autonomousTurnsSinceUserByProject: {
          ...state.autonomousTurnsSinceUserByProject,
          [project.id]: state.autonomousTurnsSinceUserByProject[project.id] ?? 0,
        },
        autonomousPausedByProject: {
          ...state.autonomousPausedByProject,
          [project.id]: state.autonomousPausedByProject[project.id] ?? false,
        },
      };
    }

    case "ThreadCreated": {
      const { thread } = event.payload;
      return {
        ...state,
        threads: { ...state.threads, [thread.id]: thread },
        nextOrdinalByThread: {
          ...state.nextOrdinalByThread,
          [thread.id]: state.nextOrdinalByThread[thread.id] ?? 0,
        },
      };
    }

    case "ThreadEngineSwitched": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            preferredEngine: event.payload.engine,
            preferredModel: event.payload.model,
            preferredEffort: event.payload.effort,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          },
        },
      };
    }

    case "ThreadStatusChanged": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            status: event.payload.status,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          },
        },
      };
    }

    case "TurnRequested": {
      const { turn } = event.payload;
      const thread = state.threads[turn.threadId];
      let autonomousTurnsSinceUserByProject = state.autonomousTurnsSinceUserByProject;
      if (thread?.role === "coordinator") {
        if (turn.triggerKind === "user") {
          autonomousTurnsSinceUserByProject = {
            ...state.autonomousTurnsSinceUserByProject,
            [event.projectId]: 0,
          };
        } else if (isAutonomousTrigger(turn.triggerKind)) {
          const prev = state.autonomousTurnsSinceUserByProject[event.projectId] ?? 0;
          autonomousTurnsSinceUserByProject = {
            ...state.autonomousTurnsSinceUserByProject,
            [event.projectId]: prev + 1,
          };
        }
      }
      return {
        ...state,
        turns: { ...state.turns, [turn.id]: turn },
        autonomousTurnsSinceUserByProject,
      };
    }

    case "TurnDispatched": {
      const existing = state.turns[event.payload.turnId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        turns: {
          ...state.turns,
          [existing.id]: {
            ...existing,
            status: "dispatched",
            engineSessionId: event.payload.engineSessionId,
            startCheckpointRef: event.payload.startCheckpointRef,
            preambleBlobSha256: event.payload.preambleBlobSha256,
          },
        },
      };
    }

    case "TurnStreaming": {
      const existing = state.turns[event.payload.turnId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        turns: {
          ...state.turns,
          [existing.id]: {
            ...existing,
            status: "streaming",
          },
        },
      };
    }

    case "TurnCompleted": {
      const existing = state.turns[event.payload.turnId];
      if (!existing) {
        return state;
      }
      const existingThread = state.threads[existing.threadId];
      const nextThreads =
        existingThread && event.payload.endCheckpointRef
          ? {
              ...state.threads,
              [existingThread.id]: {
                ...existingThread,
                latestCheckpointRef: event.payload.endCheckpointRef,
                updatedAt: event.createdAt,
              },
            }
          : state.threads;
      return {
        ...state,
        threads: nextThreads,
        turns: {
          ...state.turns,
          [existing.id]: {
            ...existing,
            status: "completed",
            endCheckpointRef: event.payload.endCheckpointRef,
            endedAt: event.payload.endedAt,
          },
        },
      };
    }

    case "TurnFailed": {
      const existing = state.turns[event.payload.turnId];
      if (!existing) {
        return state;
      }
      const existingThread = state.threads[existing.threadId];
      const nextThreads =
        existingThread && event.payload.endCheckpointRef
          ? {
              ...state.threads,
              [existingThread.id]: {
                ...existingThread,
                latestCheckpointRef: event.payload.endCheckpointRef,
                updatedAt: event.createdAt,
              },
            }
          : state.threads;
      return {
        ...state,
        threads: nextThreads,
        turns: {
          ...state.turns,
          [existing.id]: {
            ...existing,
            status: "failed",
            errorKind: event.payload.errorKind,
            errorDetail: event.payload.errorDetail,
            endCheckpointRef: event.payload.endCheckpointRef,
            endedAt: event.payload.endedAt,
          },
        },
      };
    }

    case "TurnInterrupted": {
      const existing = state.turns[event.payload.turnId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        turns: {
          ...state.turns,
          [existing.id]: {
            ...existing,
            status: "interrupted",
            errorDetail: event.payload.reason,
            endedAt: event.payload.endedAt,
          },
        },
      };
    }

    case "MessageStarted": {
      const { item, ordinal } = event.payload;
      const currentNext = state.nextOrdinalByThread[item.threadId] ?? 0;
      return {
        ...state,
        messages: {
          ...state.messages,
          [item.id]: { ...item, ordinal, createdAt: item.createdAt ?? event.createdAt },
        },
        nextOrdinalByThread: {
          ...state.nextOrdinalByThread,
          [item.threadId]: Math.max(currentNext, ordinal + 1),
        },
      };
    }

    case "MessageCompleted": {
      const existing = state.messages[event.payload.messageId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        messages: {
          ...state.messages,
          [existing.id]: {
            ...existing,
            status: "complete",
            text: event.payload.text,
          },
        },
      };
    }

    case "MessageInterrupted": {
      const existing = state.messages[event.payload.messageId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        messages: {
          ...state.messages,
          [existing.id]: {
            ...existing,
            status: "interrupted",
            text: event.payload.text,
          },
        },
      };
    }

    case "ToolCallStarted": {
      const { item, ordinal } = event.payload;
      const currentNext = state.nextOrdinalByThread[item.threadId] ?? 0;
      return {
        ...state,
        toolCalls: {
          ...state.toolCalls,
          [item.id]: { ...item, ordinal, createdAt: item.createdAt ?? event.createdAt },
        },
        nextOrdinalByThread: {
          ...state.nextOrdinalByThread,
          [item.threadId]: Math.max(currentNext, ordinal + 1),
        },
      };
    }

    case "ToolCallCompleted": {
      const existing = state.toolCalls[event.payload.toolCallId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        toolCalls: {
          ...state.toolCalls,
          [existing.id]: {
            ...existing,
            status: event.payload.status,
            outputBlobSha256: event.payload.outputBlobSha256,
          },
        },
      };
    }

    case "PermissionRequested": {
      const { permission } = event.payload;
      return {
        ...state,
        permissions: { ...state.permissions, [permission.id]: permission },
      };
    }

    case "PermissionResolved": {
      const existing = state.permissions[event.payload.permissionId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        permissions: {
          ...state.permissions,
          [existing.id]: {
            ...existing,
            status: event.payload.decision,
            resolvedAt: event.payload.resolvedAt,
          },
        },
      };
    }

    case "PermissionCancelled": {
      const existing = state.permissions[event.payload.permissionId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        permissions: {
          ...state.permissions,
          [existing.id]: {
            ...existing,
            status: "cancelled",
            resolvedAt: event.payload.resolvedAt,
          },
        },
      };
    }

    case "PermissionExpired": {
      const existing = state.permissions[event.payload.permissionId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        permissions: {
          ...state.permissions,
          [existing.id]: {
            ...existing,
            status: "expired",
            resolvedAt: event.payload.resolvedAt,
          },
        },
      };
    }

    case "WorktreeCreated": {
      const { worktree } = event.payload;
      return {
        ...state,
        worktrees: {
          ...state.worktrees,
          [worktree.threadId]: worktree,
        },
      };
    }

    case "WorktreeRemoved": {
      const { threadId } = event.payload;
      if (!(threadId in state.worktrees)) {
        return state;
      }
      const nextWorktrees = { ...state.worktrees };
      delete nextWorktrees[threadId];
      return {
        ...state,
        worktrees: nextWorktrees,
      };
    }

    case "ConflictsUpdated": {
      const { threadId, conflicts } = event.payload;
      const existingThread = state.threads[threadId];
      const conflictThreadIds = [...new Set(conflicts.map((c) => c.conflictingThreadId))];
      const nextThreads = existingThread
        ? {
            ...state.threads,
            [threadId]: {
              ...existingThread,
              conflictThreadIds,
              conflictDetails: conflicts,
              revision: existingThread.revision + 1,
              updatedAt: event.createdAt,
            },
          }
        : state.threads;
      return {
        ...state,
        threads: nextThreads,
        conflicts: {
          ...state.conflicts,
          [threadId]: conflicts,
        },
      };
    }

    case "PullRequestCreated": {
      const { pr } = event.payload;
      const existingList = state.prs[pr.threadId] ?? [];
      const filtered = existingList.filter((item) => item.prUrl !== pr.prUrl);
      return {
        ...state,
        prs: {
          ...state.prs,
          [pr.threadId]: [...filtered, pr],
        },
      };
    }

    case "TaskUpserted": {
      const { task } = event.payload;
      return {
        ...state,
        tasks: {
          ...state.tasks,
          [task.id]: task,
        },
      };
    }

    case "WorkerFinished": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            finishSummary: event.payload.summary,
            finishNextSteps: event.payload.nextSteps,
            revision: event.payload.revision,
            updatedAt: event.createdAt,
          },
        },
      };
    }

    case "WorkerCheckpointRecorded": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            latestCheckpointSummary: event.payload.summary,
            finishNextSteps: event.payload.nextSteps,
            revision: event.payload.revision,
            updatedAt: event.createdAt,
          },
        },
      };
    }

    case "SharedContextDocUpdated": {
      const { doc, overallVersion } = event.payload;
      const prev = getSharedContext(state, event.projectId);
      return {
        ...state,
        sharedContextByProject: {
          ...state.sharedContextByProject,
          [event.projectId]: {
            ...prev,
            docs: {
              ...prev.docs,
              [doc.docName]: doc,
            },
            overallVersion,
          },
        },
      };
    }

    case "SharedContextEntryAppended": {
      const { entry, docVersion, overallVersion } = event.payload;
      const prev = getSharedContext(state, event.projectId);
      const existingDoc = prev.docs[entry.docName];
      const nextDoc: SharedContextDoc = {
        projectId: event.projectId,
        docName: entry.docName,
        version: docVersion,
        sections: existingDoc?.sections ?? [],
        updatedAt: event.createdAt,
      };
      return {
        ...state,
        sharedContextByProject: {
          ...state.sharedContextByProject,
          [event.projectId]: {
            ...prev,
            docs: {
              ...prev.docs,
              [entry.docName]: nextDoc,
            },
            entries: [...prev.entries, entry],
            overallVersion,
          },
        },
      };
    }

    case "SharedContextProposalUpserted": {
      const { proposal } = event.payload;
      const prev = getSharedContext(state, event.projectId);
      const existingIdx = prev.proposals.findIndex((p) => p.id === proposal.id);
      const nextProposals =
        existingIdx >= 0
          ? prev.proposals.map((p, idx) => (idx === existingIdx ? proposal : p))
          : [...prev.proposals, proposal];
      return {
        ...state,
        sharedContextByProject: {
          ...state.sharedContextByProject,
          [event.projectId]: {
            ...prev,
            proposals: nextProposals,
          },
        },
      };
    }

    case "InboxItemEnqueued": {
      const { item, supersededItemIds } = event.payload;
      const nextInbox: Record<string, CoordinatorInboxItem> = { ...state.inboxItems };
      for (const oldId of supersededItemIds) {
        const oldItem = nextInbox[oldId];
        if (oldItem) {
          nextInbox[oldId] = { ...oldItem, status: "superseded" };
        }
      }
      nextInbox[item.id] = item;
      return {
        ...state,
        inboxItems: nextInbox,
      };
    }

    case "InboxBatchDelivered": {
      const { turnId, itemIds } = event.payload;
      const nextInbox: Record<string, CoordinatorInboxItem> = { ...state.inboxItems };
      for (const id of itemIds) {
        const existing = nextInbox[id];
        if (existing) {
          nextInbox[id] = {
            ...existing,
            status: "delivered",
            deliveredTurnId: turnId,
          };
        }
      }
      return {
        ...state,
        inboxItems: nextInbox,
      };
    }

    case "InboxBatchRequeued": {
      const { itemIds } = event.payload;
      const nextInbox: Record<string, CoordinatorInboxItem> = { ...state.inboxItems };
      for (const id of itemIds) {
        const existing = nextInbox[id];
        if (existing) {
          nextInbox[id] = {
            ...existing,
            status: "pending",
            deliveredTurnId: null,
          };
        }
      }
      return {
        ...state,
        inboxItems: nextInbox,
      };
    }

    case "AutonomousLoopPaused": {
      return {
        ...state,
        autonomousTurnsSinceUserByProject: {
          ...state.autonomousTurnsSinceUserByProject,
          [event.projectId]: event.payload.consecutiveTurns,
        },
        autonomousPausedByProject: {
          ...state.autonomousPausedByProject,
          [event.projectId]: true,
        },
      };
    }

    case "AutonomousLoopResumed": {
      return {
        ...state,
        autonomousTurnsSinceUserByProject: {
          ...state.autonomousTurnsSinceUserByProject,
          [event.projectId]: event.payload.consecutiveTurns,
        },
        autonomousPausedByProject: {
          ...state.autonomousPausedByProject,
          [event.projectId]: false,
        },
      };
    }

    case "CoordinatorViolationRecorded": {
      const { violation } = event.payload;
      const prev = state.violations[event.projectId] ?? [];
      return {
        ...state,
        violations: {
          ...state.violations,
          [event.projectId]: [...prev, violation],
        },
      };
    }
  }
}

function finalizeDecision(
  state: OrchestratorState,
  events: readonly DomainEvent[],
  outboxEffects: readonly OutboxEffect[],
): DecisionResult {
  let nextState = state;
  for (const event of events) {
    nextState = applyEventToState(nextState, event);
  }
  return { events, outboxEffects, nextState };
}

function makeThreadStatusEvent(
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

/**
 * Strictly pure Orchestrator decision function: no I/O, no timers, no SQLite, no Git.
 */
export function decide(
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];

  switch (command.type) {
    case "CreateProject": {
      if (state.projects[command.projectId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Project ${command.projectId} already exists`,
        );
      }
      const project: Project = {
        id: command.projectId,
        name: command.name,
        defaultCoordinatorEngine: command.defaultCoordinatorEngine,
        defaultWorkerEngine: command.defaultWorkerEngine,
        autoFailoverEnabled: false,
        maxConcurrentWorkers: 4,
        maxAutonomousTurns: 6,
        worktreeSetupScript: command.worktreeSetupScript ?? null,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      const repository: ProjectRepository = {
        id: command.repoId,
        projectId: command.projectId,
        rootPath: command.rootPath,
        defaultBaseBranch: command.defaultBaseBranch,
        isPrimary: true,
      };
      const primaryThread: Thread = {
        id: command.primaryThreadId,
        projectId: command.projectId,
        role: "coordinator",
        origin: "primary",
        arenaGroupId: null,
        parentThreadId: null,
        forkFromSeq: null,
        title: "Coordinator",
        preferredEngine: command.defaultCoordinatorEngine,
        preferredModel: null,
        preferredEffort: null,
        status: "idle",
        remindAt: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: null,
        conflictThreadIds: [],
        revision: 0,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.repoId,
        aggregateKind: "project",
        aggregateId: command.projectId,
        eventType: "ProjectCreated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { project, repository, primaryThread },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CreateThread": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (state.threads[command.threadId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `Thread ${command.threadId} already exists`);
      }
      const thread: Thread = {
        id: command.threadId,
        projectId: command.projectId,
        role: command.role,
        origin: command.origin,
        arenaGroupId: command.arenaGroupId ?? null,
        parentThreadId: command.parentThreadId ?? null,
        forkFromSeq: null,
        title: command.title,
        preferredEngine: command.preferredEngine,
        preferredModel: command.preferredModel ?? null,
        preferredEffort: command.preferredEffort ?? null,
        status: "idle",
        remindAt: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: null,
        conflictThreadIds: [],
        revision: 0,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "ThreadCreated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { thread },
      });
      if (command.createWorktree) {
        const repo = Object.values(state.repositories).find(
          (r) => r.projectId === command.projectId && r.isPrimary,
        );
        if (repo) {
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "CREATE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: command.threadId,
              repoId: repo.id,
              baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
            },
          });
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "SwitchEngine": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "ThreadEngineSwitched",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId,
          engine: command.engine,
          model: command.model ?? null,
          effort: command.effort ?? null,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "SendPrompt": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const activeTurn = findActiveTurnForThread(state, command.threadId);
      if (activeTurn) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Thread ${command.threadId} already has active turn ${activeTurn.id} (${activeTurn.status})`,
        );
      }
      if (state.turns[command.turnId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `Turn ${command.turnId} already exists`);
      }
      if (state.messages[command.userMessageId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Message ${command.userMessageId} already exists`,
        );
      }

      const triggerKind = command.triggerKind ?? "user";
      const project = state.projects[command.projectId];
      if (thread.role === "coordinator") {
        if (isAutonomousTrigger(triggerKind)) {
          const consecutive = state.autonomousTurnsSinceUserByProject[command.projectId] ?? 0;
          const limit = project?.maxAutonomousTurns ?? 6;
          if (state.autonomousPausedByProject[command.projectId] || consecutive >= limit) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Autonomous loop is paused for project ${command.projectId} (${consecutive}/${limit} consecutive autonomous turns)`,
            );
          }
        } else if (triggerKind === "user" && state.autonomousPausedByProject[command.projectId]) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "project",
            aggregateId: command.projectId,
            eventType: "AutonomousLoopResumed",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              threadId: command.threadId,
              consecutiveTurns: 0,
            },
          });
        }
      }

      const ordinal = getNextOrdinal(state, command.threadId);
      const turn: Turn = {
        id: command.turnId,
        threadId: command.threadId,
        engineSessionId: null,
        triggerKind,
        trustLevel: command.trustLevel ?? "trusted",
        status: "requested",
        preambleBlobSha256: null,
        startCheckpointRef: null,
        endCheckpointRef: null,
        errorKind: null,
        errorDetail: null,
        startedAt: ctx.now,
        endedAt: null,
      };
      const userMessage: MessageItem = {
        kind: "message",
        id: command.userMessageId,
        threadId: command.threadId,
        turnId: command.turnId,
        role: "user",
        status: "complete",
        text: command.text,
        ordinal,
        createdAt: ctx.now,
      };

      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "TurnRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { turn, userMessage },
        },
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "MessageStarted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: userMessage, ordinal },
        },
        makeThreadStatusEvent(ctx, command.projectId, command.threadId, "running"),
      );

      // Architecture Invariant 1: START_TURN is strictly at-most-once, NEVER idempotent.
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "START_TURN",
        idempotencyClass: "at-most-once",
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          userMessageId: command.userMessageId,
          text: command.text,
        },
      });

      return finalizeDecision(state, events, outboxEffects);
    }

    case "DispatchTurn": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      assertTurnTransition(turn, "dispatched");
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "TurnDispatched",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          turnId: turn.id,
          threadId: turn.threadId,
          engineSessionId: command.engineSessionId,
          startCheckpointRef: command.startCheckpointRef ?? null,
          preambleBlobSha256: command.preambleBlobSha256 ?? null,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "StartTurnStreaming": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      assertTurnTransition(turn, "streaming");
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "TurnStreaming",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { turnId: turn.id, threadId: turn.threadId },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "StartMessage": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      if (turn.status !== "dispatched" && turn.status !== "streaming") {
        throw new OrchestratorError(
          "INVALID_TURN_TRANSITION",
          `Cannot start message on turn ${turn.id} in status ${turn.status}`,
        );
      }
      if (state.messages[command.messageId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Message ${command.messageId} already exists`,
        );
      }
      if (turn.status === "dispatched") {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "TurnStreaming",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { turnId: turn.id, threadId: turn.threadId },
        });
      }
      const ordinal = getNextOrdinal(state, command.threadId);
      const item: MessageItem = {
        kind: "message",
        id: command.messageId,
        threadId: command.threadId,
        turnId: command.turnId,
        role: command.role,
        status: "streaming",
        text: "",
        ordinal,
        createdAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "MessageStarted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { item, ordinal },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CompleteMessage": {
      const msg = state.messages[command.messageId];
      if (!msg || msg.turnId !== command.turnId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Message ${command.messageId} not found on turn ${command.turnId}`,
        );
      }
      if (msg.status !== "streaming") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Message ${msg.id} cannot complete from status ${msg.status}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: command.turnId,
        eventType: "MessageCompleted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          messageId: msg.id,
          threadId: msg.threadId,
          turnId: msg.turnId,
          text: command.text,
          length: command.text.length,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordToolCallStarted": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      if (turn.status !== "dispatched" && turn.status !== "streaming") {
        throw new OrchestratorError(
          "INVALID_TURN_TRANSITION",
          `Cannot record tool call on turn ${turn.id} in status ${turn.status}`,
        );
      }
      if (turn.status === "dispatched") {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "TurnStreaming",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { turnId: turn.id, threadId: turn.threadId },
        });
      }
      const ordinal = getNextOrdinal(state, command.threadId);
      const item: ToolCallItem = {
        kind: "toolCall",
        id: command.toolCallId,
        threadId: command.threadId,
        turnId: command.turnId,
        acpToolCallId: command.acpToolCallId,
        toolName: command.toolName,
        toolKind: command.toolKind,
        status: "running",
        inputSummary: command.inputSummary,
        outputBlobSha256: null,
        ordinal,
        createdAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "ToolCallStarted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { item, ordinal },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordToolCallCompleted": {
      const tc = state.toolCalls[command.toolCallId];
      if (!tc || tc.turnId !== command.turnId) {
        throw new OrchestratorError("NOT_FOUND", `ToolCall ${command.toolCallId} not found`);
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: command.turnId,
        eventType: "ToolCallCompleted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          toolCallId: tc.id,
          threadId: tc.threadId,
          turnId: tc.turnId,
          status: command.status,
          outputBlobSha256: command.outputBlobSha256 ?? null,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequestPermission": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      if (!isTurnActive(turn.status)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot request permission on inactive turn ${turn.id} (${turn.status})`,
        );
      }
      const permission: Permission = {
        id: command.permissionId,
        threadId: command.threadId,
        turnId: command.turnId,
        engineGeneration: command.engineGeneration,
        acpRequestId: command.acpRequestId,
        toolName: command.toolName,
        toolKind: command.toolKind,
        inputSummary: command.inputSummary,
        status: "pending",
        createdAt: ctx.now,
        resolvedAt: null,
      };
      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "PermissionRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { permission },
        },
        makeThreadStatusEvent(ctx, command.projectId, command.threadId, "awaiting_permission"),
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ResolvePermission": {
      const permission = state.permissions[command.permissionId];
      if (!permission) {
        throw new OrchestratorError("NOT_FOUND", `Permission ${command.permissionId} not found`);
      }
      if (permission.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Permission ${permission.id} is already ${permission.status}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: permission.turnId,
        eventType: "PermissionResolved",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          permissionId: permission.id,
          threadId: permission.threadId,
          turnId: permission.turnId,
          decision: command.decision,
          resolvedAt: ctx.now,
        },
      });
      const turn = state.turns[permission.turnId];
      if (
        turn &&
        isTurnActive(turn.status) &&
        !hasOtherPendingPermissions(state, permission.threadId, new Set([permission.id]))
      ) {
        events.push(makeThreadStatusEvent(ctx, command.projectId, permission.threadId, "running"));
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CancelTurn":
    case "InterruptTurn": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      assertTurnTransition(turn, "interrupted");

      const inflightById = new Map<string, string>();
      for (const entry of command.inflightMessages ?? []) {
        inflightById.set(entry.messageId, entry.text);
      }

      // Promote any streaming messages on this turn to MessageInterrupted
      for (const msg of Object.values(state.messages)) {
        if (msg.turnId === turn.id && msg.status === "streaming") {
          const promotedText = inflightById.get(msg.id) ?? msg.text;
          inflightById.delete(msg.id);
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turn.id,
            eventType: "MessageInterrupted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              messageId: msg.id,
              threadId: msg.threadId,
              turnId: msg.turnId,
              text: promotedText,
            },
          });
        }
      }

      // If journal had an inflight message not yet registered in state.messages, materialize & interrupt it
      let extraOrdinalOffset = 0;
      for (const [messageId, text] of inflightById.entries()) {
        const ordinal = getNextOrdinal(state, turn.threadId, extraOrdinalOffset);
        extraOrdinalOffset += 1;
        const item: MessageItem = {
          kind: "message",
          id: messageId,
          threadId: turn.threadId,
          turnId: turn.id,
          role: "assistant",
          status: "streaming",
          text: "",
          ordinal,
          createdAt: ctx.now,
        };
        events.push(
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turn.id,
            eventType: "MessageStarted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { item, ordinal },
          },
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turn.id,
            eventType: "MessageInterrupted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              messageId,
              threadId: turn.threadId,
              turnId: turn.id,
              text,
            },
          },
        );
      }

      // On explicit CancelTurn, cancel pending permissions belonging to this turn.
      // (On daemon restart InterruptTurn, Step 5 expires pending permissions explicitly.)
      if (command.type === "CancelTurn") {
        for (const permission of Object.values(state.permissions)) {
          if (permission.turnId === turn.id && permission.status === "pending") {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: turn.id,
              eventType: "PermissionCancelled",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                permissionId: permission.id,
                threadId: permission.threadId,
                turnId: permission.turnId,
                resolvedAt: ctx.now,
              },
            });
          }
        }
      }

      const reason =
        command.type === "CancelTurn" ? (command.reason ?? "cancelled_by_user") : command.reason;

      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "TurnInterrupted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            turnId: turn.id,
            threadId: turn.threadId,
            reason,
            endedAt: ctx.now,
          },
        },
        makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "idle"),
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CompleteTurn": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      assertTurnTransition(turn, "completed");
      const thread = state.threads[turn.threadId];
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "TurnCompleted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          turnId: turn.id,
          threadId: turn.threadId,
          endCheckpointRef: command.endCheckpointRef ?? null,
          endedAt: ctx.now,
        },
      });
      // Preserve explicit Worker terminal status set via `finish(...)` (`completed`/`blocked`/`needs_input`)
      if (
        !thread ||
        (thread.status !== "completed" &&
          thread.status !== "blocked" &&
          thread.status !== "needs_input")
      ) {
        events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "idle"));
      }
      if (thread?.role === "coordinator" && isAutonomousTrigger(turn.triggerKind)) {
        const project = state.projects[command.projectId];
        const limit = project?.maxAutonomousTurns ?? 6;
        const consecutive = state.autonomousTurnsSinceUserByProject[command.projectId] ?? 0;
        if (consecutive >= limit && !state.autonomousPausedByProject[command.projectId]) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "project",
            aggregateId: command.projectId,
            eventType: "AutonomousLoopPaused",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              threadId: turn.threadId,
              consecutiveTurns: consecutive,
              maxAutonomousTurns: limit,
              reason: `Reached max autonomous turns limit (${consecutive}/${limit})`,
            },
          });
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "FailTurn": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      assertTurnTransition(turn, "failed");
      for (const permission of Object.values(state.permissions)) {
        if (permission.turnId === turn.id && permission.status === "pending") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turn.id,
            eventType: "PermissionCancelled",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              permissionId: permission.id,
              threadId: permission.threadId,
              turnId: permission.turnId,
              resolvedAt: ctx.now,
            },
          });
        }
      }
      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "TurnFailed",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            turnId: turn.id,
            threadId: turn.threadId,
            errorKind: command.errorKind,
            errorDetail: command.errorDetail,
            endCheckpointRef: command.endCheckpointRef ?? null,
            endedAt: ctx.now,
          },
        },
        makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "failed"),
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ExpirePendingPermissions": {
      const expiredIds = new Set<string>();
      const affectedThreadIds = new Set<string>();
      for (const permissionId of command.permissionIds) {
        const permission = state.permissions[permissionId];
        if (permission?.status !== "pending") {
          continue;
        }
        expiredIds.add(permission.id);
        affectedThreadIds.add(permission.threadId);
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: permission.turnId,
          eventType: "PermissionExpired",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            permissionId: permission.id,
            threadId: permission.threadId,
            turnId: permission.turnId,
            resolvedAt: ctx.now,
          },
        });
      }
      for (const threadId of affectedThreadIds) {
        const thread = state.threads[threadId];
        if (
          thread &&
          thread.status === "awaiting_permission" &&
          !hasOtherPendingPermissions(state, threadId, expiredIds)
        ) {
          events.push(makeThreadStatusEvent(ctx, command.projectId, threadId, "idle"));
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordWorktreeCreated": {
      const thread = state.threads[command.worktree.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.worktree.threadId} not found in project ${command.projectId}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.worktree.repoId,
        aggregateKind: "thread",
        aggregateId: command.worktree.threadId,
        eventType: "WorktreeCreated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { worktree: command.worktree },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordWorktreeRemoved": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.repoId,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "WorktreeRemoved",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { threadId: command.threadId, repoId: command.repoId },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpdateConflicts": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "ConflictsUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId,
          conflicts: command.conflicts,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordPullRequestCreated": {
      const thread = state.threads[command.pr.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.pr.threadId} not found in project ${command.projectId}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.pr.repoId,
        aggregateKind: "thread",
        aggregateId: command.pr.threadId,
        eventType: "PullRequestCreated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { pr: command.pr },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpdateGoalDocument": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const shared = getSharedContext(state, command.projectId);
      const existingDoc = shared.docs.goal;
      const currentVersion = existingDoc?.version ?? 0;
      if (command.expectedVersion !== undefined && command.expectedVersion !== currentVersion) {
        throw new OrchestratorError(
          "VERSION_CONFLICT",
          `Version conflict on goal: expected ${command.expectedVersion}, current is ${currentVersion}`,
          {
            docName: "goal",
            expectedVersion: command.expectedVersion,
            currentVersion,
            currentDoc: existingDoc ?? {
              projectId: command.projectId,
              docName: "goal",
              version: 0,
              sections: [],
            },
          },
        );
      }
      const nextDoc: SharedContextDoc = {
        projectId: command.projectId,
        docName: "goal",
        version: currentVersion + 1,
        sections: [...command.sections],
        updatedAt: ctx.now,
      };
      const overallVersion = shared.overallVersion + 1;
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: `${command.projectId}:goal`,
        eventType: "SharedContextDocUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { doc: nextDoc, overallVersion },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "AppendContextEntry": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const shared = getSharedContext(state, command.projectId);
      const docVersion = (shared.docs[command.docName]?.version ?? 0) + 1;
      const overallVersion = shared.overallVersion + 1;
      const entry: SharedContextEntry = {
        id: command.entryId,
        projectId: command.projectId,
        docName: command.docName,
        authorRole: command.authorRole,
        sourceThreadId: command.sourceThreadId ?? null,
        title: command.title,
        body: command.body,
        versionAdded: overallVersion,
        createdAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: entry.id,
        eventType: "SharedContextEntryAppended",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { entry, docVersion, overallVersion },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ReplaceContextSection": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      // Invariant: `goal` is user-only; reject Coordinator or Worker writes.
      if (command.docName === "goal" && command.actorRole && command.actorRole !== "user") {
        throw new OrchestratorError(
          "FORBIDDEN",
          `Document "goal" is user-only and cannot be modified by role "${command.actorRole}"`,
        );
      }
      const shared = getSharedContext(state, command.projectId);
      const existingDoc = shared.docs[command.docName];
      const currentVersion = existingDoc?.version ?? 0;
      if (command.expectedVersion !== currentVersion) {
        throw new OrchestratorError(
          "VERSION_CONFLICT",
          `Version conflict on ${command.docName}: expected ${command.expectedVersion}, current is ${currentVersion}`,
          {
            docName: command.docName,
            expectedVersion: command.expectedVersion,
            currentVersion,
            currentDoc: existingDoc ?? {
              projectId: command.projectId,
              docName: command.docName,
              version: 0,
              sections: [],
            },
          },
        );
      }
      const existingSections = existingDoc?.sections ?? [];
      const nextSection: SharedContextSection = {
        sectionId: command.sectionId,
        heading: command.heading,
        body: command.body,
      };
      const foundIdx = existingSections.findIndex((s) => s.sectionId === command.sectionId);
      const nextSections =
        foundIdx >= 0
          ? existingSections.map((s, idx) => (idx === foundIdx ? nextSection : s))
          : [...existingSections, nextSection];
      const nextDoc: SharedContextDoc = {
        projectId: command.projectId,
        docName: command.docName,
        version: currentVersion + 1,
        sections: nextSections,
        updatedAt: ctx.now,
      };
      const overallVersion = shared.overallVersion + 1;
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: `${command.projectId}:${command.docName}`,
        eventType: "SharedContextDocUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { doc: nextDoc, overallVersion },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ProposeContextUpdate": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const worker = state.threads[command.workerThreadId];
      if (!worker || worker.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
        );
      }
      const proposal: SharedContextProposal = {
        id: command.proposalId,
        projectId: command.projectId,
        workerThreadId: command.workerThreadId,
        targetDoc: command.targetDoc,
        title: command.title,
        body: command.body,
        status: "pending",
        createdAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: proposal.id,
        eventType: "SharedContextProposalUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { proposal },
      });

      const coord = findPrimaryCoordinatorThread(state, command.projectId);
      if (coord) {
        const supersededItemIds = findCoalescableInboxIds(
          state,
          coord.id,
          "context_proposal",
          proposal.id,
        );
        const supersededSet = new Set(supersededItemIds);
        const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
        const inboxItem: CoordinatorInboxItem = {
          id: ctx.nextId(),
          projectId: command.projectId,
          threadId: coord.id,
          kind: "context_proposal",
          refId: proposal.id,
          refRev: 1,
          wakes: true,
          trustLevel: "trusted",
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: `Context proposal for ${proposal.targetDoc}: ${proposal.title}`,
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: coord.id,
          eventType: "InboxItemEnqueued",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: inboxItem, supersededItemIds, pendingCount },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ReviewContextProposal": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const shared = getSharedContext(state, command.projectId);
      const proposal = shared.proposals.find((p) => p.id === command.proposalId);
      if (!proposal) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Context proposal ${command.proposalId} not found`,
        );
      }
      if (proposal.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Context proposal ${proposal.id} is already ${proposal.status}`,
        );
      }
      const updatedProposal: SharedContextProposal = {
        ...proposal,
        status: command.decision === "accept" ? "accepted" : "rejected",
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: updatedProposal.id,
        eventType: "SharedContextProposalUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { proposal: updatedProposal },
      });

      if (command.decision === "accept") {
        const overallVersion = shared.overallVersion + 1;
        if (proposal.targetDoc === "decisions" || proposal.targetDoc === "discoveries") {
          const docVersion = (shared.docs[proposal.targetDoc]?.version ?? 0) + 1;
          const entry: SharedContextEntry = {
            id: command.entryId ?? ctx.nextId(),
            projectId: command.projectId,
            docName: proposal.targetDoc,
            authorRole: command.reviewerRole ?? "coordinator",
            sourceThreadId: proposal.workerThreadId,
            title: proposal.title,
            body: proposal.body,
            versionAdded: overallVersion,
            createdAt: ctx.now,
          };
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "context",
            aggregateId: entry.id,
            eventType: "SharedContextEntryAppended",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { entry, docVersion, overallVersion },
          });
        } else {
          const existingDoc = shared.docs.architecture;
          const currentVersion = existingDoc?.version ?? 0;
          const sectionId = command.sectionId ?? `proposal-${proposal.id}`;
          const existingSections = existingDoc?.sections ?? [];
          const nextSection: SharedContextSection = {
            sectionId,
            heading: proposal.title,
            body: proposal.body,
          };
          const foundIdx = existingSections.findIndex((s) => s.sectionId === sectionId);
          const nextSections =
            foundIdx >= 0
              ? existingSections.map((s, idx) => (idx === foundIdx ? nextSection : s))
              : [...existingSections, nextSection];
          const nextDoc: SharedContextDoc = {
            projectId: command.projectId,
            docName: "architecture" as SharedContextDocName,
            version: currentVersion + 1,
            sections: nextSections,
            updatedAt: ctx.now,
          };
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "context",
            aggregateId: `${command.projectId}:architecture`,
            eventType: "SharedContextDocUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { doc: nextDoc, overallVersion },
          });
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpsertTask": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "task",
        aggregateId: command.task.id,
        eventType: "TaskUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { task: command.task },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpdateTaskStatus": {
      const existing = state.tasks[command.taskId];
      if (!existing || existing.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Task ${command.taskId} not found in project ${command.projectId}`,
        );
      }
      const updatedTask: TaskItem = {
        ...existing,
        status: command.status,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "task",
        aggregateId: updatedTask.id,
        eventType: "TaskUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { task: updatedTask },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "PauseAutonomousLoop": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "project",
        aggregateId: command.projectId,
        eventType: "AutonomousLoopPaused",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId,
          consecutiveTurns: command.consecutiveTurns,
          maxAutonomousTurns: project.maxAutonomousTurns,
          reason: command.reason,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ResumeAutonomousLoop": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "project",
        aggregateId: command.projectId,
        eventType: "AutonomousLoopResumed",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId ?? null,
          consecutiveTurns: 0,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "SpawnWorkerFromMcp": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const callerThread = state.threads[command.coordinatorThreadId];
      if (!callerThread || callerThread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Caller thread ${command.coordinatorThreadId} not found in project ${command.projectId}`,
        );
      }
      // Invariant: forbid spawn depth > 1 (only root Coordinator may spawn Workers)
      if (
        command.callerRole !== "coordinator" ||
        callerThread.role !== "coordinator" ||
        callerThread.parentThreadId !== null
      ) {
        throw new OrchestratorError(
          "FORBIDDEN",
          "Workers cannot spawn sub-workers (spawn depth > 1 is forbidden)",
        );
      }

      // Invariant: idempotency dedup by (turnId, taskTitle, promptHash)
      const dedupKey = buildSpawnDedupKey(
        command.projectId,
        command.coordinatorTurnId,
        command.taskTitle,
        command.promptHash,
      );
      if (state.spawnDedupKeys[dedupKey]) {
        return { events: [], outboxEffects: [], nextState: state };
      }

      if (state.threads[command.workerThreadId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Worker thread ${command.workerThreadId} already exists`,
        );
      }

      const coordTurn = state.turns[command.coordinatorTurnId];
      const effectiveTrustLevel =
        command.trustLevel === "untrusted" || coordTurn?.trustLevel === "untrusted"
          ? "untrusted"
          : "trusted";

      const runningCount = countRunningWorkers(state, command.projectId);
      const isAtCapacity = runningCount >= project.maxConcurrentWorkers;
      const workerStatus: ThreadStatus =
        effectiveTrustLevel === "untrusted"
          ? "awaiting_permission"
          : isAtCapacity
            ? "queued"
            : "running";

      const workerThread: Thread = {
        id: command.workerThreadId,
        projectId: command.projectId,
        role: "worker",
        origin: command.origin ?? "spawned",
        arenaGroupId: command.arenaGroupId ?? null,
        parentThreadId: command.coordinatorThreadId,
        forkFromSeq: null,
        title: command.taskTitle,
        preferredEngine: command.engine ?? project.defaultWorkerEngine,
        preferredModel: command.model ?? null,
        preferredEffort: command.effort ?? null,
        status: workerStatus,
        remindAt: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: null,
        conflictThreadIds: [],
        revision: 0,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      const task: TaskItem = {
        id: command.taskId,
        projectId: command.projectId,
        title: command.taskTitle,
        assignedThreadId: workerThread.id,
        arenaGroupId: command.arenaGroupId ?? null,
        status: workerStatus === "running" ? "in_progress" : "queued",
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: workerThread.id,
          eventType: "ThreadCreated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { thread: workerThread },
        },
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "task",
          aggregateId: task.id,
          eventType: "TaskUpserted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { task },
        },
      );

      const primaryRepo = Object.values(state.repositories).find(
        (r) => r.projectId === command.projectId && r.isPrimary,
      );

      let permissionId: string | null = null;
      if (effectiveTrustLevel === "untrusted") {
        // Untrusted turn approval gate: require human approval before creating worktree or starting turn
        permissionId = command.permissionId ?? ctx.nextId();
        const permission: Permission = {
          id: permissionId,
          threadId: command.coordinatorThreadId,
          turnId: command.coordinatorTurnId,
          engineGeneration: 0,
          acpRequestId: `mcp:spawn_worker:${workerThread.id}`,
          toolName: "spawn_worker",
          toolKind: "execute",
          inputSummary: `Approve untrusted worker spawn "${command.taskTitle}" (${workerThread.preferredEngine})`,
          status: "pending",
          createdAt: ctx.now,
          resolvedAt: null,
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: command.coordinatorTurnId,
          eventType: "PermissionRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { permission },
        });
      } else {
        if (primaryRepo) {
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "CREATE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: workerThread.id,
              repoId: primaryRepo.id,
              baseBranch: command.baseBranch ?? primaryRepo.defaultBaseBranch,
            },
          });
        }

        if (!isAtCapacity) {
          const initialTurn: Turn = {
            id: command.initialTurnId,
            threadId: workerThread.id,
            engineSessionId: null,
            triggerKind: "user",
            trustLevel: effectiveTrustLevel,
            status: "requested",
            preambleBlobSha256: null,
            startCheckpointRef: null,
            endCheckpointRef: null,
            errorKind: null,
            errorDetail: null,
            startedAt: ctx.now,
            endedAt: null,
          };
          const userMessage: MessageItem = {
            kind: "message",
            id: command.initialUserMessageId,
            threadId: workerThread.id,
            turnId: initialTurn.id,
            role: "user",
            status: "complete",
            text: command.prompt,
            ordinal: 0,
            createdAt: ctx.now,
          };
          events.push(
            {
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: initialTurn.id,
              eventType: "TurnRequested",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { turn: initialTurn, userMessage },
            },
            {
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: initialTurn.id,
              eventType: "MessageStarted",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { item: userMessage, ordinal: 0 },
            },
          );
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "START_TURN",
            idempotencyClass: "at-most-once",
            payload: {
              threadId: workerThread.id,
              turnId: initialTurn.id,
              userMessageId: userMessage.id,
              text: command.prompt,
            },
          });
        }
      }

      const decided = finalizeDecision(state, events, outboxEffects);
      return {
        ...decided,
        nextState: {
          ...decided.nextState,
          spawnDedupKeys: {
            ...decided.nextState.spawnDedupKeys,
            [dedupKey]: {
              workerThreadId: workerThread.id,
              taskId: task.id,
              status: workerStatus,
              permissionId,
            },
          },
        },
      };
    }

    case "RecordWorkerFinished": {
      const worker = state.threads[command.workerThreadId];
      if (!worker || worker.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
        );
      }
      const nextThreadStatus: ThreadStatus =
        command.status === "done"
          ? "completed"
          : command.status === "blocked"
            ? "blocked"
            : "needs_input";
      const nextRevision = worker.revision + 1;

      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: worker.id,
          eventType: "WorkerFinished",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            threadId: worker.id,
            turnId: command.turnId ?? null,
            status: command.status,
            summary: command.summary,
            nextSteps: command.nextSteps ?? null,
            revision: nextRevision,
          },
        },
        makeThreadStatusEvent(ctx, command.projectId, worker.id, nextThreadStatus),
      );

      // Transition assigned task to "review" when worker reports done
      const assignedTask = Object.values(state.tasks).find(
        (t) => t.projectId === command.projectId && t.assignedThreadId === worker.id,
      );
      if (
        assignedTask &&
        command.status === "done" &&
        (assignedTask.status === "in_progress" || assignedTask.status === "queued")
      ) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "task",
          aggregateId: assignedTask.id,
          eventType: "TaskUpserted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            task: {
              ...assignedTask,
              status: "review",
              updatedAt: ctx.now,
            },
          },
        });
      }

      // Enqueue pointer notification into Coordinator's durable inbox
      const coord = findPrimaryCoordinatorThread(state, command.projectId);
      if (coord) {
        const inboxKind: InboxItemKind =
          command.status === "done" ? "worker_finished" : "worker_question";
        const supersededItemIds = findCoalescableInboxIds(state, coord.id, inboxKind, worker.id);
        const supersededSet = new Set(supersededItemIds);
        const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
        const inboxItem: CoordinatorInboxItem = {
          id: command.inboxItemId ?? ctx.nextId(),
          projectId: command.projectId,
          threadId: coord.id,
          kind: inboxKind,
          refId: worker.id,
          refRev: nextRevision,
          wakes: true,
          trustLevel: "trusted",
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: `[${command.status}] ${worker.title}: ${command.summary}`,
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: coord.id,
          eventType: "InboxItemEnqueued",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: inboxItem, supersededItemIds, pendingCount },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordWorkerCheckpoint": {
      const worker = state.threads[command.workerThreadId];
      if (!worker || worker.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: worker.id,
        eventType: "WorkerCheckpointRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: worker.id,
          turnId: command.turnId ?? null,
          summary: command.summary,
          nextSteps: command.nextSteps,
          revision: worker.revision + 1,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "EnqueueInboxItem": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const supersededItemIds = findCoalescableInboxIds(
        state,
        command.threadId,
        command.kind,
        command.refId,
      );
      const supersededSet = new Set(supersededItemIds);
      const pendingCount = countPendingInboxForThread(state, command.threadId, supersededSet) + 1;
      const item: CoordinatorInboxItem = {
        id: command.itemId,
        projectId: command.projectId,
        threadId: command.threadId,
        kind: command.kind,
        refId: command.refId,
        refRev: command.refRev,
        wakes: command.wakes,
        trustLevel: command.trustLevel ?? "trusted",
        status: "pending",
        deliveredTurnId: null,
        createdSeq: 0,
        ...(command.summary !== undefined ? { summary: command.summary } : {}),
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "InboxItemEnqueued",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { item, supersededItemIds, pendingCount },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "DeliverInboxBatch": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const deliverableIds: string[] = [];
      for (const id of command.itemIds) {
        const item = state.inboxItems[id];
        if (item && item.threadId === command.threadId && item.status === "pending") {
          deliverableIds.push(id);
        }
      }
      const deliverableSet = new Set(deliverableIds);
      const pendingCount = countPendingInboxForThread(state, command.threadId, deliverableSet);
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "InboxBatchDelivered",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId,
          turnId: command.turnId,
          itemIds: deliverableIds,
          pendingCount,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequeueInboxBatch": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const filterSet = command.itemIds ? new Set(command.itemIds) : null;
      const requeueIds: string[] = [];
      for (const item of Object.values(state.inboxItems)) {
        if (
          item.threadId === command.threadId &&
          item.status === "delivered" &&
          item.deliveredTurnId === command.deliveredTurnId &&
          (!filterSet || filterSet.has(item.id))
        ) {
          requeueIds.push(item.id);
        }
      }
      const pendingCount = countPendingInboxForThread(state, command.threadId) + requeueIds.length;
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "InboxBatchRequeued",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: command.threadId,
          deliveredTurnId: command.deliveredTurnId,
          itemIds: requeueIds,
          pendingCount,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordCoordinatorViolation": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const violation: CoordinatorViolation = {
        id: command.violationId,
        projectId: command.projectId,
        threadId: command.threadId,
        turnId: command.turnId ?? null,
        kind: command.kind,
        detail: command.detail,
        ...(command.revertedFiles !== undefined ? { revertedFiles: command.revertedFiles } : {}),
        createdAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "CoordinatorViolationRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { violation },
      });
      return finalizeDecision(state, events, outboxEffects);
    }
  }
}
