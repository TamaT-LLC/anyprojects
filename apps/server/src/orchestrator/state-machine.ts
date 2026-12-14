import {
  ALL_ROUTING_PRESETS,
  type ArenaGroup,
  type BtwChipItem,
  CHAT_SCOPE,
  type CircuitBreakerState,
  type Command,
  type CoordinatorInboxItem,
  type CoordinatorViolation,
  chatTitle,
  type DomainEvent,
  type EngineCircuitStatus,
  type EngineId,
  type FailoverSuggestion,
  type InboxItemKind,
  inferModelFamily,
  isHidden,
  isTrashExpired,
  isValidCronExpression,
  LIBRARY_NAME_MAX_LENGTH,
  type LibraryState,
  type ManageLibraryItemCommand,
  type MessageItem,
  type ModelFamily,
  newConversation,
  type OutboxEffect,
  type Permission,
  type Project,
  type ProjectRepository,
  type PullRequestInfo,
  type ReviewIndependence,
  type RoutingPreset,
  resolveSubscriptionConfigTrustLevel,
  resolveSubscriptionTrustLevel,
  type SharedContextDoc,
  type SharedContextDocName,
  type SharedContextEntry,
  type SharedContextProposal,
  type SharedContextSection,
  type SharedContextState,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type TaskItem,
  type Thread,
  type ThreadConflictInfo,
  type ThreadStatus,
  type ThreadWorktreeInfo,
  type ToolCallItem,
  type TrustLevel,
  type Turn,
  type TurnStatus,
} from "@anyprojects/contracts";

export const ENGINE_PRIORITY_ORDER: readonly EngineId[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
];
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1_000;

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

export interface PendingFailoverHandover {
  readonly suggestionId: string;
  readonly failedEngine: EngineId;
  readonly targetEngine: EngineId;
  readonly reason: string;
  readonly isAuto: boolean;
  readonly trustLevel: TrustLevel;
}

/** Maximum keys kept in each generation of a subscription's bounded dedupe window. */
export const MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS = 256;

export interface SubscriptionDedupeState {
  readonly current: Readonly<Record<string, string>>;
  readonly currentCount: number;
  readonly previous: Readonly<Record<string, string>>;
}

export interface OrchestratorState {
  readonly projects: Readonly<Record<string, Project>>;
  readonly repositories: Readonly<Record<string, ProjectRepository>>;
  readonly detachedRepositories: Readonly<Record<string, ProjectRepository>>;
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
  readonly btwChips: Readonly<Record<string, BtwChipItem>>;
  readonly arenas: Readonly<Record<string, ArenaGroup>>;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly failoverSuggestions: Readonly<Record<string, FailoverSuggestion>>;
  readonly pendingHandoverByThread: Readonly<Record<string, PendingFailoverHandover>>;
  /** Phase 5: subscriptions keyed by subscription id (all projects). */
  readonly subscriptions: Readonly<Record<string, SubscriptionRecord>>;
  /** Phase 5: bounded per-subscription trigger dedupe windows keyed by `subscriptionId`. */
  readonly subscriptionDedupeKeys: Readonly<Record<string, SubscriptionDedupeState>>;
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
  | "VERSION_CONFLICT"
  | "INVALID_PROFILE"
  | "NO_ROUTE"
  | "NO_INDEPENDENT_REVIEWER"
  | "STALE_REVIEW_AUTHOR_HISTORY"
  | "ESCALATION_EXHAUSTED";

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

/** 未指定は既定、null は Git なし。明示された ID を別の接続先に読み替えない。 */
export function selectRepository(
  state: OrchestratorState,
  projectId: string,
  repoId?: string | null,
): ProjectRepository | undefined {
  if (repoId === null) return undefined;
  if (repoId === undefined) {
    return Object.values(state.repositories).find((r) => r.projectId === projectId && r.isPrimary);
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

export function threadRepository(state: OrchestratorState, thread: Thread) {
  return selectRepository(state, thread.projectId, thread.repoId);
}

function sameCheckout(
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

function validateRepository(state: OrchestratorState, repo: ProjectRepository) {
  const previous = state.detachedRepositories[repo.id];
  if (
    typeof repo.id !== "string" ||
    !repo.id.trim() ||
    state.repositories[repo.id] ||
    (previous && !sameCheckout(previous, repo))
  ) {
    throw new OrchestratorError("ALREADY_EXISTS", "Repository ID is already in use");
  }
  if (!repo.rootPath.trim() || !repo.defaultBaseBranch.trim()) {
    throw new OrchestratorError("INVALID_STATE", "Repository path and base branch are required");
  }
}

/** 終了イベントは切断後でも元の作業先に記録する。 */
function turnRepositoryId(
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

export function isTurnActive(status: TurnStatus): boolean {
  return status === "requested" || status === "dispatched" || status === "streaming";
}

export function hasThreadStartedExecution(
  state: Pick<OrchestratorState, "threads" | "turns">,
  threadId: string,
): boolean {
  const thread = state.threads[threadId];
  if (!thread || thread.status === "queued" || thread.status === "awaiting_permission") {
    return false;
  }
  return Object.values(state.turns).some((turn) => turn.threadId === threadId);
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

export function createEmptyOrchestratorState(): OrchestratorState {
  return {
    projects: {},
    repositories: {},
    detachedRepositories: {},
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
    btwChips: {},
    arenas: {},
    engineCircuits: {},
    failoverSuggestions: {},
    pendingHandoverByThread: {},
    subscriptions: {},
    subscriptionDedupeKeys: {},
  };
}

/** Looks up an accepted trigger `inboxItemId` in the subscription's bounded dedupe window. */
export function getSubscriptionDedupeInboxItemId(
  state: Pick<OrchestratorState, "subscriptionDedupeKeys">,
  subscriptionId: string,
  dedupeKey: string,
): string | undefined {
  const bucket = state.subscriptionDedupeKeys[subscriptionId];
  if (!bucket) {
    return undefined;
  }
  if (Object.hasOwn(bucket.current, dedupeKey)) {
    return bucket.current[dedupeKey];
  }
  if (Object.hasOwn(bucket.previous, dedupeKey)) {
    return bucket.previous[dedupeKey];
  }
  return undefined;
}

export function recordSubscriptionDedupeKey(
  existing: SubscriptionDedupeState | undefined,
  dedupeKey: string,
  inboxItemId: string,
): SubscriptionDedupeState {
  if (!existing) {
    return {
      current: { [dedupeKey]: inboxItemId },
      currentCount: 1,
      previous: {},
    };
  }
  if (Object.hasOwn(existing.current, dedupeKey) || Object.hasOwn(existing.previous, dedupeKey)) {
    return existing;
  }
  if (existing.currentCount >= MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS) {
    return {
      current: { [dedupeKey]: inboxItemId },
      currentCount: 1,
      previous: existing.current,
    };
  }
  return {
    current: { ...existing.current, [dedupeKey]: inboxItemId },
    currentCount: existing.currentCount + 1,
    previous: existing.previous,
  };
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

export function countRunningWorkers(
  state: OrchestratorState,
  projectId: string,
  excludeThreadId?: string,
): number {
  let count = 0;
  for (const thread of Object.values(state.threads)) {
    if (
      thread.projectId !== projectId ||
      thread.role !== "worker" ||
      thread.id === excludeThreadId
    ) {
      continue;
    }
    if (thread.status === "running" || findActiveTurnForThread(state, thread.id) !== undefined) {
      count += 1;
    }
  }
  return count;
}

function syncBtwChipStatusForThread(
  btwChips: Readonly<Record<string, BtwChipItem>>,
  threadId: string,
  status: ThreadStatus,
): Readonly<Record<string, BtwChipItem>> {
  let nextBtwChips = btwChips;
  for (const chip of Object.values(btwChips)) {
    if (chip.workerThreadId === threadId && chip.status !== status) {
      if (nextBtwChips === btwChips) {
        nextBtwChips = { ...btwChips };
      }
      (nextBtwChips as Record<string, BtwChipItem>)[chip.id] = {
        ...chip,
        status,
      };
    }
  }
  return nextBtwChips;
}

function hasWorkerCapacityForFailover(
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
  const runningCount = countRunningWorkers(state, projectId);
  const occupiesWorkerSlot =
    thread.status === "running" || findActiveTurnForThread(state, threadId) !== undefined;
  if (replacingActiveTurn && occupiesWorkerSlot) {
    return runningCount <= project.maxConcurrentWorkers;
  }
  return runningCount < project.maxConcurrentWorkers;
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

const SUBSCRIPTION_NAME_MAX_CHARS = 200;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Inbox `refId` for a subscription trigger: unique per external event (never coalesced). */
export function buildSubscriptionInboxRefId(subscriptionId: string, dedupeKey: string): string {
  return `${subscriptionId}:${dedupeKey}`;
}

/** Resolves the Subscription that woke `turnId` (via inbox items delivered to that turn). */
export function findTurnSubscriptionId(state: OrchestratorState, turnId: string): string | null {
  for (const item of Object.values(state.inboxItems)) {
    if (item.kind === "subscription" && item.deliveredTurnId === turnId) {
      const sep = item.refId.indexOf(":");
      const subscriptionId = sep === -1 ? item.refId : item.refId.slice(0, sep);
      if (state.subscriptions[subscriptionId]) {
        return subscriptionId;
      }
    }
  }
  return null;
}

/** Pure validation of a subscription config (throws `OrchestratorError("INVALID_STATE")`). */
export function validateSubscriptionConfig(config: SubscriptionConfig): void {
  const fail = (message: string): never => {
    throw new OrchestratorError("INVALID_STATE", `Invalid subscription config: ${message}`);
  };
  const checkInterval = (seconds: number | undefined): void => {
    if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 10 || seconds > 86_400)) {
      fail("pollIntervalSeconds must be an integer between 10 and 86400");
    }
  };
  switch (config.source) {
    case "github_pr": {
      if (!GITHUB_REPO_PATTERN.test(config.repo)) {
        fail(`repo must be "owner/name" (got "${config.repo}")`);
      }
      if (!Array.isArray(config.events) || config.events.length === 0) {
        fail("github_pr requires at least one event");
      }
      checkInterval(config.pollIntervalSeconds);
      return;
    }
    case "github_ci": {
      if (!GITHUB_REPO_PATTERN.test(config.repo)) {
        fail(`repo must be "owner/name" (got "${config.repo}")`);
      }
      checkInterval(config.pollIntervalSeconds);
      return;
    }
    case "slack": {
      if (typeof config.channelId !== "string" || config.channelId.trim().length === 0) {
        fail("slack requires channelId");
      }
      return;
    }
    case "cron": {
      if (!isValidCronExpression(config.schedule)) {
        fail(`invalid 5-field cron schedule "${config.schedule}"`);
      }
      if (typeof config.prompt !== "string" || config.prompt.trim().length === 0) {
        fail("cron requires a non-empty prompt");
      }
      return;
    }
    default: {
      const unknownSource: never = config;
      fail(`unknown source ${String((unknownSource as { source?: unknown }).source)}`);
    }
  }
}

function plainValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, idx) => plainValuesEqual(item, b[idx]))
    );
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  if (keysA.length !== keysB.length) {
    return false;
  }
  return keysA.every((k) => Object.hasOwn(recB, k) && plainValuesEqual(recA[k], recB[k]));
}

export function subscriptionConfigsEqual(a: SubscriptionConfig, b: SubscriptionConfig): boolean {
  return plainValuesEqual(a, b);
}

function normalizeSubscriptionName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > SUBSCRIPTION_NAME_MAX_CHARS) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Subscription name must be 1-${SUBSCRIPTION_NAME_MAX_CHARS} characters`,
    );
  }
  return trimmed;
}

function buildSubscriptionInboxSummary(
  subscription: SubscriptionRecord,
  summary: string,
  body: string,
  url: string | undefined,
  trustLevel: TrustLevel,
): string {
  const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
  const head = `Subscription "${subscription.name}" (${subscription.source}): ${collapse(summary)}`;
  const urlPart = url ? ` <${url}>` : "";
  const bodyText = collapse(body);
  const label = trustLevel === "untrusted" ? "UNTRUSTED external data" : "body";
  const bodyPart = bodyText.length > 0 ? ` [${label}: ${bodyText}]` : "";
  return `${head}${urlPart}${bodyPart}`;
}

function requireSubscription(
  state: OrchestratorState,
  projectId: string,
  subscriptionId: string,
): SubscriptionRecord {
  const subscription = state.subscriptions[subscriptionId];
  if (!subscription || subscription.projectId !== projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Subscription ${subscriptionId} not found in project ${projectId}`,
    );
  }
  return subscription;
}

function getNextOrdinal(state: OrchestratorState, threadId: string, offset = 0): number {
  return (state.nextOrdinalByThread[threadId] ?? 0) + offset;
}

function getNextTurnOrdinal(state: OrchestratorState, threadId: string): number {
  let maxOrdinal = 0;
  for (const turn of Object.values(state.turns)) {
    if (
      turn.threadId === threadId &&
      typeof turn.ordinal === "number" &&
      turn.ordinal > maxOrdinal
    ) {
      maxOrdinal = turn.ordinal;
    }
  }
  return maxOrdinal + 1;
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
        repositories: repository
          ? { ...state.repositories, [repository.id]: repository }
          : state.repositories,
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

    case "RepositoryAttached":
    case "RepositoryDetached":
    case "PrimaryRepositoryChanged": {
      const { repository, primaryRepoId, resetCoordinatorIds } = event.payload;
      const repositories = { ...state.repositories };
      const detachedRepositories = { ...state.detachedRepositories };
      if (event.eventType === "RepositoryDetached") {
        delete repositories[repository.id];
        detachedRepositories[repository.id] = { ...repository, isPrimary: false };
      } else {
        delete detachedRepositories[repository.id];
        repositories[repository.id] = repository;
      }
      for (const repo of Object.values(repositories)) {
        if (repo.projectId === event.projectId && repo.isPrimary !== (repo.id === primaryRepoId)) {
          repositories[repo.id] = { ...repo, isPrimary: repo.id === primaryRepoId };
        }
      }
      const threads = { ...state.threads };
      const worktrees = { ...state.worktrees };
      for (const id of resetCoordinatorIds) {
        const thread = threads[id];
        if (thread)
          threads[id] = {
            ...thread,
            latestCheckpointRef: null,
            revision: thread.revision + 1,
            updatedAt: event.createdAt,
          };
        delete worktrees[id];
      }
      return { ...state, repositories, detachedRepositories, threads, worktrees };
    }
    case "LibraryItemChanged": {
      const { target, library, name } = event.payload;
      if (target.kind === "project") {
        const project = state.projects[event.projectId];
        if (!project) return state;
        return {
          ...state,
          projects: {
            ...state.projects,
            [project.id]: { ...project, name, library, updatedAt: event.createdAt },
          },
        };
      }
      const thread = state.threads[target.threadId];
      if (!thread) return state;
      return {
        ...state,
        threads: {
          ...state.threads,
          [thread.id]: {
            ...thread,
            title: name,
            library,
            revision: thread.revision + 1,
            updatedAt: event.createdAt,
          },
        },
      };
    }
    case "ChatLeft":
      // 旧購読先のカーソルを進める。所属の確定は同一コミットの ChatMoved で行う。
      return state;
    case "ChatMoved": {
      const { threadId, chatContextStart } = event.payload;
      const thread = state.threads[threadId];
      if (!thread) return state;
      return {
        ...state,
        threads: {
          ...state.threads,
          [threadId]: {
            ...thread,
            projectId: event.projectId,
            chatContextStart,
            revision: thread.revision + 1,
            updatedAt: event.createdAt,
          },
        },
      };
    }
    case "MainChatMigrated": {
      const { threadId, coordinator, title } = event.payload;
      const old = state.threads[threadId];
      if (!old) return state;
      const worktrees = { ...state.worktrees };
      const wt = worktrees[threadId];
      if (wt) {
        worktrees[coordinator.id] = { ...wt, threadId: coordinator.id };
        delete worktrees[threadId];
      }
      const inboxItems = { ...state.inboxItems };
      for (const item of Object.values(inboxItems)) {
        if (item.threadId === threadId) inboxItems[item.id] = { ...item, threadId: coordinator.id };
      }
      const btwChips = { ...state.btwChips };
      const threads = { ...state.threads };
      for (const child of Object.values(threads)) {
        if (child.parentThreadId !== threadId || child.role !== "worker") continue;
        threads[child.id] =
          child.origin === "fork"
            ? { ...child, forkFromSeq: child.forkFromSeq ?? event.payload.historyThroughSeq }
            : { ...child, parentThreadId: coordinator.id };
      }
      for (const chip of Object.values(btwChips)) {
        if (chip.threadId !== threadId) continue;
        btwChips[chip.id] = { ...chip, threadId: coordinator.id };
      }
      return {
        ...state,
        worktrees,
        inboxItems,
        btwChips,
        threads: {
          ...threads,
          [coordinator.id]: coordinator,
          [threadId]: {
            ...old,
            role: "chat",
            repoId: null,
            chatContextStart: 0,
            title,
            latestCheckpointRef: null,
            latestCheckpointSummary: null,
            finishSummary: null,
            finishNextSteps: null,
            conflictThreadIds: [],
            revision: old.revision + 1,
          },
        },
        nextOrdinalByThread: {
          ...state.nextOrdinalByThread,
          [coordinator.id]: event.payload.nextChipOrdinal,
        },
      };
    }
    case "ThreadCreated": {
      const { thread } = event.payload;
      const usedFamilies = mergeModelFamilies(
        thread.usedFamilies,
        inferModelFamily(thread.preferredEngine, thread.preferredModel),
        thread.routing?.family,
      );
      return {
        ...state,
        threads: {
          ...state.threads,
          [thread.id]: {
            ...thread,
            ...(thread.role === "worker" && thread.repoId === undefined
              ? { repoId: selectRepository(state, thread.projectId)?.id ?? null }
              : {}),
            usedFamilies,
          },
        },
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
      const usedFamilies = mergeModelFamilies(
        existing.usedFamilies,
        inferModelFamily(existing.preferredEngine, existing.preferredModel),
        inferModelFamily(event.payload.engine, event.payload.model),
      );
      let nextBtwChips = state.btwChips;
      for (const chip of Object.values(state.btwChips)) {
        if (chip.workerThreadId === existing.id && chip.engine !== event.payload.engine) {
          if (nextBtwChips === state.btwChips) {
            nextBtwChips = { ...state.btwChips };
          }
          (nextBtwChips as Record<string, BtwChipItem>)[chip.id] = {
            ...chip,
            engine: event.payload.engine,
          };
        }
      }
      const existingPendingHandover = state.pendingHandoverByThread[existing.id];
      let nextPendingHandoverByThread = state.pendingHandoverByThread;
      if (
        existingPendingHandover &&
        existingPendingHandover.targetEngine !== event.payload.engine
      ) {
        const cloned = { ...state.pendingHandoverByThread };
        delete cloned[existing.id];
        nextPendingHandoverByThread = cloned;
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
            usedFamilies,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          },
        },
        btwChips: nextBtwChips,
        pendingHandoverByThread: nextPendingHandoverByThread,
      };
    }

    case "ThreadStatusChanged": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      const nextBtwChips = syncBtwChipStatusForThread(
        state.btwChips,
        existing.id,
        event.payload.status,
      );
      let nextPendingHandoverByThread = state.pendingHandoverByThread;
      if (event.payload.status === "archived" && state.pendingHandoverByThread[existing.id]) {
        const cloned = { ...state.pendingHandoverByThread };
        delete cloned[existing.id];
        nextPendingHandoverByThread = cloned;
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
        btwChips: nextBtwChips,
        pendingHandoverByThread: nextPendingHandoverByThread,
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
      let nextPendingHandoverByThread = state.pendingHandoverByThread;
      if (state.pendingHandoverByThread[turn.threadId]) {
        const cloned = { ...state.pendingHandoverByThread };
        delete cloned[turn.threadId];
        nextPendingHandoverByThread = cloned;
      }
      return {
        ...state,
        turns: { ...state.turns, [turn.id]: turn },
        autonomousTurnsSinceUserByProject,
        pendingHandoverByThread: nextPendingHandoverByThread,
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
      let nextPendingHandoverByThread = state.pendingHandoverByThread;
      if (
        (event.payload.clearPendingHandover === true ||
          event.payload.reason === "cancelled_by_user") &&
        state.pendingHandoverByThread[existing.threadId]
      ) {
        const cloned = { ...state.pendingHandoverByThread };
        delete cloned[existing.threadId];
        nextPendingHandoverByThread = cloned;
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
        pendingHandoverByThread: nextPendingHandoverByThread,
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
      const existing = state.worktrees[worktree.threadId];
      if (existing && existing.repoId !== worktree.repoId) {
        const candidatePrimary = state.repositories[worktree.repoId]?.isPrimary ? 1 : 0;
        const existingPrimary = state.repositories[existing.repoId]?.isPrimary ? 1 : 0;
        const preferCandidate =
          candidatePrimary !== existingPrimary
            ? candidatePrimary > existingPrimary
            : worktree.repoId < existing.repoId;
        if (!preferCandidate) {
          return state;
        }
      }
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

    case "ProjectSettingsUpdated": {
      const { project } = event.payload;
      return {
        ...state,
        projects: {
          ...state.projects,
          [project.id]: project,
        },
      };
    }

    case "SubscriptionCreated":
    case "SubscriptionUpdated": {
      const { subscription } = event.payload;
      return {
        ...state,
        subscriptions: { ...state.subscriptions, [subscription.id]: subscription },
      };
    }

    case "SubscriptionDeleted": {
      const { subscriptionId } = event.payload;
      if (!state.subscriptions[subscriptionId]) {
        return state;
      }
      const nextSubscriptions: Record<string, SubscriptionRecord> = { ...state.subscriptions };
      delete nextSubscriptions[subscriptionId];
      if (!state.subscriptionDedupeKeys[subscriptionId]) {
        return { ...state, subscriptions: nextSubscriptions };
      }
      const nextDedupe: Record<string, SubscriptionDedupeState> = {
        ...state.subscriptionDedupeKeys,
      };
      delete nextDedupe[subscriptionId];
      return { ...state, subscriptions: nextSubscriptions, subscriptionDedupeKeys: nextDedupe };
    }

    case "SubscriptionTriggered": {
      const { subscription, trigger, inboxItemId } = event.payload;
      const nextSubscriptions = { ...state.subscriptions, [subscription.id]: subscription };
      if (inboxItemId === null) {
        return { ...state, subscriptions: nextSubscriptions };
      }
      const prevBucket = state.subscriptionDedupeKeys[subscription.id];
      const nextBucket = recordSubscriptionDedupeKey(prevBucket, trigger.dedupeKey, inboxItemId);
      if (nextBucket === prevBucket) {
        return { ...state, subscriptions: nextSubscriptions };
      }
      return {
        ...state,
        subscriptions: nextSubscriptions,
        subscriptionDedupeKeys: {
          ...state.subscriptionDedupeKeys,
          [subscription.id]: nextBucket,
        },
      };
    }

    case "WorkerRouted": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      const usedFamilies = mergeModelFamilies(
        existing.usedFamilies,
        inferModelFamily(existing.preferredEngine, existing.preferredModel),
        event.payload.routing.family,
      );
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            routing: event.payload.routing,
            usedFamilies,
            updatedAt: event.createdAt,
          },
        },
      };
    }

    case "BtwSpawned": {
      const { chip, ordinal } = event.payload;
      const currentNext = state.nextOrdinalByThread[chip.threadId] ?? 0;
      return {
        ...state,
        btwChips: {
          ...state.btwChips,
          [chip.id]: chip,
        },
        nextOrdinalByThread: {
          ...state.nextOrdinalByThread,
          [chip.threadId]: Math.max(currentNext, ordinal + 1),
        },
      };
    }

    case "ArenaStarted":
    case "ArenaUpdated":
    case "ArenaWinnerAdopted":
    case "ArenaDiscarded": {
      const { arena } = event.payload;
      const repoId =
        arena.repoId ??
        state.arenas[arena.id]?.repoId ??
        selectRepository(state, arena.projectId)?.id;
      return {
        ...state,
        arenas: {
          ...state.arenas,
          [arena.id]: !arena.repoId && repoId ? { ...arena, repoId } : arena,
        },
      };
    }

    case "ReminderScheduled": {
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
            status: "reminded",
            remindAt: event.payload.remindAt,
            remindNote: event.payload.note,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          },
        },
        btwChips: syncBtwChipStatusForThread(state.btwChips, existing.id, "reminded"),
      };
    }

    case "ReminderCancelled": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      const nextStatus: ThreadStatus = existing.status === "reminded" ? "idle" : existing.status;
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            status: nextStatus,
            remindAt: null,
            remindNote: null,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          },
        },
        btwChips: syncBtwChipStatusForThread(state.btwChips, existing.id, nextStatus),
      };
    }

    case "ReminderTriggered": {
      const existing = state.threads[event.payload.threadId];
      if (!existing) {
        return state;
      }
      const nextStatus: ThreadStatus = existing.status === "reminded" ? "idle" : existing.status;
      return {
        ...state,
        threads: {
          ...state.threads,
          [existing.id]: {
            ...existing,
            status: nextStatus,
            remindAt: null,
            remindNote: null,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          },
        },
        btwChips: syncBtwChipStatusForThread(state.btwChips, existing.id, nextStatus),
      };
    }

    case "EngineCircuitUpdated": {
      const { circuit } = event.payload;
      return {
        ...state,
        engineCircuits: {
          ...state.engineCircuits,
          [circuit.engine]: circuit,
        },
      };
    }

    case "FailoverSuggested":
    case "FailoverResolved": {
      const { suggestion } = event.payload;
      let nextPendingHandoverByThread = state.pendingHandoverByThread;
      if (suggestion.status === "accepted" && suggestion.suggestedEngine !== null) {
        nextPendingHandoverByThread = {
          ...state.pendingHandoverByThread,
          [suggestion.threadId]: {
            suggestionId: suggestion.id,
            failedEngine: suggestion.failedEngine,
            targetEngine: suggestion.suggestedEngine,
            reason: suggestion.reason,
            isAuto: event.eventType === "FailoverSuggested",
            trustLevel:
              suggestion.trustLevel ?? resolveFailoverTrustLevel(state, suggestion.threadId),
          },
        };
      } else if (
        suggestion.status === "dismissed" &&
        state.pendingHandoverByThread[suggestion.threadId]?.suggestionId === suggestion.id
      ) {
        const cloned = { ...state.pendingHandoverByThread };
        delete cloned[suggestion.threadId];
        nextPendingHandoverByThread = cloned;
      }
      return {
        ...state,
        failoverSuggestions: {
          ...state.failoverSuggestions,
          [suggestion.id]: suggestion,
        },
        pendingHandoverByThread: nextPendingHandoverByThread,
      };
    }
  }
}

function resolveFailoverTrustLevel(
  state: OrchestratorState,
  threadId: string,
  preferredTurnId?: string | null,
): TrustLevel {
  if (preferredTurnId) {
    const preferredTurn = state.turns[preferredTurnId];
    if (preferredTurn && preferredTurn.threadId === threadId) {
      return preferredTurn.trustLevel;
    }
  }
  const activeTurn = findActiveTurnForThread(state, threadId);
  if (activeTurn) {
    return activeTurn.trustLevel;
  }
  let latestTurn: Turn | undefined;
  for (const turn of Object.values(state.turns)) {
    if (turn.threadId === threadId && (!latestTurn || turn.startedAt >= latestTurn.startedAt)) {
      latestTurn = turn;
    }
  }
  return latestTurn?.trustLevel ?? "trusted";
}

function emitFailoverHandoverTurn(
  state: OrchestratorState,
  ctx: DecisionContext,
  options: {
    readonly projectId: string;
    readonly threadId: string;
    readonly failedEngine: EngineId;
    readonly targetEngine: EngineId;
    readonly isAuto: boolean;
    readonly trustLevel?: TrustLevel;
    readonly failoverTurnId?: string;
    readonly failoverUserMessageId?: string;
  },
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): void {
  const turnId = options.failoverTurnId ?? ctx.nextId();
  const userMessageId = options.failoverUserMessageId ?? ctx.nextId();
  const handoverText = options.isAuto
    ? `Auto-failover from ${options.failedEngine} (quota exceeded) to ${options.targetEngine}. Continue from the current worktree and latest checkpoint.`
    : `Failover accepted: switching from ${options.failedEngine} to ${options.targetEngine}. Continue from the current worktree and latest checkpoint.`;
  const ordinal = getNextOrdinal(state, options.threadId);
  const turn: Turn = {
    id: turnId,
    threadId: options.threadId,
    engineSessionId: null,
    triggerKind: "handover",
    trustLevel: options.trustLevel ?? "trusted",
    status: "requested",
    ordinal: getNextTurnOrdinal(state, options.threadId),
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
    id: userMessageId,
    threadId: options.threadId,
    turnId: turn.id,
    role: "user",
    status: "complete",
    text: handoverText,
    ordinal,
    createdAt: ctx.now,
  };
  events.push(
    {
      eventId: ctx.nextId(),
      projectId: options.projectId,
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
      projectId: options.projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "MessageStarted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: userMessage, ordinal },
    },
    makeThreadStatusEvent(ctx, options.projectId, options.threadId, "running"),
  );
  maybeReopenReadyArenaForThread(state, ctx, options.projectId, options.threadId, events);
  outboxEffects.push({
    id: ctx.nextId(),
    projectId: options.projectId,
    effectType: "START_TURN",
    idempotencyClass: "at-most-once",
    payload: {
      threadId: options.threadId,
      turnId: turn.id,
      userMessageId: userMessage.id,
      text: handoverText,
    },
  });
}

function maybeEmitPendingFailoverHandover(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadId: string,
  endingTurnId: string,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): boolean {
  const pending = state.pendingHandoverByThread[threadId];
  if (!pending) {
    return false;
  }
  const thread = state.threads[threadId];
  if (
    !thread ||
    thread.status === "archived" ||
    thread.preferredEngine !== pending.targetEngine ||
    (thread.repoId && !state.repositories[thread.repoId])
  ) {
    return false;
  }
  const suggestion = state.failoverSuggestions[pending.suggestionId];
  if (suggestion?.status !== "accepted") {
    return false;
  }
  const hasOtherActiveTurn = Object.values(state.turns).some(
    (t) => t.threadId === threadId && t.id !== endingTurnId && isTurnActive(t.status),
  );
  if (hasOtherActiveTurn) {
    return false;
  }
  if (!hasWorkerCapacityForFailover(state, projectId, threadId, endingTurnId !== "")) {
    return false;
  }
  if (!canDispatchEngine(state.engineCircuits, pending.targetEngine, ctx.now)) {
    return false;
  }
  emitFailoverHandoverTurn(
    state,
    ctx,
    {
      projectId,
      threadId,
      failedEngine: pending.failedEngine,
      targetEngine: pending.targetEngine,
      isAuto: pending.isAuto,
      trustLevel: pending.trustLevel,
    },
    events,
    outboxEffects,
  );
  return true;
}

function maybeReopenReadyArenaForThread(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadId: string,
  events: DomainEvent[],
): void {
  const thread = state.threads[threadId];
  if (!thread?.arenaGroupId) {
    return;
  }
  const arena = state.arenas[thread.arenaGroupId];
  if (arena?.status !== "ready") {
    return;
  }
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: arena.repoId ?? null,
    aggregateKind: "arena",
    aggregateId: arena.id,
    eventType: "ArenaUpdated",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      arena: {
        ...arena,
        status: "running",
        updatedAt: ctx.now,
      },
    },
  });
}

function maybeEmitArenaReadyEvent(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  updatedThreadId: string,
  updatedStatus: ThreadStatus,
  events: DomainEvent[],
  endingTurnId?: string,
): void {
  const thread = state.threads[updatedThreadId];
  if (!thread?.arenaGroupId) {
    return;
  }
  const arena = state.arenas[thread.arenaGroupId];
  if (arena?.status !== "running") {
    return;
  }
  const isSettled = (status: ThreadStatus): boolean =>
    status === "completed" ||
    status === "failed" ||
    status === "blocked" ||
    status === "needs_input" ||
    status === "reminded" ||
    status === "idle" ||
    status === "archived";

  const hasOtherActiveTurn = (tid: string): boolean =>
    Object.values(state.turns).some(
      (t) => t.threadId === tid && t.id !== endingTurnId && isTurnActive(t.status),
    );

  const allSettled = arena.workerThreadIds.every((tid) => {
    const st = tid === updatedThreadId ? updatedStatus : state.threads[tid]?.status;
    return st !== undefined && isSettled(st) && !hasOtherActiveTurn(tid);
  });
  if (allSettled) {
    events.push({
      eventId: ctx.nextId(),
      projectId,
      repoId: arena.repoId ?? null,
      aggregateKind: "arena",
      aggregateId: arena.id,
      eventType: "ArenaUpdated",
      eventVersion: 2,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        arena: {
          ...arena,
          status: "ready",
          updatedAt: ctx.now,
        },
      },
    });
  }
}

function mergeModelFamilies(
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

function collectThreadFamilyHistory(thread: Thread): ModelFamily[] {
  return mergeModelFamilies(
    thread.usedFamilies,
    inferModelFamily(thread.preferredEngine, thread.preferredModel),
    thread.routing?.family,
  );
}

function emitRoutingUpdatesForEngineSwitch(
  state: OrchestratorState,
  ctx: DecisionContext,
  thread: Thread,
  nextEngine: EngineId,
  nextModel: string | null,
  nextEffort: string | null,
  events: DomainEvent[],
): void {
  const newFamily = inferModelFamily(nextEngine, nextModel);

  if (thread.routing) {
    if (thread.routing.slot === "review" && thread.routing.reviewOfThreadId) {
      const targetThread = state.threads[thread.routing.reviewOfThreadId];
      const targetFamilies = new Set<ModelFamily>(thread.routing.reviewAuthorFamilies ?? []);
      if (targetThread) {
        for (const family of collectThreadFamilyHistory(targetThread)) {
          targetFamilies.add(family);
        }
      }
      const nextIndependence: ReviewIndependence = targetFamilies.has(newFamily)
        ? "degraded"
        : "independent";
      const nextReviewAuthorFamilies = Array.from(targetFamilies);
      events.push({
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "WorkerRouted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          routing: {
            ...thread.routing,
            engine: nextEngine,
            model: nextModel,
            effort: nextEffort,
            family: newFamily,
            independence: nextIndependence,
            reviewAuthorFamilies: nextReviewAuthorFamilies,
          },
        },
      });
    } else if (
      thread.routing.engine !== nextEngine ||
      thread.routing.model !== nextModel ||
      thread.routing.effort !== nextEffort ||
      thread.routing.family !== newFamily
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: thread.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "WorkerRouted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          routing: {
            ...thread.routing,
            engine: nextEngine,
            model: nextModel,
            effort: nextEffort,
            family: newFamily,
          },
        },
      });
    }
  }

  for (const candidate of Object.values(state.threads)) {
    if (
      candidate.id === thread.id ||
      candidate.projectId !== thread.projectId ||
      candidate.routing?.slot !== "review" ||
      candidate.routing.reviewOfThreadId !== thread.id
    ) {
      continue;
    }
    const existingFamilies = candidate.routing.reviewAuthorFamilies ?? [];
    const targetFamilies = new Set<ModelFamily>(existingFamilies);
    for (const family of collectThreadFamilyHistory(thread)) {
      targetFamilies.add(family);
    }
    targetFamilies.add(newFamily);
    const nextIndependence: ReviewIndependence = targetFamilies.has(candidate.routing.family)
      ? "degraded"
      : "independent";
    if (
      targetFamilies.size !== existingFamilies.length ||
      nextIndependence !== candidate.routing.independence
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId: candidate.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: candidate.id,
        eventType: "WorkerRouted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: candidate.id,
          routing: {
            ...candidate.routing,
            reviewAuthorFamilies: Array.from(targetFamilies),
            independence: nextIndependence,
          },
        },
      });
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

function isChatId(value: string): boolean {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function chatMoveEvents(
  state: OrchestratorState,
  thread: Thread,
  target: string,
  ctx: DecisionContext,
): DomainEvent[] {
  const { projectId, id: threadId } = thread;
  const base = {
    repoId: null,
    aggregateKind: "thread" as const,
    aggregateId: threadId,
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  };
  return [
    { ...base, eventId: ctx.nextId(), projectId, eventType: "ChatLeft", payload: { threadId } },
    {
      ...base,
      eventId: ctx.nextId(),
      projectId: target,
      eventType: "ChatMoved",
      payload: {
        threadId,
        previousProjectId: projectId === CHAT_SCOPE ? null : projectId,
        // 未所属の会話は所属後も引き継ぐ。離脱時は元の Project の情報を再注入しない。
        chatContextStart:
          projectId === CHAT_SCOPE
            ? (thread.chatContextStart ?? 0)
            : getNextOrdinal(state, threadId),
      },
    },
  ];
}

/** プロジェクト全体の確認でも、過去のターンや承認を会話ごとに走査しない。 */
function hasUnfinishedWork(state: OrchestratorState, threads: readonly Thread[]): boolean {
  const ids = new Set(threads.map((thread) => thread.id));
  return (
    threads.some(
      (thread) =>
        ["running", "queued", "awaiting_permission"].includes(thread.status) ||
        !!state.pendingHandoverByThread[thread.id],
    ) ||
    Object.values(state.turns).some(
      (turn) => isTurnActive(turn.status) && ids.has(turn.threadId),
    ) ||
    Object.values(state.permissions).some((p) => p.status === "pending" && ids.has(p.threadId)) ||
    Object.values(state.failoverSuggestions).some(
      (s) => s.status === "pending" && ids.has(s.threadId),
    )
  );
}

function decideLibraryChange(
  state: OrchestratorState,
  command: ManageLibraryItemCommand,
  ctx: DecisionContext,
): DecisionResult {
  const { projectId, target, action, expectedVersion } = command;
  if (typeof projectId !== "string" || !projectId || !target || !action)
    throw new OrchestratorError("INVALID_STATE", "Choose a chat or project and an action.");
  const project = Object.hasOwn(state.projects, projectId) ? state.projects[projectId] : undefined;
  const chat =
    target.kind === "chat" && typeof target.threadId === "string"
      ? state.threads[target.threadId]
      : undefined;
  if (target.kind === "project") {
    if (!project) throw new OrchestratorError("NOT_FOUND", "Project not found.");
  } else if (
    target.kind !== "chat" ||
    chat?.role !== "chat" ||
    chat.projectId !== projectId ||
    (projectId !== CHAT_SCOPE && (!project || isHidden(project)))
  ) {
    throw new OrchestratorError("NOT_FOUND", "This chat is no longer here.");
  }

  const current = chat ?? project;
  if (!current || (current.library && isTrashExpired(current.library, ctx.now)))
    throw new OrchestratorError("NOT_FOUND", "This item is no longer available.");
  if (expectedVersion !== (current.library?.version ?? 0))
    throw new OrchestratorError("VERSION_CONFLICT", "This item changed. Reopen the menu.");

  let name = chat?.title ?? project?.name ?? "";
  let status: LibraryState["status"] = "active";
  const events: DomainEvent[] = [];
  if (action.kind === "restore") {
    if (!isHidden(current))
      throw new OrchestratorError("INVALID_STATE", "This item is already in the sidebar.");
  } else if (
    isHidden(current) &&
    !(action.kind === "trash" && current.library?.status === "archived")
  ) {
    throw new OrchestratorError("INVALID_STATE", "Restore this item first.");
  } else if (action.kind === "rename") {
    name = typeof action.name === "string" ? action.name.trim() : "";
    if (
      !name ||
      name.length > LIBRARY_NAME_MAX_LENGTH ||
      /[\r\n]/.test(name) ||
      name.includes("\0")
    )
      throw new OrchestratorError("INVALID_STATE", "Enter a valid, single-line name.");
  } else if (action.kind === "archive" || action.kind === "trash") {
    const affected = chat
      ? [chat]
      : Object.values(state.threads).filter((t) => t.projectId === projectId);
    if (hasUnfinishedWork(state, affected))
      throw new OrchestratorError(
        "THREAD_BUSY",
        "Finish running work and resolve pending requests first.",
      );
    status = action.kind === "archive" ? "archived" : "trashed";
    if (action.kind === "trash" && !chat) {
      if (action.chats !== "keep" && action.chats !== "trash")
        throw new OrchestratorError("INVALID_STATE", "Choose what to do with the project's chats.");
      // プロジェクトごと隠せば、復元時に個別のアーカイブ状態や期限もそのまま戻る。
      // 残す場合だけ所属を外す。通常の移動と同じ境界でセッションを切り替える。
      if (action.chats === "keep") {
        for (const thread of affected) {
          if (
            thread.role === "chat" &&
            !(thread.library && isTrashExpired(thread.library, ctx.now))
          )
            events.push(...chatMoveEvents(state, thread, CHAT_SCOPE, ctx));
        }
      }
    }
  } else {
    throw new OrchestratorError("INVALID_STATE", "Unknown library action.");
  }

  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: chat ? "thread" : "project",
    aggregateId: current.id,
    eventType: "LibraryItemChanged",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      operation: action.kind,
      target: chat ? { kind: "chat", threadId: chat.id } : { kind: "project" },
      name,
      library: { status, version: expectedVersion + 1, changedAt: ctx.now },
    },
  });
  return finalizeDecision(state, events, []);
}

function assertChatCanMove(state: OrchestratorState, chat: Thread): void {
  if (hasUnfinishedWork(state, [chat]))
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Finish the turn and resolve pending requests before moving this chat.",
    );
  if (chat.projectId === CHAT_SCOPE) return;
  if (
    Object.values(state.threads).some(
      (t) =>
        t.projectId === chat.projectId &&
        t.role === "worker" &&
        (["running", "queued", "awaiting_permission"].includes(t.status) ||
          !!findActiveTurnForThread(state, t.id) ||
          !!state.pendingHandoverByThread[t.id]),
    )
  )
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Wait for this project's workers to finish before moving the chat.",
    );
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

  if (command.type === "ManageLibraryItem") return decideLibraryChange(state, command, ctx);
  if (
    isHidden(state.projects[command.projectId]) ||
    ("threadId" in command && command.threadId && isHidden(state.threads[command.threadId])) ||
    ("sourceThreadId" in command &&
      command.sourceThreadId &&
      isHidden(state.threads[command.sourceThreadId]))
  )
    throw new OrchestratorError("INVALID_STATE", "Restore this item before continuing.");

  switch (command.type) {
    case "StartChat": {
      const { projectId, threadId, turnId, userMessageId, engine } = command;
      if (
        projectId !== CHAT_SCOPE &&
        (typeof projectId !== "string" || !Object.hasOwn(state.projects, projectId))
      )
        throw new OrchestratorError("NOT_FOUND", "Project not found");
      if (
        !isChatId(threadId) ||
        !isChatId(turnId) ||
        !isChatId(userMessageId) ||
        !ENGINE_PRIORITY_ORDER.includes(engine) ||
        typeof command.text !== "string" ||
        !command.text.trim() ||
        (command.model !== undefined && typeof command.model !== "string") ||
        (command.effort !== undefined && typeof command.effort !== "string")
      )
        throw new OrchestratorError(
          "INVALID_STATE",
          "Specify a message, engine and valid chat IDs",
        );
      if (state.threads[threadId])
        throw new OrchestratorError("ALREADY_EXISTS", "Chat already exists");
      const text = command.text.trim();
      const thread: Thread = {
        ...newConversation(
          {
            id: threadId,
            projectId,
            role: "chat",
            title: chatTitle(text),
            preferredEngine: engine,
          },
          ctx.now,
        ),
        preferredModel: command.model?.trim() || null,
        preferredEffort: command.effort?.trim() || null,
      };
      const created: DomainEvent = {
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: threadId,
        eventType: "ThreadCreated",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { thread },
      };
      // 最初の発話にも通常のターン状態機械と at-most-once 制約を適用する。
      const first = decide(
        applyEventToState(state, created),
        { type: "SendPrompt", projectId, threadId, turnId, userMessageId, text },
        ctx,
      );
      return { ...first, events: [created, ...first.events] };
    }

    case "MoveChat": {
      const { threadId, projectId, destination } = command;
      const thread = state.threads[threadId];
      if (typeof threadId !== "string" || thread?.role !== "chat" || thread.projectId !== projectId)
        throw new OrchestratorError("NOT_FOUND", "This chat is no longer here");
      if (command.expectedRevision !== undefined && command.expectedRevision !== thread.revision)
        throw new OrchestratorError("VERSION_CONFLICT", "Chat changed. Reopen the move menu.");
      assertChatCanMove(state, thread);
      if (!destination || !["project", "new", "unfiled"].includes(destination.kind))
        throw new OrchestratorError("INVALID_STATE", "Choose a chat destination");
      const target = destination.kind === "unfiled" ? CHAT_SCOPE : destination.projectId;
      if (
        typeof target !== "string" ||
        target === projectId ||
        (destination.kind !== "unfiled" && (!target || target === CHAT_SCOPE))
      )
        throw new OrchestratorError("INVALID_STATE", "Choose a different destination");
      if (destination.kind === "new") {
        if (
          !isChatId(destination.projectId) ||
          !isChatId(destination.primaryThreadId) ||
          typeof destination.name !== "string"
        )
          throw new OrchestratorError("INVALID_STATE", "Invalid project details");
        const project = decide(
          state,
          {
            type: "CreateProject",
            projectId: target,
            primaryThreadId: destination.primaryThreadId,
            name: destination.name.trim(),
            defaultCoordinatorEngine: thread.preferredEngine,
            defaultWorkerEngine: "codex",
          },
          ctx,
        );
        events.push(...project.events);
      } else if (
        destination.kind === "project" &&
        (!Object.hasOwn(state.projects, target) || isHidden(state.projects[target]))
      ) {
        throw new OrchestratorError("NOT_FOUND", "Destination project not found");
      }
      events.push(...chatMoveEvents(state, thread, target, ctx));
      return finalizeDecision(state, events, outboxEffects);
    }
    case "CreateProject": {
      if (
        typeof command.projectId !== "string" ||
        !command.projectId ||
        command.projectId === CHAT_SCOPE
      )
        throw new OrchestratorError("INVALID_STATE", "Reserved project ID");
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
        routingPreset: "balanced",
        requireIndependentReview: true,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      if (!project.name.trim() || state.threads[command.primaryThreadId]) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Provide a project name and a unique thread ID",
        );
      }
      const repository: ProjectRepository | null = command.rootPath
        ? {
            id: command.repoId ?? ctx.nextId(),
            projectId: command.projectId,
            rootPath: command.rootPath,
            ...(command.checkoutIdentity ? { checkoutIdentity: command.checkoutIdentity } : {}),
            defaultBaseBranch: command.defaultBaseBranch ?? "main",
            isPrimary: true,
          }
        : null;
      if (repository) validateRepository(state, repository);
      const primaryThread = newConversation(
        {
          id: command.primaryThreadId,
          projectId: command.projectId,
          role: "coordinator",
          title: "Coordinator",
          preferredEngine: command.defaultCoordinatorEngine,
        },
        ctx.now,
      );

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repository?.id ?? null,
        aggregateKind: "project",
        aggregateId: command.projectId,
        eventType: "ProjectCreated",
        eventVersion: repository ? 1 : 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { project, repository, primaryThread },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "AttachRepository":
    case "DetachRepository":
    case "SetPrimaryRepository": {
      const { projectId } = command;
      if (!state.projects[projectId]) throw new OrchestratorError("NOT_FOUND", "Project not found");
      const previousId = selectRepository(state, projectId)?.id ?? null;
      let primaryRepoId = previousId;
      let repository: ProjectRepository;
      const connected = Object.values(state.repositories).filter((r) => r.projectId === projectId);
      if (command.type === "AttachRepository") {
        if (connected.some((r) => r.rootPath === command.rootPath)) {
          throw new OrchestratorError("ALREADY_EXISTS", "This repository is already connected");
        }
        const prior = Object.values(state.detachedRepositories).find((r) =>
          sameCheckout(r, command),
        );
        repository = {
          id: prior?.id ?? command.repoId,
          projectId,
          rootPath: command.rootPath,
          ...(command.checkoutIdentity ? { checkoutIdentity: command.checkoutIdentity } : {}),
          defaultBaseBranch: command.defaultBaseBranch,
          isPrimary: previousId === null,
        };
        validateRepository(state, repository);
        primaryRepoId ??= repository.id;
      } else {
        const selected =
          typeof command.repoId === "string" ? state.repositories[command.repoId] : undefined;
        if (!selected || selected.projectId !== projectId) {
          throw new OrchestratorError("NOT_FOUND", "Repository not found in this project");
        }
        repository = selected;
        if (command.type === "SetPrimaryRepository") {
          primaryRepoId = selected.id;
        } else {
          const busy = Object.values(state.threads).some(
            (t) =>
              t.projectId === projectId &&
              t.role === "worker" &&
              t.repoId === selected.id &&
              (findActiveTurnForThread(state, t.id) ||
                t.status === "queued" ||
                t.status === "awaiting_permission" ||
                (t.arenaGroupId &&
                  ["running", "ready"].includes(state.arenas[t.arenaGroupId]?.status ?? ""))),
          );
          if (busy)
            throw new OrchestratorError(
              "INVALID_STATE",
              "Finish pending work or comparisons before disconnecting this repository",
            );
          if (selected.isPrimary)
            primaryRepoId =
              connected
                .map((r) => r.id)
                .filter((id) => id !== selected.id)
                .sort()[0] ?? null;
        }
      }
      const resetCoordinatorIds =
        previousId === primaryRepoId
          ? []
          : Object.values(state.threads)
              .filter((t) => t.projectId === projectId && t.role === "coordinator")
              .map((t) => t.id);
      if (resetCoordinatorIds.some((id) => findActiveTurnForThread(state, id))) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Wait for Main chat to finish before changing its repository",
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: repository.id,
        aggregateKind: "project",
        aggregateId: projectId,
        eventType:
          command.type === "AttachRepository"
            ? "RepositoryAttached"
            : command.type === "DetachRepository"
              ? "RepositoryDetached"
              : "PrimaryRepositoryChanged",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { repository, primaryRepoId, resetCoordinatorIds },
      });
      return finalizeDecision(state, events, outboxEffects);
    }
    case "CreateThread": {
      if (command.role === "chat")
        throw new OrchestratorError("INVALID_STATE", "Use StartChat to create a conversation");
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (state.threads[command.threadId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `Thread ${command.threadId} already exists`);
      }
      if (command.role === "coordinator" && command.repoId !== undefined) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Coordinator threads always use the primary repository",
        );
      }
      const repo = selectRepository(state, command.projectId, command.repoId);
      const thread: Thread = {
        id: command.threadId,
        ...(command.role === "worker" ? { repoId: repo?.id ?? null } : {}),
        ...(repo && command.createWorktree ? { requiresWorktree: true } : {}),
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
        repoId: repo?.id ?? null,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        eventType: "ThreadCreated",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { thread },
      });
      if (command.createWorktree && repo) {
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
      emitRoutingUpdatesForEngineSwitch(
        state,
        ctx,
        thread,
        command.engine,
        command.model ?? null,
        command.effort ?? null,
        events,
      );
      if (command.engine !== thread.preferredEngine) {
        for (const suggestion of Object.values(state.failoverSuggestions)) {
          if (
            suggestion.projectId === command.projectId &&
            suggestion.threadId === thread.id &&
            suggestion.status === "pending"
          ) {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "failover",
              aggregateId: suggestion.id,
              eventType: "FailoverResolved",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                suggestion: {
                  ...suggestion,
                  status: "dismissed",
                  resolvedAt: ctx.now,
                },
              },
            });
          }
        }
      }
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
      threadRepository(state, thread);
      if (thread.status === "archived") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot send prompt to archived thread ${thread.id}`,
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

      if (command.promoteTaskId || command.promoteQueued) {
        if (
          thread.status !== "queued" &&
          thread.status !== "awaiting_permission" &&
          thread.status !== "idle"
        ) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Cannot promote worker ${thread.id} from status "${thread.status}"`,
          );
        }
        if (command.promoteTaskId) {
          const promotedTask = state.tasks[command.promoteTaskId];
          if (
            !promotedTask ||
            promotedTask.projectId !== command.projectId ||
            (promotedTask.status !== "queued" && promotedTask.status !== "in_progress")
          ) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Cannot promote cancelled or invalid task ${command.promoteTaskId}`,
            );
          }
        }
        const hostProject = state.projects[command.projectId];
        if (
          hostProject &&
          countRunningWorkers(state, command.projectId) >= hostProject.maxConcurrentWorkers
        ) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Project ${command.projectId} is already at maxConcurrentWorkers=${hostProject.maxConcurrentWorkers}`,
          );
        }
      } else {
        if (thread.status === "awaiting_permission") {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Cannot send prompt to thread ${thread.id} while awaiting permission approval`,
          );
        }
        if (thread.role === "worker") {
          const hostProject = state.projects[command.projectId];
          if (
            hostProject &&
            countRunningWorkers(state, command.projectId, thread.id) >=
              hostProject.maxConcurrentWorkers
          ) {
            throw new OrchestratorError(
              "THREAD_BUSY",
              `Project ${command.projectId} is already at maxConcurrentWorkers=${hostProject.maxConcurrentWorkers}`,
            );
          }
        }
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
        ordinal: getNextTurnOrdinal(state, command.threadId),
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
      maybeReopenReadyArenaForThread(state, ctx, command.projectId, command.threadId, events);

      if (command.promoteTaskId) {
        const task = state.tasks[command.promoteTaskId];
        if (task && task.projectId === command.projectId && task.status === "queued") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: task.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: {
                ...task,
                status: "in_progress",
                updatedAt: ctx.now,
              },
            },
          });
        }
      }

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
        repoId: turnRepositoryId(state, command),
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
      // Never downgrade: an untrusted turn always raises untrusted permissions.
      const permissionTrustLevel: TrustLevel =
        command.trustLevel === "untrusted" || turn.trustLevel === "untrusted"
          ? "untrusted"
          : "trusted";
      const permissionSubscriptionId =
        command.subscriptionId ??
        (permissionTrustLevel === "untrusted" ? findTurnSubscriptionId(state, turn.id) : null);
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
        ...(permissionTrustLevel === "untrusted" || command.trustLevel !== undefined
          ? { trustLevel: permissionTrustLevel }
          : {}),
        ...(command.origin !== undefined ? { origin: command.origin } : {}),
        ...(permissionSubscriptionId ? { subscriptionId: permissionSubscriptionId } : {}),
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
      if (!permission || state.threads[permission.threadId]?.projectId !== command.projectId) {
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
      if (
        !turn ||
        turn.threadId !== command.threadId ||
        state.threads[command.threadId]?.projectId !== command.projectId
      ) {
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

      const isExplicitCancel = command.type === "CancelTurn";
      const preservePendingHandover =
        command.type === "InterruptTurn" && command.preservePendingHandover === true;
      const reason = isExplicitCancel ? (command.reason ?? "cancelled_by_user") : command.reason;

      const currentThreadStatus = state.threads[turn.threadId]?.status;
      const nextThreadStatus: ThreadStatus =
        currentThreadStatus === "archived" ? "archived" : "idle";
      events.push({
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
          ...(isExplicitCancel ? { clearPendingHandover: true } : {}),
        },
      });
      if (nextThreadStatus !== "archived") {
        const postInterruptState = events.reduce((acc, ev) => applyEventToState(acc, ev), state);
        const handedOver =
          isExplicitCancel || preservePendingHandover
            ? false
            : maybeEmitPendingFailoverHandover(
                postInterruptState,
                ctx,
                command.projectId,
                turn.threadId,
                turn.id,
                events,
                outboxEffects,
              );
        if (!handedOver) {
          events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "idle"));
          maybeEmitArenaReadyEvent(
            state,
            ctx,
            command.projectId,
            turn.threadId,
            nextThreadStatus,
            events,
            turn.id,
          );
        }
      } else {
        maybeEmitArenaReadyEvent(
          state,
          ctx,
          command.projectId,
          turn.threadId,
          nextThreadStatus,
          events,
          turn.id,
        );
      }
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
        repoId: turnRepositoryId(state, command),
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
      const handedOver = maybeEmitPendingFailoverHandover(
        state,
        ctx,
        command.projectId,
        turn.threadId,
        turn.id,
        events,
        outboxEffects,
      );
      if (!handedOver) {
        // Preserve explicit Worker terminal status set via `finish(...)` (`completed`/`blocked`/`needs_input`)
        let resolvedThreadStatus: ThreadStatus = thread?.status ?? "idle";
        if (
          !thread ||
          (thread.status !== "archived" &&
            thread.status !== "completed" &&
            thread.status !== "blocked" &&
            thread.status !== "needs_input")
        ) {
          resolvedThreadStatus = "idle";
          events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "idle"));
        }
        maybeEmitArenaReadyEvent(
          state,
          ctx,
          command.projectId,
          turn.threadId,
          resolvedThreadStatus,
          events,
          turn.id,
        );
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
      const currentThreadStatus = state.threads[turn.threadId]?.status;
      const nextThreadStatus: ThreadStatus =
        currentThreadStatus === "archived" ? "archived" : "failed";
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: turnRepositoryId(state, command),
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
      });
      if (nextThreadStatus !== "archived") {
        const handedOver = maybeEmitPendingFailoverHandover(
          state,
          ctx,
          command.projectId,
          turn.threadId,
          turn.id,
          events,
          outboxEffects,
        );
        if (!handedOver) {
          events.push(makeThreadStatusEvent(ctx, command.projectId, turn.threadId, "failed"));
          maybeEmitArenaReadyEvent(
            state,
            ctx,
            command.projectId,
            turn.threadId,
            nextThreadStatus,
            events,
            turn.id,
          );
        }
      } else {
        maybeEmitArenaReadyEvent(
          state,
          ctx,
          command.projectId,
          turn.threadId,
          nextThreadStatus,
          events,
          turn.id,
        );
      }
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
      if (worker.readOnly === true) {
        throw new OrchestratorError(
          "FORBIDDEN",
          "Read-only threads cannot propose context updates",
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
      if (command.status === "cancelled" && existing.assignedThreadId !== null) {
        const assignedThread = state.threads[existing.assignedThreadId];
        if (
          assignedThread &&
          (assignedThread.status === "queued" ||
            (assignedThread.status === "awaiting_permission" &&
              findActiveTurnForThread(state, assignedThread.id) === undefined))
        ) {
          const nextThreadStatus: ThreadStatus = "failed";
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "thread",
            aggregateId: assignedThread.id,
            eventType: "ThreadStatusChanged",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { threadId: assignedThread.id, status: nextThreadStatus },
          });
          maybeEmitArenaReadyEvent(
            state,
            ctx,
            command.projectId,
            assignedThread.id,
            nextThreadStatus,
            events,
          );
        }
      }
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

      // Invariant: idempotency dedup by (turnId, taskTitle, promptHash, normalized intent)
      const dedupKey = buildSpawnDedupKey(
        command.projectId,
        command.coordinatorTurnId,
        command.taskTitle,
        command.promptHash,
        command.dedupIntentKey,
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

      let effectiveRouting = command.routing ?? null;
      if (effectiveRouting?.slot === "review" && effectiveRouting.reviewOfThreadId) {
        const targetThread = state.threads[effectiveRouting.reviewOfThreadId];
        if (targetThread) {
          const committedFamilies = new Set<ModelFamily>(
            effectiveRouting.reviewAuthorFamilies ?? [],
          );
          for (const family of collectThreadFamilyHistory(targetThread)) {
            committedFamilies.add(family);
          }
          if (
            committedFamilies.has(effectiveRouting.family) &&
            (effectiveRouting.independence !== "degraded" ||
              (project.requireIndependentReview ?? true))
          ) {
            throw new OrchestratorError(
              "STALE_REVIEW_AUTHOR_HISTORY",
              "Author model family history or review independence policy changed before review worker commit; re-resolve route.",
            );
          }
          effectiveRouting = {
            ...effectiveRouting,
            reviewAuthorFamilies: Array.from(committedFamilies),
          };
        }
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

      const repo = selectRepository(state, command.projectId, command.repoId);
      const workerThread: Thread = {
        id: command.workerThreadId,
        repoId: repo?.id ?? null,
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
        ...(repo ? { requiresWorktree: true } : {}),
        ...(command.readOnly ? { readOnly: true } : {}),
        ...(command.requiresDetachedWorktree ? { requiresDetachedWorktree: true } : {}),
        ...(effectiveRouting ? { routing: effectiveRouting } : {}),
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
          repoId: repo?.id ?? null,
          aggregateKind: "thread",
          aggregateId: workerThread.id,
          eventType: "ThreadCreated",
          eventVersion: 2,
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
        ...(effectiveRouting
          ? [
              {
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: null,
                aggregateKind: "thread" as const,
                aggregateId: workerThread.id,
                eventType: "WorkerRouted" as const,
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  threadId: workerThread.id,
                  routing: effectiveRouting,
                },
              },
            ]
          : []),
      );

      let permissionId: string | null = null;
      if (effectiveTrustLevel === "untrusted") {
        // Untrusted turn approval gate: require human approval before creating worktree or starting turn
        permissionId = command.permissionId ?? ctx.nextId();
        const spawnSubscriptionId = findTurnSubscriptionId(state, command.coordinatorTurnId);
        const promptExcerpt = command.prompt.replace(/\s+/g, " ").trim().slice(0, 240);
        const permission: Permission = {
          id: permissionId,
          threadId: command.coordinatorThreadId,
          turnId: command.coordinatorTurnId,
          engineGeneration: 0,
          acpRequestId: `mcp:spawn_worker:${workerThread.id}`,
          toolName: "spawn_worker",
          toolKind: "mcp_spawn_worker",
          inputSummary: `Approve untrusted worker spawn "${command.taskTitle}" (${workerThread.preferredEngine}, ${repo?.rootPath ?? "Workspace"}): ${promptExcerpt}`,
          status: "pending",
          createdAt: ctx.now,
          resolvedAt: null,
          trustLevel: "untrusted",
          origin: "mcp_spawn_worker",
          ...(spawnSubscriptionId ? { subscriptionId: spawnSubscriptionId } : {}),
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: repo?.id ?? null,
          aggregateKind: "turn",
          aggregateId: command.coordinatorTurnId,
          eventType: "PermissionRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { permission },
        });
      } else {
        if (repo) {
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "CREATE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: workerThread.id,
              repoId: repo.id,
              baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
              ...(command.requiresDetachedWorktree ? { detached: true } : {}),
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
            ordinal: getNextTurnOrdinal(state, workerThread.id),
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
      if (worker.status === "archived") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Worker thread ${command.workerThreadId} is archived and cannot record a finish`,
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
          repoId: worker.repoId ?? null,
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
        const isBtw = worker.origin === "btw";
        const inboxKind: InboxItemKind =
          command.status === "done"
            ? isBtw
              ? "btw_finished"
              : "worker_finished"
            : "worker_question";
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
          wakes: !isBtw,
          trustLevel: "trusted",
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: `[${command.status}] ${worker.title} (${worker.repoId ?? "Workspace"}): ${command.summary}`,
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
      maybeEmitArenaReadyEvent(state, ctx, command.projectId, worker.id, nextThreadStatus, events);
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

    case "BtwRequested": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const coordThread = state.threads[command.coordinatorThreadId];
      if (coordThread?.role !== "coordinator" || coordThread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Coordinator thread ${command.coordinatorThreadId} not found in project ${command.projectId}`,
        );
      }
      if (state.threads[command.workerThreadId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Worker thread ${command.workerThreadId} already exists`,
        );
      }

      const readOnly = command.readOnly === true;
      const engine = command.engine ?? project.defaultWorkerEngine;
      const trimmedText = command.text.trim();
      const title =
        command.title?.trim() ||
        (trimmedText.length > 0
          ? trimmedText.slice(0, 60)
          : readOnly
            ? "Quick Answer"
            : "Side Task");

      const runningCount = countRunningWorkers(state, command.projectId);
      const isAtCapacity = runningCount >= project.maxConcurrentWorkers;
      const workerStatus: ThreadStatus = isAtCapacity ? "queued" : "running";

      const fromThread = command.fromThreadId ? state.threads[command.fromThreadId] : undefined;
      if (command.fromThreadId && (!fromThread || fromThread.projectId !== command.projectId)) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Source thread ${command.fromThreadId} not found in project ${command.projectId}`,
        );
      }
      const fromCommit =
        command.fromCommit ??
        fromThread?.latestCheckpointRef ??
        (command.fromThreadId ? state.worktrees[command.fromThreadId]?.baseCommit : undefined) ??
        undefined;
      if (readOnly && command.fromThreadId && !fromCommit) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot launch read-only /btw forked from thread ${command.fromThreadId}: source thread has no checkpoint or base commit`,
        );
      }

      const repo = fromThread
        ? threadRepository(state, fromThread)
        : selectRepository(state, command.projectId, command.repoId);
      if (fromThread && command.repoId !== undefined && command.repoId !== (repo?.id ?? null)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "A stacked worker must use the source repository",
        );
      }
      if (fromThread && !repo)
        throw new OrchestratorError("INVALID_STATE", "Stacking requires a Git checkpoint");
      const workerThread: Thread = {
        id: command.workerThreadId,
        repoId: repo?.id ?? null,
        projectId: command.projectId,
        role: "worker",
        origin: "btw",
        arenaGroupId: null,
        parentThreadId: command.coordinatorThreadId,
        forkFromSeq: null,
        title,
        preferredEngine: engine,
        preferredModel: command.model ?? null,
        preferredEffort: command.effort ?? null,
        status: workerStatus,
        readOnly,
        ...(repo && (!readOnly || fromCommit !== undefined) ? { requiresWorktree: true } : {}),
        ...(readOnly && fromCommit !== undefined && command.fromThreadId
          ? { requiresDetachedWorktree: true }
          : {}),
        remindAt: null,
        remindNote: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: fromCommit ?? null,
        conflictThreadIds: [],
        revision: 0,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repo?.id ?? null,
        aggregateKind: "thread",
        aggregateId: workerThread.id,
        eventType: "ThreadCreated",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { thread: workerThread },
      });

      if (!readOnly) {
        const task: TaskItem = {
          id: command.taskId ?? ctx.nextId(),
          projectId: command.projectId,
          title,
          assignedThreadId: workerThread.id,
          arenaGroupId: null,
          status: workerStatus === "running" ? "in_progress" : "queued",
          createdAt: ctx.now,
          updatedAt: ctx.now,
        };
        events.push({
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
        });
      }

      const chipOrdinal = getNextOrdinal(state, coordThread.id);
      const chip: BtwChipItem = {
        kind: "btwChip",
        id: command.chipId,
        threadId: coordThread.id,
        workerThreadId: workerThread.id,
        title,
        readOnly,
        engine,
        status: workerStatus,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: coordThread.id,
        eventType: "BtwSpawned",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { chip, ordinal: chipOrdinal },
      });

      // Invariant (docs/01 §2.2): `/btw` NEVER invokes a Coordinator turn and enqueues wakes=false
      const supersededItemIds = findCoalescableInboxIds(
        state,
        coordThread.id,
        "btw_spawned",
        workerThread.id,
      );
      const supersededSet = new Set(supersededItemIds);
      const pendingCount = countPendingInboxForThread(state, coordThread.id, supersededSet) + 1;
      const inboxItem: CoordinatorInboxItem = {
        id: command.inboxItemId ?? ctx.nextId(),
        projectId: command.projectId,
        threadId: coordThread.id,
        kind: "btw_spawned",
        refId: workerThread.id,
        refRev: 0,
        wakes: false,
        trustLevel: "trusted",
        status: "pending",
        deliveredTurnId: null,
        createdSeq: 0,
        summary: readOnly
          ? `Spawned read-only /btw "${title}" (${engine})`
          : `Spawned /btw worker "${title}" (${engine})`,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: coordThread.id,
        eventType: "InboxItemEnqueued",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { item: inboxItem, supersededItemIds, pendingCount },
      });

      if (!readOnly && repo) {
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "CREATE_WORKTREE",
          idempotencyClass: "idempotent",
          payload: {
            threadId: workerThread.id,
            repoId: repo.id,
            baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
            ...(fromCommit !== undefined ? { fromCommit } : {}),
            ...(project.worktreeSetupScript !== null
              ? { setupScript: project.worktreeSetupScript }
              : {}),
          },
        });
      } else if (readOnly && fromCommit !== undefined && repo) {
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "CREATE_WORKTREE",
          idempotencyClass: "idempotent",
          payload: {
            threadId: workerThread.id,
            repoId: repo.id,
            baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
            detached: true,
            fromCommit,
          },
        });
      }

      if (!isAtCapacity) {
        const initialTurn: Turn = {
          id: command.initialTurnId,
          threadId: workerThread.id,
          engineSessionId: null,
          triggerKind: "user",
          trustLevel: "trusted",
          status: "requested",
          ordinal: getNextTurnOrdinal(state, command.workerThreadId),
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
          text: command.text,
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
            text: command.text,
          },
        });
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "ForkThread": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const sourceThread = state.threads[command.sourceThreadId];
      if (!sourceThread || sourceThread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Source thread ${command.sourceThreadId} not found in project ${command.projectId}`,
        );
      }
      if (state.threads[command.newThreadId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Thread ${command.newThreadId} already exists`,
        );
      }

      if (sourceThread.role === "chat")
        throw new OrchestratorError(
          "INVALID_STATE",
          "Fork workers from the project coordinator or a worker.",
        );

      const fromCommit =
        command.fromSeq !== undefined
          ? (command.fromCommit ?? undefined)
          : (command.fromCommit ?? sourceThread.latestCheckpointRef ?? undefined);
      const repo = threadRepository(state, sourceThread);
      if (command.fromSeq !== undefined && !fromCommit && repo) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot fork thread ${command.sourceThreadId} from sequence ${command.fromSeq}: no checkpoint or base commit found at or before seq ${command.fromSeq}`,
        );
      }
      const engine = command.engine ?? sourceThread.preferredEngine;
      const title = command.title?.trim() || `Fork: ${sourceThread.title}`;

      const forkedThread: Thread = {
        ...(repo ? { requiresWorktree: true } : {}),
        repoId: repo?.id ?? null,
        id: command.newThreadId,
        projectId: command.projectId,
        role: "worker",
        origin: "fork",
        arenaGroupId: null,
        parentThreadId: sourceThread.id,
        forkFromSeq: command.fromSeq ?? null,
        title,
        preferredEngine: engine,
        preferredModel: command.model ?? sourceThread.preferredModel,
        preferredEffort: command.effort ?? sourceThread.preferredEffort,
        status: "idle",
        remindAt: null,
        remindNote: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary:
          command.fromSeq !== undefined ? null : sourceThread.latestCheckpointSummary,
        latestCheckpointRef: fromCommit ?? null,
        conflictThreadIds: [],
        revision: 0,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repo?.id ?? null,
        aggregateKind: "thread",
        aggregateId: forkedThread.id,
        eventType: "ThreadCreated",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { thread: forkedThread },
      });

      const task: TaskItem = {
        id: command.taskId ?? ctx.nextId(),
        projectId: command.projectId,
        title,
        assignedThreadId: forkedThread.id,
        arenaGroupId: null,
        status: "queued",
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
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
      });

      if (repo) {
        outboxEffects.push({
          id: ctx.nextId(),
          projectId: command.projectId,
          effectType: "CREATE_WORKTREE",
          idempotencyClass: "idempotent",
          payload: {
            threadId: forkedThread.id,
            repoId: repo.id,
            baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
            ...(fromCommit !== undefined ? { fromCommit } : {}),
            ...(project.worktreeSetupScript !== null
              ? { setupScript: project.worktreeSetupScript }
              : {}),
          },
        });
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "StartArena": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const sourceThread = state.threads[command.sourceThreadId];
      if (!sourceThread || sourceThread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Source thread ${command.sourceThreadId} not found in project ${command.projectId}`,
        );
      }
      if (sourceThread.role === "chat")
        throw new OrchestratorError(
          "INVALID_STATE",
          "Open a comparison from the coordinator or a worker",
        );
      if (command.dedupKey) {
        const existingArena = Object.values(state.arenas).find(
          (a) => a.projectId === command.projectId && a.dedupKey === command.dedupKey,
        );
        if (existingArena) {
          return { events: [], outboxEffects: [], nextState: state };
        }
      }
      if (state.arenas[command.arenaGroupId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Arena ${command.arenaGroupId} already exists`,
        );
      }
      if (command.engines.length === 0) {
        throw new OrchestratorError("INVALID_STATE", "StartArena requires at least one engine");
      }
      if (
        command.workerThreadIds.length !== command.engines.length ||
        command.initialTurnIds.length !== command.engines.length ||
        command.initialUserMessageIds.length !== command.engines.length
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "StartArena workerThreadIds, initialTurnIds, and initialUserMessageIds must match engines length",
        );
      }
      for (const workerId of command.workerThreadIds) {
        if (state.threads[workerId]) {
          throw new OrchestratorError("ALREADY_EXISTS", `Worker thread ${workerId} already exists`);
        }
      }

      const sourceTurnId =
        command.sourceTurnId ?? findActiveTurnForThread(state, command.sourceThreadId)?.id;
      const sourceTurn = sourceTurnId ? state.turns[sourceTurnId] : undefined;
      const isUntrusted =
        command.trustLevel === "untrusted" || sourceTurn?.trustLevel === "untrusted";
      if (isUntrusted) {
        if (
          !sourceTurn ||
          sourceTurn.threadId !== command.sourceThreadId ||
          !isTurnActive(sourceTurn.status)
        ) {
          throw new OrchestratorError(
            "INVALID_STATE",
            "Cannot gate untrusted StartArena without an active source turn on the source thread",
          );
        }
      }

      const repo =
        command.repoId === undefined
          ? threadRepository(state, sourceThread)
          : selectRepository(state, command.projectId, command.repoId);
      if (!repo)
        throw new OrchestratorError("INVALID_STATE", "Connect a repository to compare Git changes");
      const arena: ArenaGroup = {
        id: command.arenaGroupId,
        repoId: repo.id,
        projectId: command.projectId,
        title: command.title,
        prompt: command.prompt,
        baseCommit: command.baseCommit,
        contextVersion: command.contextVersion,
        ...(command.contextSnapshotSha256
          ? { contextSnapshotSha256: command.contextSnapshotSha256 }
          : {}),
        sourceThreadId: command.sourceThreadId,
        sourceSeq: command.sourceSeq,
        engines: [...command.engines],
        workerThreadIds: [...command.workerThreadIds],
        status: "running",
        winnerThreadId: null,
        ...(command.dedupKey ? { dedupKey: command.dedupKey } : {}),
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: arena.repoId ?? null,
        aggregateKind: "arena",
        aggregateId: arena.id,
        eventType: "ArenaStarted",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { arena },
      });

      let availableSlots = isUntrusted
        ? 0
        : Math.max(0, project.maxConcurrentWorkers - countRunningWorkers(state, command.projectId));

      for (let idx = 0; idx < command.engines.length; idx += 1) {
        const engine = command.engines[idx] as EngineId;
        const workerThreadId = command.workerThreadIds[idx] as string;
        const initialTurnId = command.initialTurnIds[idx] as string;
        const initialUserMessageId = command.initialUserMessageIds[idx] as string;
        const taskId = command.taskIds?.[idx] ?? ctx.nextId();
        const workerTitle = `${command.title} [${engine}]`;
        const canRunImmediately = !isUntrusted && availableSlots > 0;
        const workerStatus: ThreadStatus = isUntrusted
          ? "awaiting_permission"
          : canRunImmediately
            ? "running"
            : "queued";
        if (canRunImmediately) {
          availableSlots -= 1;
        }

        const workerThread: Thread = {
          id: workerThreadId,
          repoId: repo.id,
          requiresWorktree: true,
          projectId: command.projectId,
          role: "worker",
          origin: "arena",
          arenaGroupId: arena.id,
          parentThreadId: command.sourceThreadId,
          forkFromSeq: command.sourceSeq,
          title: workerTitle,
          preferredEngine: engine,
          preferredModel: null,
          preferredEffort: null,
          status: workerStatus,
          remindAt: null,
          remindNote: null,
          finishSummary: null,
          finishNextSteps: null,
          latestCheckpointSummary: null,
          latestCheckpointRef: command.baseCommit || null,
          conflictThreadIds: [],
          revision: 0,
          createdAt: ctx.now,
          updatedAt: ctx.now,
        };

        const task: TaskItem = {
          id: taskId,
          projectId: command.projectId,
          title: workerTitle,
          assignedThreadId: workerThread.id,
          arenaGroupId: arena.id,
          status: workerStatus === "running" ? "in_progress" : "queued",
          createdAt: ctx.now,
          updatedAt: ctx.now,
        };

        events.push(
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: repo?.id ?? null,
            aggregateKind: "thread",
            aggregateId: workerThread.id,
            eventType: "ThreadCreated",
            eventVersion: 2,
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

        if (!isUntrusted && repo) {
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "CREATE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: workerThread.id,
              repoId: repo.id,
              baseBranch: command.baseBranch ?? repo.defaultBaseBranch,
              ...(command.baseRemoteRef ? { baseRemoteRef: command.baseRemoteRef } : {}),
              ...(command.baseCommit ? { fromCommit: command.baseCommit } : {}),
              ...(project.worktreeSetupScript !== null
                ? { setupScript: project.worktreeSetupScript }
                : {}),
            },
          });
        }

        if (canRunImmediately) {
          const initialTurn: Turn = {
            id: initialTurnId,
            threadId: workerThread.id,
            engineSessionId: null,
            triggerKind: "user",
            trustLevel: "trusted",
            status: "requested",
            ordinal: getNextTurnOrdinal(state, workerThread.id),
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
            id: initialUserMessageId,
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

      if (isUntrusted && sourceTurnId) {
        const permId = command.permissionId ?? ctx.nextId();
        const arenaSubscriptionId = findTurnSubscriptionId(state, sourceTurnId);
        const arenaPromptExcerpt = command.prompt.replace(/\s+/g, " ").trim().slice(0, 240);
        const permission: Permission = {
          id: permId,
          threadId: command.sourceThreadId,
          turnId: sourceTurnId,
          engineGeneration: 0,
          acpRequestId: `mcp:fork_arena:${arena.id}`,
          toolName: "fork_arena",
          toolKind: "mcp_fork_arena",
          inputSummary: `Approve untrusted Arena "${command.title}" (${command.engines.join(", ")}, ${repo.rootPath}): ${arenaPromptExcerpt}`,
          status: "pending",
          createdAt: ctx.now,
          resolvedAt: null,
          trustLevel: "untrusted",
          origin: "mcp_fork_arena",
          ...(arenaSubscriptionId ? { subscriptionId: arenaSubscriptionId } : {}),
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: repo.id,
          aggregateKind: "turn",
          aggregateId: sourceTurnId,
          eventType: "PermissionRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { permission },
        });
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "AdoptArenaWinner":
    case "FinalizeArenaAdoption": {
      const arena = state.arenas[command.arenaGroupId];
      if (!arena || arena.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Arena ${command.arenaGroupId} not found in project ${command.projectId}`,
        );
      }
      // Invariant: unique winner & irreversible adoption — reject double adoption!
      if (arena.status === "adopted" || arena.winnerThreadId !== null) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Arena ${arena.id} has already been adopted (winner=${arena.winnerThreadId})`,
        );
      }
      if (arena.status === "discarded") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Arena ${arena.id} was discarded and cannot be adopted`,
        );
      }
      if (!arena.workerThreadIds.includes(command.winnerThreadId)) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.winnerThreadId} is not a participant of arena ${arena.id}`,
        );
      }
      const winnerActiveTurn = findActiveTurnForThread(state, command.winnerThreadId);
      if (winnerActiveTurn) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt Arena winner ${command.winnerThreadId} while turn ${winnerActiveTurn.id} is still active (${winnerActiveTurn.status})`,
        );
      }
      const winnerThread = state.threads[command.winnerThreadId];
      if (!hasThreadStartedExecution(state, command.winnerThreadId)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt Arena winner ${command.winnerThreadId} before execution starts (status=${winnerThread?.status ?? "missing"})`,
        );
      }

      const loserThreadIds = arena.workerThreadIds.filter((tid) => tid !== command.winnerThreadId);
      const updatedArena: ArenaGroup = {
        ...arena,
        status: "adopted",
        winnerThreadId: command.winnerThreadId,
        updatedAt: ctx.now,
      };
      const strategy: "merge" | "pr" =
        command.type === "AdoptArenaWinner"
          ? (command.strategy ?? "merge")
          : (command.strategy ?? (command.prUrl ? "pr" : "merge"));

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: arena.repoId ?? null,
        aggregateKind: "arena",
        aggregateId: arena.id,
        eventType: "ArenaWinnerAdopted",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          arena: updatedArena,
          winnerThreadId: command.winnerThreadId,
          loserThreadIds,
          strategy,
          ...(command.type === "FinalizeArenaAdoption" && command.adoptedCommit !== undefined
            ? { adoptedCommit: command.adoptedCommit }
            : {}),
          ...(command.type === "FinalizeArenaAdoption" && command.mergedIntoBranch !== undefined
            ? { mergedIntoBranch: command.mergedIntoBranch }
            : {}),
          ...(command.type === "FinalizeArenaAdoption" && command.prUrl !== undefined
            ? { prUrl: command.prUrl }
            : {}),
        },
      });

      // Mark winner thread completed and update its task
      if (winnerThread && winnerThread.status !== "completed") {
        events.push(makeThreadStatusEvent(ctx, command.projectId, winnerThread.id, "completed"));
      }
      const winnerTask = Object.values(state.tasks).find(
        (t) => t.projectId === command.projectId && t.assignedThreadId === command.winnerThreadId,
      );
      if (winnerTask) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "task",
          aggregateId: winnerTask.id,
          eventType: "TaskUpserted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            task: {
              ...winnerTask,
              status: strategy === "merge" ? "merged" : "review",
              updatedAt: ctx.now,
            },
          },
        });
      }

      // Archive all losing Arena workers and schedule REMOVE_WORKTREE cleanup
      for (const loserId of loserThreadIds) {
        const loserThread = state.threads[loserId];
        if (loserThread && loserThread.status !== "archived") {
          events.push(makeThreadStatusEvent(ctx, command.projectId, loserId, "archived"));
        }
        const loserTask = Object.values(state.tasks).find(
          (t) => t.projectId === command.projectId && t.assignedThreadId === loserId,
        );
        if (loserTask && loserTask.status !== "cancelled") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: loserTask.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: {
                ...loserTask,
                status: "cancelled",
                updatedAt: ctx.now,
              },
            },
          });
        }
        const loserWt = state.worktrees[loserId];
        const repoId = loserWt?.repoId ?? loserThread?.repoId;
        if (repoId) {
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "REMOVE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: loserId,
              repoId,
              force: true,
              ...(loserWt?.branchName ? { branchName: loserWt.branchName } : {}),
              ...(loserWt?.worktreePath ? { worktreePath: loserWt.worktreePath } : {}),
            },
          });
        }
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "DiscardArena": {
      const arena = state.arenas[command.arenaGroupId];
      if (!arena || arena.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Arena ${command.arenaGroupId} not found in project ${command.projectId}`,
        );
      }
      if (arena.status === "adopted") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Arena ${arena.id} has already been adopted and cannot be discarded`,
        );
      }
      if (arena.status === "discarded") {
        throw new OrchestratorError("INVALID_STATE", `Arena ${arena.id} is already discarded`);
      }

      const updatedArena: ArenaGroup = {
        ...arena,
        status: "discarded",
        winnerThreadId: null,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: arena.repoId ?? null,
        aggregateKind: "arena",
        aggregateId: arena.id,
        eventType: "ArenaDiscarded",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          arena: updatedArena,
          archivedThreadIds: [...arena.workerThreadIds],
        },
      });

      for (const workerId of arena.workerThreadIds) {
        const workerThread = state.threads[workerId];
        if (workerThread && workerThread.status !== "archived") {
          events.push(makeThreadStatusEvent(ctx, command.projectId, workerId, "archived"));
        }
        const task = Object.values(state.tasks).find(
          (t) => t.projectId === command.projectId && t.assignedThreadId === workerId,
        );
        if (task && task.status !== "cancelled") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: task.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: {
                ...task,
                status: "cancelled",
                updatedAt: ctx.now,
              },
            },
          });
        }
        const workerWt = state.worktrees[workerId];
        const repoId = workerWt?.repoId ?? workerThread?.repoId;
        if (repoId) {
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "REMOVE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: workerId,
              repoId,
              force: true,
              ...(workerWt?.branchName ? { branchName: workerWt.branchName } : {}),
              ...(workerWt?.worktreePath ? { worktreePath: workerWt.worktreePath } : {}),
            },
          });
        }
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "ScheduleReminder": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      if (thread.role !== "worker") {
        throw new OrchestratorError("FORBIDDEN", "Only workers support reminders");
      }
      if (
        thread.status === "running" ||
        thread.status === "awaiting_permission" ||
        thread.status === "queued" ||
        thread.status === "archived" ||
        findActiveTurnForThread(state, thread.id) !== undefined
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot schedule reminder on ${thread.status} thread ${thread.id}`,
        );
      }
      if (!Number.isFinite(command.remindAt) || command.remindAt <= 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid remindAt timestamp: ${String(command.remindAt)}`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "ReminderScheduled",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          remindAt: command.remindAt,
          note: command.note ?? null,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CancelReminder": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      if (thread.status !== "reminded" && thread.remindAt === null) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Thread ${thread.id} does not have an active reminder`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "ReminderCancelled",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
        },
      });
      if (thread.status === "reminded") {
        maybeEmitArenaReadyEvent(state, ctx, command.projectId, thread.id, "idle", events);
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "TriggerDueReminder": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      if (thread.remindAt === null) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Thread ${thread.id} does not have an active reminder (status=${thread.status})`,
        );
      }
      if (
        thread.status === "archived" ||
        thread.status === "running" ||
        thread.status === "awaiting_permission" ||
        thread.status === "queued" ||
        findActiveTurnForThread(state, thread.id) !== undefined
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Thread ${thread.id} cannot trigger reminder while ${thread.status}`,
        );
      }
      const triggeredAt = command.triggeredAt ?? ctx.now;
      if (command.expectedRemindAt !== undefined && thread.remindAt !== command.expectedRemindAt) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Reminder for thread ${thread.id} was rescheduled (expected=${command.expectedRemindAt}, actual=${thread.remindAt})`,
        );
      }
      if (thread.remindAt > triggeredAt) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Reminder for thread ${thread.id} is not yet due (remindAt=${thread.remindAt}, triggeredAt=${triggeredAt})`,
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "ReminderTriggered",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          triggeredAt,
          note: thread.remindNote ?? null,
        },
      });
      if (thread.status === "reminded") {
        maybeEmitArenaReadyEvent(state, ctx, command.projectId, thread.id, "idle", events);
      }

      const coord = findPrimaryCoordinatorThread(state, command.projectId);
      if (coord) {
        const supersededItemIds = findCoalescableInboxIds(state, coord.id, "reminder", thread.id);
        const supersededSet = new Set(supersededItemIds);
        const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
        const noteSuffix = thread.remindNote ? `: ${thread.remindNote}` : "";
        const inboxItem: CoordinatorInboxItem = {
          id: command.inboxItemId ?? ctx.nextId(),
          projectId: command.projectId,
          threadId: coord.id,
          kind: "reminder",
          refId: thread.id,
          refRev: thread.revision + 1,
          wakes: true,
          trustLevel: "trusted",
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: `Reminder due for "${thread.title}"${noteSuffix}`,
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

    case "RecordQuotaFailure": {
      const project = state.projects[command.projectId];
      if (!project && command.projectId !== CHAT_SCOPE) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }

      const prevCircuit = getEngineCircuitStatus(state.engineCircuits, command.engine);
      const cooldownMs = Math.max(1_000, command.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
      const updatedCircuit: EngineCircuitStatus = {
        engine: command.engine,
        state: "open",
        consecutiveQuotaErrors: prevCircuit.consecutiveQuotaErrors + 1,
        openedAt: ctx.now,
        cooldownUntil: ctx.now + cooldownMs,
        lastError: command.errorDetail,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "circuit",
        aggregateId: command.engine,
        eventType: "EngineCircuitUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { circuit: updatedCircuit },
      });

      // 未所属には自動フェイルオーバー設定がない。エンジンの障害状態だけを共有する。
      if (!project) return finalizeDecision(state, events, outboxEffects);
      const sourceTurn = command.turnId ? state.turns[command.turnId] : undefined;
      if (
        sourceTurn &&
        (sourceTurn.status === "interrupted" || sourceTurn.status === "completed")
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }

      const nextCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>> = {
        ...state.engineCircuits,
        [command.engine]: updatedCircuit,
      };
      const suggestedEngine = selectHealthyFallbackEngine(nextCircuits, command.engine);
      const handoverTrustLevel = resolveFailoverTrustLevel(state, thread.id, command.turnId);

      // Opt-in automatic failover only when healthy target exists, thread matches failed engine, not archived, and not suppressed during adoption reservation
      if (
        project.autoFailoverEnabled &&
        suggestedEngine !== null &&
        thread.status !== "archived" &&
        thread.preferredEngine === command.engine &&
        !command.suppressAutoFailover
      ) {
        const autoSuggestion: FailoverSuggestion = {
          id: command.suggestionId,
          projectId: command.projectId,
          threadId: thread.id,
          failedEngine: command.engine,
          suggestedEngine,
          reason: command.errorDetail,
          status: "accepted",
          trustLevel: handoverTrustLevel,
          createdAt: ctx.now,
          resolvedAt: ctx.now,
        };
        events.push(
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "failover",
            aggregateId: autoSuggestion.id,
            eventType: "FailoverSuggested",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { suggestion: autoSuggestion },
          },
          {
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "thread",
            aggregateId: thread.id,
            eventType: "ThreadEngineSwitched",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              threadId: thread.id,
              engine: suggestedEngine,
              model: null,
              effort: null,
            },
          },
        );
        emitRoutingUpdatesForEngineSwitch(state, ctx, thread, suggestedEngine, null, null, events);

        const activeTurn = findActiveTurnForThread(state, thread.id);
        if (
          !activeTurn &&
          hasWorkerCapacityForFailover(
            state,
            command.projectId,
            thread.id,
            thread.status === "running",
          )
        ) {
          emitFailoverHandoverTurn(
            state,
            ctx,
            {
              projectId: command.projectId,
              threadId: thread.id,
              failedEngine: command.engine,
              targetEngine: suggestedEngine,
              isAuto: true,
              trustLevel: handoverTrustLevel,
              ...(command.failoverTurnId ? { failoverTurnId: command.failoverTurnId } : {}),
              ...(command.failoverUserMessageId
                ? { failoverUserMessageId: command.failoverUserMessageId }
                : {}),
            },
            events,
            outboxEffects,
          );
        }
        return finalizeDecision(state, events, outboxEffects);
      }

      // Default (one-click user approval) OR all-open escalation (suggestedEngine === null)
      const reason =
        suggestedEngine === null
          ? `All engines are rate-limited (${command.errorDetail}). Manual intervention required.`
          : command.errorDetail;
      const suggestion: FailoverSuggestion = {
        id: command.suggestionId,
        projectId: command.projectId,
        threadId: thread.id,
        failedEngine: command.engine,
        suggestedEngine,
        reason,
        status: "pending",
        ...(handoverTrustLevel === "untrusted" ? { trustLevel: "untrusted" as const } : {}),
        createdAt: ctx.now,
        resolvedAt: null,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "failover",
        aggregateId: suggestion.id,
        eventType: "FailoverSuggested",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { suggestion },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ResetCircuitBreaker": {
      if (command.projectId !== CHAT_SCOPE && !state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const prev = getEngineCircuitStatus(state.engineCircuits, command.engine);
      const nextState = command.state ?? "closed";
      if (
        nextState === "closed" &&
        ((command.expectedOpenedAt !== undefined && prev.openedAt !== command.expectedOpenedAt) ||
          (command.expectedConsecutiveQuotaErrors !== undefined &&
            prev.consecutiveQuotaErrors !== command.expectedConsecutiveQuotaErrors))
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }
      if (
        nextState === "half_open" &&
        (command.expectedOpenedAt !== undefined ||
          command.expectedConsecutiveQuotaErrors !== undefined) &&
        (prev.state !== "open" ||
          (command.expectedOpenedAt !== undefined && prev.openedAt !== command.expectedOpenedAt) ||
          (command.expectedConsecutiveQuotaErrors !== undefined &&
            prev.consecutiveQuotaErrors !== command.expectedConsecutiveQuotaErrors) ||
          prev.cooldownUntil === null ||
          ctx.now < prev.cooldownUntil)
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }
      const circuit: EngineCircuitStatus =
        nextState === "closed"
          ? {
              engine: command.engine,
              state: "closed",
              consecutiveQuotaErrors: 0,
              openedAt: null,
              cooldownUntil: null,
              lastError: null,
            }
          : nextState === "half_open"
            ? {
                ...prev,
                state: "half_open",
                cooldownUntil: null,
              }
            : {
                ...prev,
                state: "open",
                openedAt: ctx.now,
                cooldownUntil: ctx.now + DEFAULT_CIRCUIT_COOLDOWN_MS,
              };
      const circuitUpdatedEvent: DomainEvent = {
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "circuit",
        aggregateId: command.engine,
        eventType: "EngineCircuitUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { circuit },
      };
      events.push(circuitUpdatedEvent);

      if (nextState === "closed" || nextState === "half_open") {
        let evalState = applyEventToState(state, circuitUpdatedEvent);
        const skippedThreads = new Set(command.skipThreadIds ?? []);
        for (const [pendingThreadId, pending] of Object.entries(
          evalState.pendingHandoverByThread,
        )) {
          if (pending.targetEngine !== command.engine) {
            continue;
          }
          if (skippedThreads.has(pendingThreadId)) {
            continue;
          }
          const pendingThread = evalState.threads[pendingThreadId];
          if (!pendingThread) {
            continue;
          }
          if (findActiveTurnForThread(evalState, pendingThreadId)) {
            continue;
          }
          const handoverEvents: DomainEvent[] = [];
          const emitted = maybeEmitPendingFailoverHandover(
            evalState,
            ctx,
            pendingThread.projectId,
            pendingThreadId,
            "",
            handoverEvents,
            outboxEffects,
          );
          if (emitted) {
            for (const ev of handoverEvents) {
              events.push(ev);
              evalState = applyEventToState(evalState, ev);
            }
          }
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "FlushPendingFailoverHandover": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        return finalizeDecision(state, events, outboxEffects);
      }
      if (findActiveTurnForThread(state, thread.id)) {
        return finalizeDecision(state, events, outboxEffects);
      }
      maybeEmitPendingFailoverHandover(
        state,
        ctx,
        command.projectId,
        thread.id,
        "",
        events,
        outboxEffects,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "AcceptFailover": {
      const suggestion = state.failoverSuggestions[command.suggestionId];
      if (!suggestion || suggestion.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Failover suggestion ${command.suggestionId} not found in project ${command.projectId}`,
        );
      }
      if (suggestion.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Failover suggestion ${suggestion.id} is already ${suggestion.status}`,
        );
      }
      const targetEngine = command.targetEngine ?? suggestion.suggestedEngine;
      if (!targetEngine) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Failover suggestion ${suggestion.id} has no healthy target engine available`,
        );
      }
      if (targetEngine === suggestion.failedEngine) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Failover target engine cannot be the failed engine "${suggestion.failedEngine}"`,
        );
      }
      if (!canDispatchEngine(state.engineCircuits, targetEngine, ctx.now)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Target engine "${targetEngine}" circuit breaker is open`,
        );
      }
      const thread = state.threads[suggestion.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${suggestion.threadId} not found in project ${command.projectId}`,
        );
      }
      threadRepository(state, thread);
      if (thread.status === "archived") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot accept failover for archived thread ${thread.id}`,
        );
      }
      if (thread.preferredEngine !== suggestion.failedEngine) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Failover suggestion ${suggestion.id} is stale: thread ${thread.id} already uses engine "${thread.preferredEngine}"`,
        );
      }

      const handoverTrustLevel =
        suggestion.trustLevel ?? resolveFailoverTrustLevel(state, thread.id);
      const resolved: FailoverSuggestion = {
        ...suggestion,
        suggestedEngine: targetEngine,
        status: "accepted",
        trustLevel: handoverTrustLevel,
        resolvedAt: ctx.now,
      };
      events.push(
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "failover",
          aggregateId: resolved.id,
          eventType: "FailoverResolved",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { suggestion: resolved },
        },
        {
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: thread.id,
          eventType: "ThreadEngineSwitched",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            threadId: thread.id,
            engine: targetEngine,
            model: null,
            effort: null,
          },
        },
      );
      emitRoutingUpdatesForEngineSwitch(state, ctx, thread, targetEngine, null, null, events);

      const activeTurn = findActiveTurnForThread(state, thread.id);
      if (
        !activeTurn &&
        hasWorkerCapacityForFailover(
          state,
          command.projectId,
          thread.id,
          thread.status === "running",
        )
      ) {
        emitFailoverHandoverTurn(
          state,
          ctx,
          {
            projectId: command.projectId,
            threadId: thread.id,
            failedEngine: suggestion.failedEngine,
            targetEngine,
            isAuto: false,
            trustLevel: handoverTrustLevel,
            ...(command.failoverTurnId ? { failoverTurnId: command.failoverTurnId } : {}),
            ...(command.failoverUserMessageId
              ? { failoverUserMessageId: command.failoverUserMessageId }
              : {}),
          },
          events,
          outboxEffects,
        );
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "DismissFailover": {
      const suggestion = state.failoverSuggestions[command.suggestionId];
      if (!suggestion || suggestion.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Failover suggestion ${command.suggestionId} not found in project ${command.projectId}`,
        );
      }
      if (suggestion.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Failover suggestion ${suggestion.id} is already ${suggestion.status}`,
        );
      }
      const resolved: FailoverSuggestion = {
        ...suggestion,
        status: "dismissed",
        resolvedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "failover",
        aggregateId: resolved.id,
        eventType: "FailoverResolved",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { suggestion: resolved },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpdateProjectSettings": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (
        command.maxConcurrentWorkers !== undefined &&
        (!Number.isInteger(command.maxConcurrentWorkers) ||
          command.maxConcurrentWorkers < 1 ||
          command.maxConcurrentWorkers > 32)
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid maxConcurrentWorkers: ${String(command.maxConcurrentWorkers)}`,
        );
      }
      if (
        command.maxAutonomousTurns !== undefined &&
        (!Number.isInteger(command.maxAutonomousTurns) ||
          command.maxAutonomousTurns < 1 ||
          command.maxAutonomousTurns > 100)
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid maxAutonomousTurns: ${String(command.maxAutonomousTurns)}`,
        );
      }

      if (
        command.routingPreset !== undefined &&
        !ALL_ROUTING_PRESETS.includes(command.routingPreset as RoutingPreset)
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid routingPreset: ${String(command.routingPreset)}`,
        );
      }

      const updatedProject: Project = {
        ...project,
        autoFailoverEnabled:
          command.autoFailoverEnabled !== undefined
            ? command.autoFailoverEnabled
            : project.autoFailoverEnabled,
        worktreeSetupScript:
          command.worktreeSetupScript !== undefined
            ? command.worktreeSetupScript
            : project.worktreeSetupScript,
        maxConcurrentWorkers:
          command.maxConcurrentWorkers !== undefined
            ? command.maxConcurrentWorkers
            : project.maxConcurrentWorkers,
        maxAutonomousTurns:
          command.maxAutonomousTurns !== undefined
            ? command.maxAutonomousTurns
            : project.maxAutonomousTurns,
        routingPreset:
          command.routingPreset !== undefined
            ? command.routingPreset
            : (project.routingPreset ?? "balanced"),
        requireIndependentReview:
          command.requireIndependentReview !== undefined
            ? command.requireIndependentReview
            : (project.requireIndependentReview ?? true),
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "project",
        aggregateId: project.id,
        eventType: "ProjectSettingsUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { project: updatedProject },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "BatchResolvePermissions": {
      const uniqueIds = Array.from(new Set(command.permissionIds));
      const resolvable: Permission[] = [];
      for (const permissionId of uniqueIds) {
        const permission = state.permissions[permissionId];
        if (!permission) {
          throw new OrchestratorError("NOT_FOUND", `Permission ${permissionId} not found`);
        }
        const thread = state.threads[permission.threadId];
        if (!thread || thread.projectId !== command.projectId) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `Permission ${permissionId} not found in project ${command.projectId}`,
          );
        }
        // Concurrent resolution from another client is tolerated (skipped).
        if (permission.status === "pending") {
          resolvable.push(permission);
        }
      }
      if (resolvable.length === 0) {
        throw new OrchestratorError("INVALID_STATE", "No pending permissions to resolve");
      }
      const batchIds = new Set(resolvable.map((p) => p.id));
      const resumedThreads = new Set<string>();
      for (const permission of resolvable) {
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
      }
      for (const permission of resolvable) {
        const turn = state.turns[permission.turnId];
        if (
          turn &&
          isTurnActive(turn.status) &&
          !resumedThreads.has(permission.threadId) &&
          !hasOtherPendingPermissions(state, permission.threadId, batchIds)
        ) {
          resumedThreads.add(permission.threadId);
          events.push(
            makeThreadStatusEvent(ctx, command.projectId, permission.threadId, "running"),
          );
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CreateSubscription": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (state.subscriptions[command.subscriptionId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Subscription ${command.subscriptionId} already exists`,
        );
      }
      validateSubscriptionConfig(command.config);
      const subscription: SubscriptionRecord = {
        id: command.subscriptionId,
        projectId: command.projectId,
        name: normalizeSubscriptionName(command.name),
        source: command.config.source,
        config: command.config,
        cursorStateJson: null,
        enabled: command.enabled,
        trustLevel: resolveSubscriptionConfigTrustLevel(command.config),
        lastTriggeredAt: null,
        lastError: null,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: subscription.id,
        eventType: "SubscriptionCreated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { subscription },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpdateSubscription": {
      const existing = requireSubscription(state, command.projectId, command.subscriptionId);
      if (command.config !== undefined) {
        if (command.config.source !== existing.source) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Subscription source cannot change (${existing.source} -> ${command.config.source})`,
          );
        }
        validateSubscriptionConfig(command.config);
      }
      const nextConfig = command.config ?? existing.config;
      const subscription: SubscriptionRecord = {
        ...existing,
        name: command.name !== undefined ? normalizeSubscriptionName(command.name) : existing.name,
        config: nextConfig,
        enabled: command.enabled ?? existing.enabled,
        trustLevel: resolveSubscriptionConfigTrustLevel(nextConfig),
        lastError:
          command.config !== undefined || command.enabled !== undefined ? null : existing.lastError,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: subscription.id,
        eventType: "SubscriptionUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { subscription },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "DeleteSubscription": {
      const existing = requireSubscription(state, command.projectId, command.subscriptionId);
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: existing.id,
        eventType: "SubscriptionDeleted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { subscriptionId: existing.id },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordSubscriptionTrigger": {
      const { trigger } = command;
      const existing = requireSubscription(state, command.projectId, trigger.subscriptionId);
      if (!existing.enabled) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Subscription ${existing.id} is disabled and cannot trigger`,
        );
      }
      if (trigger.source !== existing.source) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Trigger source ${trigger.source} does not match subscription source ${existing.source}`,
        );
      }
      if (
        command.expectedConfig !== undefined &&
        !subscriptionConfigsEqual(existing.config, command.expectedConfig)
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Subscription ${existing.id} config changed before trigger could be recorded`,
        );
      }
      if (trigger.dedupeKey.trim().length === 0) {
        throw new OrchestratorError("INVALID_STATE", "Subscription trigger requires a dedupeKey");
      }
      const coordinator = state.threads[command.coordinatorThreadId];
      if (
        !coordinator ||
        coordinator.projectId !== command.projectId ||
        coordinator.role !== "coordinator"
      ) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Coordinator thread ${command.coordinatorThreadId} not found in project ${command.projectId}`,
        );
      }
      // Trust is resolved from the subscription source, never from the watcher payload:
      // github_pr / github_ci / slack are ALWAYS untrusted; a trigger may only downgrade.
      const sourceTrust =
        existing.config.source === "cron"
          ? resolveSubscriptionConfigTrustLevel(existing.config)
          : resolveSubscriptionTrustLevel(existing.source);
      const trustLevel: TrustLevel =
        sourceTrust === "untrusted" || trigger.trustLevel === "untrusted" ? "untrusted" : "trusted";
      const normalizedTrigger = { ...trigger, trustLevel };
      const triggeredAt = command.triggeredAt ?? ctx.now;
      const isDuplicate =
        getSubscriptionDedupeInboxItemId(state, existing.id, trigger.dedupeKey) !== undefined;
      const subscription: SubscriptionRecord = {
        ...existing,
        cursorStateJson: command.cursorStateJson,
        lastError: null,
        lastTriggeredAt: isDuplicate ? existing.lastTriggeredAt : triggeredAt,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: subscription.id,
        eventType: "SubscriptionTriggered",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          subscription,
          trigger: normalizedTrigger,
          inboxItemId: isDuplicate ? null : command.inboxItemId,
        },
      });
      if (!isDuplicate) {
        const refId = buildSubscriptionInboxRefId(existing.id, trigger.dedupeKey);
        const supersededItemIds = findCoalescableInboxIds(
          state,
          coordinator.id,
          "subscription",
          refId,
        );
        const pendingCount =
          countPendingInboxForThread(state, coordinator.id, new Set(supersededItemIds)) + 1;
        const item: CoordinatorInboxItem = {
          id: command.inboxItemId,
          projectId: command.projectId,
          threadId: coordinator.id,
          kind: "subscription",
          refId,
          refRev: 0,
          wakes: true,
          trustLevel,
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: buildSubscriptionInboxSummary(
            existing,
            trigger.summary,
            trigger.body,
            trigger.url,
            trustLevel,
          ),
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: coordinator.id,
          eventType: "InboxItemEnqueued",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item, supersededItemIds, pendingCount },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordSubscriptionPollState": {
      const existing = requireSubscription(state, command.projectId, command.subscriptionId);
      if (
        command.expectedConfig !== undefined &&
        !subscriptionConfigsEqual(existing.config, command.expectedConfig)
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }
      const nextCursor =
        command.cursorStateJson !== undefined ? command.cursorStateJson : existing.cursorStateJson;
      if (nextCursor === existing.cursorStateJson && command.lastError === existing.lastError) {
        // Nothing changed: avoid appending a no-op event on every poll.
        return finalizeDecision(state, events, outboxEffects);
      }
      const subscription: SubscriptionRecord = {
        ...existing,
        cursorStateJson: nextCursor,
        lastError: command.lastError,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: subscription.id,
        eventType: "SubscriptionUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { subscription },
      });
      return finalizeDecision(state, events, outboxEffects);
    }
  }
}
