import {
  ALL_ROUTING_PRESETS,
  ALL_ROUTING_SLOTS,
  type ArenaGroup,
  type BtwChipItem,
  BUILTIN_EXECUTION_PROFILES,
  CHAT_SCOPE,
  type CircuitBreakerState,
  type Command,
  type CoordinatorInboxItem,
  type CoordinatorViolation,
  canBatchApprovePermission,
  chatTitle,
  classifyAttentionTier,
  computeFinalTurnDisposition,
  computeVerificationSpecHash,
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type Decision,
  type DecisionOption,
  type DomainEvent,
  type Elicitation,
  type ElicitationFormSchema,
  type EngineCircuitStatus,
  type EngineId,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type ExecutionPlanNodeInput,
  type ExecutionPlanPendingPatch,
  type ExtraAllowedCommandRule,
  type FailoverSuggestion,
  formatSurfaceSubmissionPrompt,
  GITHUB_PR_WATCH_MAX_TTL_MS,
  getGithubPrOneShotWatch,
  type InboxItemKind,
  type IntegrationTrain,
  type IntegrationTrainMember,
  inferModelFamily,
  isAutonomousTurnLimitEnabled,
  isAvailabilityErrorKind,
  isElicitationAllowedForTurn,
  isHidden,
  isPermissionMode,
  isRoutingUpdateNoop,
  isSurfaceSubmission,
  isTrashExpired,
  isValidAutonomousTurnLimit,
  isValidCronExpression,
  isValidPrivilegedArgv,
  isValidPrivilegedReason,
  LIBRARY_NAME_MAX_LENGTH,
  type LibraryState,
  MAX_VERIFICATION_COMMAND_TIMEOUT_MS,
  type ManageLibraryItemCommand,
  type MediaArtifact,
  type MessageItem,
  type ModelFamily,
  mirroredSlotProfileId,
  newConversation,
  type OutboxEffect,
  type Permission,
  type PermissionEnvelope,
  type PrivilegedCommand,
  type PrivilegedCommandEvent,
  type PrivilegedCommandSummary,
  type Project,
  type ProjectRepository,
  type ProofMode,
  type PullRequestInfo,
  parseGithubPrWatchRun,
  parsePermissionEscalationReason,
  parseRoutingUpdatePatch,
  parseSlotRouteOverrideInput,
  projectContextCuration,
  projectRootConflict,
  type RecordToolCallCompletedCommand,
  type RepositoryVerificationSpec,
  type ReviewIndependence,
  type ReviewVerdict,
  ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
  type RoutingAvailability,
  type RoutingOutcome,
  type RoutingPreset,
  type RoutingSlot,
  resolveProjectRepairSettings,
  resolveSlotPin,
  resolveSubscriptionConfigTrustLevel,
  resolveThreadEvidenceFields,
  resolveWorkerRoute,
  responseContainsFreeformInput,
  routingUpdateToOverridesPatch,
  type SharedContextCurationProposal,
  type SharedContextCurationRecord,
  type SharedContextDoc,
  type SharedContextDocName,
  type SharedContextEntry,
  type SharedContextProposal,
  type SharedContextSection,
  type SharedContextState,
  type SlotRouteOverride,
  type SubscriptionConfig,
  type SubscriptionRecord,
  slotRouteOverridesFromProfiles,
  startGithubPrWatchCursor,
  type TaskItem,
  type Thread,
  type ThreadConflictInfo,
  type ThreadStatus,
  type ThreadWorktreeInfo,
  type ToolCallItem,
  type ToolFailureAttribution,
  TRASH_RETENTION_MS,
  type TrustLevel,
  type Turn,
  type TurnExecutionRoute,
  type TurnStatus,
  toSlotRouteOverride,
  type VerificationRequestedScope,
  type VerificationRun,
  validateElicitationResponse,
  type WorkerIntentRole,
  type WorkerWorkClass,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { OrchestratorError } from "./errors.js";
import {
  buildAdoptDecisionForVerification,
  buildBlockingScope,
  buildCrossRepoAdoptDecision,
  buildDecisionAnswerPromptText,
  buildElicitationDecision,
  buildEscalateQuestionDecision,
  buildIntegrationTrainAdoptDecision,
  buildIntegrationTrainPermissionDecision,
  buildIntegrationTrainRepairDecision,
  buildPermissionDecisionFromAcp,
  buildPlanApprovalDecision,
  buildQueuedVerificationRun,
  buildRepairExhaustedDecision,
  buildReviewOutcome,
  buildRoutingOutcomeForRun,
  buildWorkspaceVerificationApprovalDecision,
  countReviewRejects,
  effectiveMaxRepairAttempts,
  emitInvalidateDecision,
  emitResolveDecisionEvent,
  emitUpsertDecisionEvent,
  evaluateRepairHaltReason,
  extractRoutingRecommendationOverride,
  findLatestTurnForThread,
  findPendingDecisionBySourceRef,
  findPendingDecisionsByThreadAndKind,
  findPlanNode,
  getRepoVerificationSpec,
  hasDownstreamAuditNode,
  hasInflightVerificationForThread,
  isIntegrationTrainRun,
  isLocalBaseRef,
  isVerificationRunInflight,
  type RoutingOverrideTarget,
  resolveThreadTrustLevel,
} from "./evidence.js";
import {
  areAllActivePlanNodesVerified,
  isMultiRepoExecutionPlan,
  validateExecutionPlanSpec,
} from "./execution-plan.js";
import {
  buildRoutingRecommendationDecision,
  buildRoutingUpdateProposalDecision,
  isRecommendationGenerationCurrent,
  isRecommendationSuppressedByDecisions,
  parseRoutingRecommendationMetadata,
} from "./routing-recommendations.js";
import { isTurnActive } from "./turn-status.js";
import { upsertWorkRequest, workRequestEvents } from "./work-requests.js";

function isApplyRoutingOption(option: DecisionOption): boolean {
  return (
    option.id === "apply" ||
    option.action === "apply" ||
    (option.action?.startsWith("apply:") ?? false)
  );
}

/** 推薦の Decision を適用したときに変わるスロットとプロファイル。 */
function findRoutingRecommendationTarget(decision: Decision): RoutingOverrideTarget | null {
  for (const option of decision.options) {
    const target =
      isApplyRoutingOption(option) && extractRoutingRecommendationOverride(decision, option);
    if (target) {
      return target;
    }
  }
  return null;
}

/** 推薦を出した後に、比較したどちらかのプロファイルで動くモデルが変わったか。 */
function isStaleRoutingRecommendation(
  decision: Decision,
  target: RoutingOverrideTarget,
  projectId: string,
  outcomes: readonly RoutingOutcome[],
): boolean {
  const metadata = parseRoutingRecommendationMetadata(decision) ?? {
    slot: target.slot,
    recommendedProfileId: target.profileId,
  };
  return !isRecommendationGenerationCurrent(outcomes, projectId, metadata);
}

function pendingRoutingRecommendations(state: OrchestratorState, projectId: string): Decision[] {
  return Object.values(state.decisions).filter(
    (decision) =>
      decision.projectId === projectId &&
      decision.status === "pending" &&
      decision.reason === "routing_recommendation",
  );
}

export const ENGINE_PRIORITY_ORDER: readonly EngineId[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
];
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1_000;

export interface DecisionContext {
  /** 計画ノードの経路選択に使う、呼び出し側が取得済みの時点情報。 */
  readonly routingAvailability?: RoutingAvailability | undefined;
  readonly toolDenials?: ReadonlyMap<string, ToolFailureAttribution> | undefined;
  readonly surface?:
    | {
        readonly latestRevision: number;
        readonly submittedRevision: number | null;
        readonly title: string;
        readonly untrusted: boolean;
        readonly schema: ElicitationFormSchema;
      }
    | undefined;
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

/** Maximum in-memory `spawnDedupKeys` entries retained across active/recent coordinator turns. */
export const MAX_SPAWN_DEDUP_KEYS = 512;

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
  readonly privilegedCommands: Readonly<Record<string, PrivilegedCommandSummary>>;
  readonly permissions: Readonly<Record<string, Permission>>;
  readonly elicitations: Readonly<Record<string, Elicitation>>;
  readonly worktrees: Readonly<Record<string, ThreadWorktreeInfo>>;
  readonly conflicts: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prs: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly nextOrdinalByThread: Readonly<Record<string, number>>;
  readonly workRequests: Readonly<Record<string, import("@anyprojects/contracts").WorkRequest>>;
  readonly promptIntakes: Readonly<
    Record<string, import("@anyprojects/contracts").CoordinatorPromptIntake>
  >;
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
  /** Phase 7 / 7.5 Evidence & Decision Plane state. */
  readonly verificationSpecs: Readonly<Record<string, RepositoryVerificationSpec>>;
  readonly verificationRuns: Readonly<Record<string, VerificationRun>>;
  readonly reviewVerdicts: Readonly<Record<string, ReviewVerdict>>;
  readonly decisions: Readonly<Record<string, Decision>>;
  readonly executionPlans: Readonly<Record<string, ExecutionPlan>>;
  readonly executionPlanNodes: Readonly<Record<string, readonly ExecutionPlanNode[]>>;
  readonly routingOutcomes: Readonly<Record<string, RoutingOutcome>>;
  readonly repoBaseShaByRepoId: Readonly<Record<string, string>>;
  readonly integrationTrains: Readonly<Record<string, IntegrationTrain>>;
  readonly workspaceVerificationRuns: Readonly<Record<string, WorkspaceVerificationRun>>;
  readonly mediaArtifacts: Readonly<Record<string, MediaArtifact>>;
}

export interface DecisionResult {
  readonly events: readonly DomainEvent[];
  readonly outboxEffects: readonly OutboxEffect[];
  readonly nextState: OrchestratorState;
}

export { OrchestratorError, type OrchestratorErrorCode } from "./errors.js";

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

export { isTurnActive };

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

type StateIndex = OrchestratorStateIndex;

const stateIndexCache = new WeakMap<OrchestratorState, StateIndex>();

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

  for (const msgId in state.messages) {
    const msg = state.messages[msgId];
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

function getStateIndex(state: OrchestratorState): StateIndex {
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

function pruneSpawnDedupKeys(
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

function recordSpawnDedupKeyBounded(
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

function isArrayIndexKey(key: string): boolean {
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

function orderedCandidateIds(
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

export function createEmptyOrchestratorState(): OrchestratorState {
  const state: OrchestratorState = {
    projects: {},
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
  const tid = getStateIndex(state).coordinatorThreadIdByProject.get(projectId);
  return tid !== undefined ? state.threads[tid] : undefined;
}

function findPrimaryRepo(
  state: OrchestratorState,
  projectId: string,
): ProjectRepository | undefined {
  const repoId = getStateIndex(state).primaryRepoIdByProject.get(projectId);
  return repoId !== undefined ? state.repositories[repoId] : undefined;
}

function findAssignedTask(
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

function assertFolderWriterAvailable(state: OrchestratorState, thread: Thread) {
  if (folderWriterBusy(state, thread))
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Another worker is currently editing this local folder. Wait for it to finish before starting another edit turn.",
    );
}

export function countRunningWorkers(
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

function countPendingInboxForThread(
  state: OrchestratorState,
  threadId: string,
  excludeIds?: ReadonlySet<string>,
): number {
  const pendingIds = getStateIndex(state).pendingInboxByThread.get(threadId);
  if (!pendingIds || pendingIds.size === 0) {
    return 0;
  }
  if (!excludeIds || excludeIds.size === 0) {
    return pendingIds.size;
  }
  let count = 0;
  for (const id of pendingIds) {
    if (!excludeIds.has(id)) {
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
  const pendingIds = getStateIndex(state).pendingInboxByThread.get(threadId);
  if (!pendingIds || pendingIds.size === 0) {
    return [];
  }
  const ids: string[] = [];
  for (const id of pendingIds) {
    const item = state.inboxItems[id];
    if (item && item.kind === kind && item.refId === refId) {
      ids.push(id);
    }
  }
  return ids;
}

function isAutonomousTrigger(triggerKind: Turn["triggerKind"]): boolean {
  return triggerKind === "inbox" || triggerKind === "subscription";
}

const SUBSCRIPTION_NAME_MAX_CHARS = 200;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Inbox `refId` for a subscription trigger: grouped by cause when available. */
export function buildSubscriptionInboxRefId(subscriptionId: string, dedupeKey: string): string {
  return `${subscriptionId}:${dedupeKey}`;
}

function inboxSubscriptionId(item: CoordinatorInboxItem): string {
  return item.subscriptionId ?? item.refId.split(":", 1)[0] ?? "";
}

function hasUnfinishedSubscriptionInbox(state: OrchestratorState, subscriptionId: string) {
  const index = getStateIndex(state);
  const matches = (ids: ReadonlySet<string>) => {
    for (const id of ids) {
      const item = state.inboxItems[id];
      if (item?.kind === "subscription" && inboxSubscriptionId(item) === subscriptionId)
        return true;
    }
    return false;
  };
  for (const ids of index.pendingInboxByThread.values()) {
    if (matches(ids)) return true;
  }
  for (const [threadId, turnIds] of index.activeTurnIdsByThread) {
    if (state.threads[threadId]?.role !== "coordinator") continue;
    for (const turnId of turnIds) {
      const ids = index.deliveredInboxByTurn.get(turnId);
      if (ids && matches(ids)) return true;
    }
  }
  return false;
}

/** Resolves the Subscription that woke `turnId` (via inbox items delivered to that turn). */
export function findTurnSubscriptionId(state: OrchestratorState, turnId: string): string | null {
  const deliveredIds = getStateIndex(state).deliveredInboxByTurn.get(turnId);
  if (!deliveredIds || deliveredIds.size === 0) {
    return null;
  }
  for (const id of deliveredIds) {
    const item = state.inboxItems[id];
    if (item && item.kind === "subscription" && item.deliveredTurnId === turnId) {
      const subscriptionId = inboxSubscriptionId(item);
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
  if (
    config.cooldownMs !== undefined &&
    (!Number.isSafeInteger(config.cooldownMs) ||
      config.cooldownMs < 0 ||
      config.cooldownMs > 86400000)
  )
    fail("invalid cooldownMs");
  if (
    config.promptTemplate !== undefined &&
    (typeof config.promptTemplate !== "string" ||
      !config.promptTemplate.trim() ||
      config.promptTemplate.length > 4000)
  )
    fail("invalid prompt template");
  switch (config.source) {
    case "github_pr": {
      if (!GITHUB_REPO_PATTERN.test(config.repo)) {
        fail(`repo must be "owner/name" (got "${config.repo}")`);
      }
      if (config.oneShot !== undefined) {
        if (getGithubPrOneShotWatch(config) === null) {
          fail(
            "oneShot requires a valid repo, prNumber, expiresAt and at least one watched signal, and cannot be combined with events or baseBranch",
          );
        }
        checkInterval(config.pollIntervalSeconds);
        return;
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
      if (config.onlyWhenChanged !== undefined && typeof config.onlyWhenChanged !== "boolean")
        fail("onlyWhenChanged must be a boolean");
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

function recordObservedMerge(
  state: OrchestratorState,
  subscription: SubscriptionRecord,
  ctx: DecisionContext,
  events: DomainEvent[],
) {
  const { config, projectId } = subscription;
  const watch = getGithubPrOneShotWatch(config);
  if (!watch || config.source !== "github_pr") return;
  const url = `https://github.com/${config.repo}/pull/${watch.prNumber}`.toLowerCase();
  for (const [threadId, prs] of Object.entries(state.prs)) {
    const thread = state.threads[threadId];
    if (thread?.projectId !== projectId || thread.role !== "worker") continue;
    for (const pr of prs) {
      if (pr.mergedAt !== undefined || pr.prUrl.replace(/\/$/, "").toLowerCase() !== url) continue;
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: pr.repoId,
        aggregateKind: "thread",
        aggregateId: threadId,
        eventType: "PullRequestMerged",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { pr: { ...pr, mergedAt: ctx.now } },
      });
    }
  }
}

/** The PR a one-shot watch belongs to, or `null` for every other subscription. */
function oneShotWatchTarget(config: SubscriptionConfig): string | null {
  const watch = getGithubPrOneShotWatch(config);
  return watch !== null && config.source === "github_pr"
    ? `${config.repo.toLowerCase()}#${watch.prNumber}`
    : null;
}

function assertOneShotWatchWindow(config: SubscriptionConfig, now: number): void {
  const watch = getGithubPrOneShotWatch(config);
  if (watch && (watch.expiresAt <= now || watch.expiresAt > now + GITHUB_PR_WATCH_MAX_TTL_MS)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "One-shot PR watch must expire in the future and within 24 hours",
    );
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
  let countA = 0;
  for (const k in recA) {
    if (Object.hasOwn(recA, k) && recA[k] !== undefined) {
      countA += 1;
      if (!Object.hasOwn(recB, k) || !plainValuesEqual(recA[k], recB[k])) {
        return false;
      }
    }
  }
  let countB = 0;
  for (const k in recB) {
    if (Object.hasOwn(recB, k) && recB[k] !== undefined) {
      countB += 1;
    }
  }
  return countA === countB;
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

function subscriptionSnapshot({ name, config, enabled }: SubscriptionRecord) {
  return JSON.stringify({ name, config, enabled });
}

function receivedSubscriptionSource(
  config: SubscriptionConfig,
  causeKey: string | undefined,
  dedupeKey: string,
) {
  const sourceKind = config.source;
  let refId = "";
  if (config.source === "slack" && /^[A-Z][A-Z0-9]{1,63}$/.test(config.channelId))
    refId = config.channelId;
  if (
    (config.source === "github_pr" || config.source === "github_ci") &&
    GITHUB_REPO_PATTERN.test(config.repo)
  ) {
    const match =
      /^(?:pr|failure):([^#]+)#([1-9][0-9]{0,9})$/.exec(causeKey ?? "") ??
      /^github_pr:([^#]+)#([1-9][0-9]{0,9}):opened$/.exec(dedupeKey);
    refId = match ? (match[1] === config.repo ? `${config.repo}#${match[2]}` : "") : config.repo;
  }
  return { sourceKind, refId };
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
  if (trustLevel === "untrusted" && subscription.config.promptTemplate)
    return `${head.slice(0, 150)}${bodyPart.slice(0, 1200)}${urlPart.slice(0, 120)} [${collapse(subscription.config.promptTemplate).slice(0, 260)}]`;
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
  return (getStateIndex(state).maxTurnOrdinalByThread.get(threadId) ?? 0) + 1;
}

function findActiveTurnForThread(state: OrchestratorState, threadId: string): Turn | undefined {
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

function hasOtherActiveTurnForThread(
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

function deriveRestoredThreadStatusAfterPermission(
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

function makeToolCallCompletedEvent(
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

function closeRunningToolCallsForTurn(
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

function cancelPendingElicitationsForTurn(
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

class IndexDraft {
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

/**
 * Pure batch state reducer applying a sequence of DomainEvents to an immutable OrchestratorState
 * using single-clone-per-slice copy-on-write and O(1) incremental index maintenance.
 */
function applyEventsToState(
  state: OrchestratorState,
  events: readonly DomainEvent[],
): OrchestratorState {
  if (events.length === 0) {
    return state;
  }

  let changed = false;
  let projects = state.projects;
  let projectsCloned = false;
  let repositories = state.repositories;
  let repositoriesCloned = false;
  let detachedRepositories = state.detachedRepositories;
  let detachedRepositoriesCloned = false;
  let threads = state.threads;
  let threadsCloned = false;
  let turns = state.turns;
  let turnsCloned = false;
  let messages = state.messages;
  let messagesCloned = false;
  let toolCalls = state.toolCalls;
  let toolCallsCloned = false;
  let privilegedCommands = state.privilegedCommands;
  let permissions = state.permissions;
  let permissionsCloned = false;
  let elicitations = state.elicitations;
  let elicitationsCloned = false;
  let worktrees = state.worktrees;
  let worktreesCloned = false;
  let conflicts = state.conflicts;
  let conflictsCloned = false;
  let prs = state.prs;
  let prsCloned = false;
  let nextOrdinalByThread = state.nextOrdinalByThread;
  let nextOrdinalCloned = false;
  let { workRequests, promptIntakes } = state;
  let tasks = state.tasks;
  let tasksCloned = false;
  let sharedContextByProject = state.sharedContextByProject;
  let sharedContextCloned = false;
  let inboxItems = state.inboxItems;
  let inboxItemsCloned = false;
  let autonomousTurnsSinceUserByProject = state.autonomousTurnsSinceUserByProject;
  let autonomousTurnsCloned = false;
  let autonomousPausedByProject = state.autonomousPausedByProject;
  let autonomousPausedCloned = false;
  let spawnDedupKeys = state.spawnDedupKeys;
  let violations = state.violations;
  let violationsCloned = false;
  let btwChips = state.btwChips;
  let btwChipsCloned = false;
  let arenas = state.arenas;
  let arenasCloned = false;
  let engineCircuits = state.engineCircuits;
  let engineCircuitsCloned = false;
  let failoverSuggestions = state.failoverSuggestions;
  let failoverSuggestionsCloned = false;
  let pendingHandoverByThread = state.pendingHandoverByThread;
  let pendingHandoverCloned = false;
  let subscriptions = state.subscriptions;
  let subscriptionsCloned = false;
  let subscriptionDedupeKeys = state.subscriptionDedupeKeys;
  let subscriptionDedupeKeysCloned = false;
  let verificationSpecs = state.verificationSpecs;
  let verificationSpecsCloned = false;
  let verificationRuns = state.verificationRuns;
  let verificationRunsCloned = false;
  let reviewVerdicts = state.reviewVerdicts;
  let reviewVerdictsCloned = false;
  let decisions = state.decisions;
  let decisionsCloned = false;
  let executionPlans = state.executionPlans;
  let executionPlansCloned = false;
  let executionPlanNodes = state.executionPlanNodes;
  let executionPlanNodesCloned = false;
  let routingOutcomes = state.routingOutcomes;
  let routingOutcomesCloned = false;
  let repoBaseShaByRepoId = state.repoBaseShaByRepoId;
  let repoBaseShaByRepoIdCloned = false;
  let integrationTrains = state.integrationTrains;
  let integrationTrainsCloned = false;
  let workspaceVerificationRuns = state.workspaceVerificationRuns;
  let workspaceVerificationRunsCloned = false;
  let mediaArtifacts = state.mediaArtifacts;
  let mediaArtifactsCloned = false;

  const prevIndex = stateIndexCache.get(state);
  const idx = prevIndex ? new IndexDraft(prevIndex) : null;

  const mutProjects = (): Record<string, Project> => {
    if (!projectsCloned) {
      projects = { ...projects };
      projectsCloned = true;
      changed = true;
    }
    return projects as Record<string, Project>;
  };
  const mutRepositories = (): Record<string, ProjectRepository> => {
    if (!repositoriesCloned) {
      repositories = { ...repositories };
      repositoriesCloned = true;
      changed = true;
    }
    return repositories as Record<string, ProjectRepository>;
  };
  const mutDetachedRepositories = (): Record<string, ProjectRepository> => {
    if (!detachedRepositoriesCloned) {
      detachedRepositories = { ...detachedRepositories };
      detachedRepositoriesCloned = true;
      changed = true;
    }
    return detachedRepositories as Record<string, ProjectRepository>;
  };
  const mutThreads = (): Record<string, Thread> => {
    if (!threadsCloned) {
      threads = { ...threads };
      threadsCloned = true;
      changed = true;
    }
    return threads as Record<string, Thread>;
  };
  const mutTurns = (): Record<string, Turn> => {
    if (!turnsCloned) {
      turns = { ...turns };
      turnsCloned = true;
      changed = true;
    }
    return turns as Record<string, Turn>;
  };
  const mutMessages = (): Record<string, MessageItem> => {
    if (!messagesCloned) {
      messages = { ...messages };
      messagesCloned = true;
      changed = true;
    }
    return messages as Record<string, MessageItem>;
  };
  const mutToolCalls = (): Record<string, ToolCallItem> => {
    if (!toolCallsCloned) {
      toolCalls = { ...toolCalls };
      toolCallsCloned = true;
      changed = true;
    }
    return toolCalls as Record<string, ToolCallItem>;
  };
  const mutPermissions = (): Record<string, Permission> => {
    if (!permissionsCloned) {
      permissions = { ...permissions };
      permissionsCloned = true;
      changed = true;
    }
    return permissions as Record<string, Permission>;
  };
  const mutElicitations = (): Record<string, Elicitation> => {
    if (!elicitationsCloned) {
      elicitations = { ...elicitations };
      elicitationsCloned = true;
      changed = true;
    }
    return elicitations as Record<string, Elicitation>;
  };
  const mutWorktrees = (): Record<string, ThreadWorktreeInfo> => {
    if (!worktreesCloned) {
      worktrees = { ...worktrees };
      worktreesCloned = true;
      changed = true;
    }
    return worktrees as Record<string, ThreadWorktreeInfo>;
  };
  const mutConflicts = (): Record<string, readonly ThreadConflictInfo[]> => {
    if (!conflictsCloned) {
      conflicts = { ...conflicts };
      conflictsCloned = true;
      changed = true;
    }
    return conflicts as Record<string, readonly ThreadConflictInfo[]>;
  };
  const mutPrs = (): Record<string, readonly PullRequestInfo[]> => {
    if (!prsCloned) {
      prs = { ...prs };
      prsCloned = true;
      changed = true;
    }
    return prs as Record<string, readonly PullRequestInfo[]>;
  };
  const mutNextOrdinal = (): Record<string, number> => {
    if (!nextOrdinalCloned) {
      nextOrdinalByThread = { ...nextOrdinalByThread };
      nextOrdinalCloned = true;
      changed = true;
    }
    return nextOrdinalByThread as Record<string, number>;
  };
  const mutTasks = (): Record<string, TaskItem> => {
    if (!tasksCloned) {
      tasks = { ...tasks };
      tasksCloned = true;
      changed = true;
    }
    return tasks as Record<string, TaskItem>;
  };
  const mutSharedContext = (): Record<string, SharedContextState> => {
    if (!sharedContextCloned) {
      sharedContextByProject = { ...sharedContextByProject };
      sharedContextCloned = true;
      changed = true;
    }
    return sharedContextByProject as Record<string, SharedContextState>;
  };
  const mutInboxItems = (): Record<string, CoordinatorInboxItem> => {
    if (!inboxItemsCloned) {
      inboxItems = { ...inboxItems };
      inboxItemsCloned = true;
      changed = true;
    }
    return inboxItems as Record<string, CoordinatorInboxItem>;
  };
  const mutAutonomousTurns = (): Record<string, number> => {
    if (!autonomousTurnsCloned) {
      autonomousTurnsSinceUserByProject = { ...autonomousTurnsSinceUserByProject };
      autonomousTurnsCloned = true;
      changed = true;
    }
    return autonomousTurnsSinceUserByProject as Record<string, number>;
  };
  const mutAutonomousPaused = (): Record<string, boolean> => {
    if (!autonomousPausedCloned) {
      autonomousPausedByProject = { ...autonomousPausedByProject };
      autonomousPausedCloned = true;
      changed = true;
    }
    return autonomousPausedByProject as Record<string, boolean>;
  };
  const mutViolations = (): Record<string, readonly CoordinatorViolation[]> => {
    if (!violationsCloned) {
      violations = { ...violations };
      violationsCloned = true;
      changed = true;
    }
    return violations as Record<string, readonly CoordinatorViolation[]>;
  };
  const mutBtwChips = (): Record<string, BtwChipItem> => {
    if (!btwChipsCloned) {
      btwChips = { ...btwChips };
      btwChipsCloned = true;
      changed = true;
    }
    return btwChips as Record<string, BtwChipItem>;
  };
  const mutArenas = (): Record<string, ArenaGroup> => {
    if (!arenasCloned) {
      arenas = { ...arenas };
      arenasCloned = true;
      changed = true;
    }
    return arenas as Record<string, ArenaGroup>;
  };
  const mutEngineCircuits = (): Partial<Record<EngineId, EngineCircuitStatus>> => {
    if (!engineCircuitsCloned) {
      engineCircuits = { ...engineCircuits };
      engineCircuitsCloned = true;
      changed = true;
    }
    return engineCircuits as Partial<Record<EngineId, EngineCircuitStatus>>;
  };
  const mutFailoverSuggestions = (): Record<string, FailoverSuggestion> => {
    if (!failoverSuggestionsCloned) {
      failoverSuggestions = { ...failoverSuggestions };
      failoverSuggestionsCloned = true;
      changed = true;
    }
    return failoverSuggestions as Record<string, FailoverSuggestion>;
  };
  const mutPendingHandover = (): Record<string, PendingFailoverHandover> => {
    if (!pendingHandoverCloned) {
      pendingHandoverByThread = { ...pendingHandoverByThread };
      pendingHandoverCloned = true;
      changed = true;
    }
    return pendingHandoverByThread as Record<string, PendingFailoverHandover>;
  };
  const mutSubscriptions = (): Record<string, SubscriptionRecord> => {
    if (!subscriptionsCloned) {
      subscriptions = { ...subscriptions };
      subscriptionsCloned = true;
      changed = true;
    }
    return subscriptions as Record<string, SubscriptionRecord>;
  };
  const mutSubscriptionDedupeKeys = (): Record<string, SubscriptionDedupeState> => {
    if (!subscriptionDedupeKeysCloned) {
      subscriptionDedupeKeys = { ...subscriptionDedupeKeys };
      subscriptionDedupeKeysCloned = true;
      changed = true;
    }
    return subscriptionDedupeKeys as Record<string, SubscriptionDedupeState>;
  };
  const mutVerificationSpecs = (): Record<string, RepositoryVerificationSpec> => {
    if (!verificationSpecsCloned) {
      verificationSpecs = { ...verificationSpecs };
      verificationSpecsCloned = true;
      changed = true;
    }
    return verificationSpecs as Record<string, RepositoryVerificationSpec>;
  };
  const mutVerificationRuns = (): Record<string, VerificationRun> => {
    if (!verificationRunsCloned) {
      verificationRuns = { ...verificationRuns };
      verificationRunsCloned = true;
      changed = true;
    }
    return verificationRuns as Record<string, VerificationRun>;
  };
  const mutReviewVerdicts = (): Record<string, ReviewVerdict> => {
    if (!reviewVerdictsCloned) {
      reviewVerdicts = { ...reviewVerdicts };
      reviewVerdictsCloned = true;
      changed = true;
    }
    return reviewVerdicts as Record<string, ReviewVerdict>;
  };
  const mutDecisions = (): Record<string, Decision> => {
    if (!decisionsCloned) {
      decisions = { ...decisions };
      decisionsCloned = true;
      changed = true;
    }
    return decisions as Record<string, Decision>;
  };
  const mutExecutionPlans = (): Record<string, ExecutionPlan> => {
    if (!executionPlansCloned) {
      executionPlans = { ...executionPlans };
      executionPlansCloned = true;
      changed = true;
    }
    return executionPlans as Record<string, ExecutionPlan>;
  };
  const mutExecutionPlanNodes = (): Record<string, readonly ExecutionPlanNode[]> => {
    if (!executionPlanNodesCloned) {
      executionPlanNodes = { ...executionPlanNodes };
      executionPlanNodesCloned = true;
      changed = true;
    }
    return executionPlanNodes as Record<string, readonly ExecutionPlanNode[]>;
  };
  const mutRoutingOutcomes = (): Record<string, RoutingOutcome> => {
    if (!routingOutcomesCloned) {
      routingOutcomes = { ...routingOutcomes };
      routingOutcomesCloned = true;
      changed = true;
    }
    return routingOutcomes as Record<string, RoutingOutcome>;
  };
  const mutRepoBaseShaByRepoId = (): Record<string, string> => {
    if (!repoBaseShaByRepoIdCloned) {
      repoBaseShaByRepoId = { ...repoBaseShaByRepoId };
      repoBaseShaByRepoIdCloned = true;
      changed = true;
    }
    return repoBaseShaByRepoId as Record<string, string>;
  };
  const mutIntegrationTrains = (): Record<string, IntegrationTrain> => {
    if (!integrationTrainsCloned) {
      integrationTrains = { ...integrationTrains };
      integrationTrainsCloned = true;
      changed = true;
    }
    return integrationTrains as Record<string, IntegrationTrain>;
  };
  const mutWorkspaceVerificationRuns = (): Record<string, WorkspaceVerificationRun> => {
    if (!workspaceVerificationRunsCloned) {
      workspaceVerificationRuns = { ...workspaceVerificationRuns };
      workspaceVerificationRunsCloned = true;
      changed = true;
    }
    return workspaceVerificationRuns as Record<string, WorkspaceVerificationRun>;
  };
  const mutMediaArtifacts = (): Record<string, MediaArtifact> => {
    if (!mediaArtifactsCloned) {
      mediaArtifacts = { ...mediaArtifacts };
      mediaArtifactsCloned = true;
      changed = true;
    }
    return mediaArtifacts as Record<string, MediaArtifact>;
  };

  const syncBtwStatus = (threadId: string, status: ThreadStatus): void => {
    if (idx) {
      const chipIds = idx.getBtwChipsForWorker(threadId);
      if (!chipIds || chipIds.size === 0) {
        return;
      }
      for (const chipId of chipIds) {
        const chip = btwChips[chipId];
        if (chip && chip.status !== status) {
          mutBtwChips()[chipId] = { ...chip, status };
        }
      }
      return;
    }
    for (const chipId in btwChips) {
      const chip = btwChips[chipId];
      if (chip && chip.workerThreadId === threadId && chip.status !== status) {
        mutBtwChips()[chipId] = { ...chip, status };
      }
    }
  };

  const updateWorkerRunningIndex = (
    thread: Thread,
    prevStatus: ThreadStatus,
    nextStatus: ThreadStatus,
  ): void => {
    if (!idx || thread.role !== "worker" || prevStatus === nextStatus) {
      return;
    }
    if (prevStatus === "running") {
      idx.runningStatusWorkersByProject.delete(thread.projectId, thread.id);
    } else if (nextStatus === "running") {
      idx.runningStatusWorkersByProject.add(thread.projectId, thread.id);
    }
  };

  const findCurrentPrimaryRepoId = (projectId: string): string | null => {
    if (idx) {
      return idx.getPrimaryRepoId(projectId) ?? null;
    }
    for (const repoId in repositories) {
      const repo = repositories[repoId];
      if (repo && repo.projectId === projectId && repo.isPrimary) {
        return repo.id;
      }
    }
    return null;
  };

  /**
   * Canonical primary coordinator selection rule shared between incremental updates and
   * full `buildStateIndex`: the first thread in `threads` enumeration order with
   * `projectId` and `role === "coordinator"`. Fast O(1) when 0 or 1 coordinator exists.
   */
  const syncPrimaryCoordinator = (projectId: string): void => {
    if (!idx) {
      return;
    }
    const coordIds = idx.getCoordinatorIdsForProject(projectId);
    if (!coordIds || coordIds.size === 0) {
      idx.setCoordinator(projectId, null);
      return;
    }
    if (coordIds.size === 1) {
      for (const id of coordIds) {
        idx.setCoordinator(projectId, id);
        return;
      }
    }
    for (const tid in threads) {
      if (coordIds.has(tid)) {
        const t = threads[tid];
        if (t && t.projectId === projectId && t.role === "coordinator") {
          idx.setCoordinator(projectId, tid);
          return;
        }
      }
    }
    idx.setCoordinator(projectId, null);
  };

  const removeThreadFromRoleIndexes = (t: Thread): void => {
    if (!idx) {
      return;
    }
    if (t.role === "worker" && t.status === "running") {
      idx.runningStatusWorkersByProject.delete(t.projectId, t.id);
    } else if (t.role === "coordinator") {
      idx.coordinatorThreadIdsByProject.delete(t.projectId, t.id);
    }
    if (t.routing?.slot === "review" && t.routing.reviewOfThreadId) {
      idx.reviewThreadsByTarget.delete(t.routing.reviewOfThreadId, t.id);
    }
  };

  const addThreadToRoleIndexes = (t: Thread): void => {
    if (!idx) {
      return;
    }
    if (t.role === "worker" && t.status === "running") {
      idx.runningStatusWorkersByProject.add(t.projectId, t.id);
    } else if (t.role === "coordinator") {
      idx.coordinatorThreadIdsByProject.add(t.projectId, t.id);
    }
    if (t.routing?.slot === "review" && t.routing.reviewOfThreadId) {
      idx.reviewThreadsByTarget.add(t.routing.reviewOfThreadId, t.id);
    }
  };

  const pruneHistoryForThread = (threadId: string): void => {
    for (const msgId in messages) {
      const msg = messages[msgId];
      if (msg && msg.threadId === threadId && msg.status !== "streaming") {
        delete mutMessages()[msgId];
      }
    }
    for (const tcId in toolCalls) {
      const tc = toolCalls[tcId];
      if (tc && tc.threadId === threadId && tc.status !== "running") {
        delete mutToolCalls()[tcId];
      }
    }
  };

  const pruneHistoryForProject = (projectId: string): void => {
    let projectThreadIds: ReadonlySet<string> | undefined = idx?.getThreadIdsForProject(projectId);
    if (!projectThreadIds) {
      const collected = new Set<string>();
      for (const tid in threads) {
        if (threads[tid]?.projectId === projectId) {
          collected.add(tid);
        }
      }
      projectThreadIds = collected;
    }
    if (projectThreadIds.size === 0) {
      return;
    }
    for (const msgId in messages) {
      const msg = messages[msgId];
      if (msg && projectThreadIds.has(msg.threadId) && msg.status !== "streaming") {
        delete mutMessages()[msgId];
      }
    }
    for (const tcId in toolCalls) {
      const tc = toolCalls[tcId];
      if (tc && projectThreadIds.has(tc.threadId) && tc.status !== "running") {
        delete mutToolCalls()[tcId];
      }
    }
  };

  for (const event of events) {
    switch (event.eventType) {
      case "ProjectCreated": {
        const { project, repository, primaryThread } = event.payload;
        const prevThread = threads[primaryThread.id];
        mutProjects()[project.id] = project;
        if (repository) {
          mutRepositories()[repository.id] = repository;
        }
        mutThreads()[primaryThread.id] = primaryThread;
        mutNextOrdinal()[primaryThread.id] = nextOrdinalByThread[primaryThread.id] ?? 0;
        mutSharedContext()[project.id] =
          sharedContextByProject[project.id] ?? createEmptySharedContextState();
        mutAutonomousTurns()[project.id] = autonomousTurnsSinceUserByProject[project.id] ?? 0;
        mutAutonomousPaused()[project.id] = autonomousPausedByProject[project.id] ?? false;
        if (idx) {
          if (repository) {
            idx.repoIdsByProject.add(repository.projectId, repository.id);
            if (repository.isPrimary) {
              idx.setPrimaryRepoIfAbsent(repository.projectId, repository.id);
            }
          }
          if (prevThread) {
            removeThreadFromRoleIndexes(prevThread);
            if (prevThread.projectId !== primaryThread.projectId) {
              idx.threadIdsByProject.delete(prevThread.projectId, primaryThread.id);
            }
          }
          idx.threadIdsByProject.add(primaryThread.projectId, primaryThread.id);
          addThreadToRoleIndexes(primaryThread);
          if (prevThread?.role === "coordinator" || primaryThread.role === "coordinator") {
            syncPrimaryCoordinator(primaryThread.projectId);
            if (prevThread && prevThread.projectId !== primaryThread.projectId) {
              syncPrimaryCoordinator(prevThread.projectId);
            }
          }
        }
        break;
      }

      case "RepositoryAttached":
      case "RepositoryDetached":
      case "FolderSharedWriteChanged":
      case "PrimaryRepositoryChanged": {
        const { repository, primaryRepoId, resetCoordinatorIds } = event.payload;
        const nextRepos = mutRepositories();
        if (event.eventType === "RepositoryDetached") {
          delete nextRepos[repository.id];
          mutDetachedRepositories()[repository.id] = { ...repository, isPrimary: false };
          if (idx) {
            idx.repoIdsByProject.delete(repository.projectId, repository.id);
            idx.detachedRepoIdsByProject.add(repository.projectId, repository.id);
          }
        } else {
          const prevDetached = detachedRepositories[repository.id];
          if (prevDetached) {
            delete mutDetachedRepositories()[repository.id];
            if (idx) {
              idx.detachedRepoIdsByProject.delete(prevDetached.projectId, repository.id);
            }
          }
          nextRepos[repository.id] = repository;
          if (idx) {
            idx.repoIdsByProject.add(repository.projectId, repository.id);
          }
        }
        if (idx) {
          const projectRepoIds = idx.getRepoIdsForProject(event.projectId);
          if (projectRepoIds) {
            for (const repoId of projectRepoIds) {
              const repo = nextRepos[repoId];
              if (repo && repo.isPrimary !== (repo.id === primaryRepoId)) {
                nextRepos[repo.id] = { ...repo, isPrimary: repo.id === primaryRepoId };
              }
            }
          }
          const nextPrimaryId =
            primaryRepoId && nextRepos[primaryRepoId]?.projectId === event.projectId
              ? primaryRepoId
              : null;
          idx.setPrimaryRepo(event.projectId, nextPrimaryId);
        } else {
          for (const repoId in nextRepos) {
            const repo = nextRepos[repoId];
            if (
              repo &&
              repo.projectId === event.projectId &&
              repo.isPrimary !== (repo.id === primaryRepoId)
            ) {
              nextRepos[repo.id] = { ...repo, isPrimary: repo.id === primaryRepoId };
            }
          }
        }
        for (const id of resetCoordinatorIds) {
          const thread = threads[id];
          if (thread) {
            mutThreads()[id] = {
              ...thread,
              latestCheckpointRef: null,
              revision: thread.revision + 1,
              updatedAt: event.createdAt,
            };
          }
          if (id in worktrees) {
            delete mutWorktrees()[id];
          }
        }
        break;
      }

      case "LibraryItemChanged": {
        const { target, library, name } = event.payload;
        const hidden = isHidden(event.payload);
        if (target.kind === "project") {
          const project = projects[event.projectId];
          if (!project) {
            break;
          }
          mutProjects()[project.id] = { ...project, name, library, updatedAt: event.createdAt };
          if (hidden) {
            pruneHistoryForProject(project.id);
            const prefix = `${project.id}::`;
            const nextDedup = pruneSpawnDedupKeys(spawnDedupKeys, (key) => key.startsWith(prefix));
            if (nextDedup !== spawnDedupKeys) {
              spawnDedupKeys = nextDedup;
              changed = true;
            }
          }
          break;
        }
        if (target.kind === "arena") {
          const arena = arenas[target.arenaGroupId];
          if (arena)
            mutArenas()[arena.id] = { ...arena, title: name, library, updatedAt: event.createdAt };
          break;
        }
        const thread = threads[target.threadId];
        if (!thread) {
          break;
        }
        mutThreads()[thread.id] = {
          ...thread,
          title: name,
          library,
          revision: thread.revision + 1,
          updatedAt: event.createdAt,
        };
        if (hidden) {
          pruneHistoryForThread(thread.id);
          if (target.kind === "worker") {
            const nextDedup = pruneSpawnDedupKeys(
              spawnDedupKeys,
              (_key, entry) => entry.workerThreadId === thread.id,
            );
            if (nextDedup !== spawnDedupKeys) {
              spawnDedupKeys = nextDedup;
              changed = true;
            }
          }
        }
        break;
      }

      case "ChatLeft": {
        // 旧購読先のカーソルを進める。所属の確定は同一コミットの ChatMoved で行う。
        break;
      }

      case "ChatMoved": {
        const { threadId, chatContextStart } = event.payload;
        const thread = threads[threadId];
        if (!thread) {
          break;
        }
        mutThreads()[threadId] = {
          ...thread,
          projectId: event.projectId,
          chatContextStart,
          revision: thread.revision + 1,
          updatedAt: event.createdAt,
        };
        if (idx && thread.projectId !== event.projectId) {
          idx.threadIdsByProject.delete(thread.projectId, threadId);
          idx.threadIdsByProject.add(event.projectId, threadId);
          if (thread.role === "worker" && thread.status === "running") {
            idx.runningStatusWorkersByProject.delete(thread.projectId, threadId);
            idx.runningStatusWorkersByProject.add(event.projectId, threadId);
          } else if (thread.role === "coordinator") {
            idx.coordinatorThreadIdsByProject.delete(thread.projectId, threadId);
            idx.coordinatorThreadIdsByProject.add(event.projectId, threadId);
            syncPrimaryCoordinator(thread.projectId);
            syncPrimaryCoordinator(event.projectId);
          }
        }
        const movedMediaProjectId = event.projectId === CHAT_SCOPE ? null : event.projectId;
        for (const artifactId in mediaArtifacts) {
          const artifact = mediaArtifacts[artifactId];
          if (
            artifact &&
            artifact.threadId === threadId &&
            artifact.projectId !== movedMediaProjectId
          ) {
            mutMediaArtifacts()[artifactId] = { ...artifact, projectId: movedMediaProjectId };
          }
        }
        break;
      }

      case "MainChatMigrated": {
        const { threadId, coordinator, title } = event.payload;
        const old = threads[threadId];
        if (!old) {
          break;
        }
        const wt = worktrees[threadId];
        if (wt) {
          const nextWt = mutWorktrees();
          nextWt[coordinator.id] = { ...wt, threadId: coordinator.id };
          delete nextWt[threadId];
        }
        let movedPendingInbox = false;
        for (const itemId in inboxItems) {
          const item = inboxItems[itemId];
          if (item && item.threadId === threadId) {
            mutInboxItems()[itemId] = { ...item, threadId: coordinator.id };
            if (idx && item.status === "pending") {
              idx.pendingInboxByThread.delete(threadId, itemId);
              idx.pendingInboxByThread.add(coordinator.id, itemId);
              movedPendingInbox = true;
            }
          }
        }
        if (idx && movedPendingInbox) {
          idx.pendingInboxByThread.canonicalizeKey(coordinator.id, inboxItems);
        }
        for (const childId in threads) {
          const child = threads[childId];
          if (!child || child.parentThreadId !== threadId || child.role !== "worker") {
            continue;
          }
          mutThreads()[child.id] =
            child.origin === "fork"
              ? { ...child, forkFromSeq: child.forkFromSeq ?? event.payload.historyThroughSeq }
              : { ...child, parentThreadId: coordinator.id };
        }
        for (const chipId in btwChips) {
          const chip = btwChips[chipId];
          if (chip && chip.threadId === threadId) {
            mutBtwChips()[chipId] = { ...chip, threadId: coordinator.id };
          }
        }
        const prevCoordThread = threads[coordinator.id];
        const nextThreads = mutThreads();
        nextThreads[coordinator.id] = coordinator;
        const migratedOld: Thread = {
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
        };
        nextThreads[threadId] = migratedOld;
        mutNextOrdinal()[coordinator.id] = event.payload.nextChipOrdinal;
        if (idx) {
          removeThreadFromRoleIndexes(old);
          if (prevCoordThread && prevCoordThread.id !== threadId) {
            removeThreadFromRoleIndexes(prevCoordThread);
            if (prevCoordThread.projectId !== coordinator.projectId) {
              idx.threadIdsByProject.delete(prevCoordThread.projectId, prevCoordThread.id);
            }
          }
          if (coordinator.id !== threadId) {
            idx.threadIdsByProject.add(coordinator.projectId, coordinator.id);
            addThreadToRoleIndexes(coordinator);
          }
          addThreadToRoleIndexes(migratedOld);
          syncPrimaryCoordinator(old.projectId);
          if (coordinator.projectId !== old.projectId) {
            syncPrimaryCoordinator(coordinator.projectId);
          }
          if (
            prevCoordThread &&
            prevCoordThread.projectId !== old.projectId &&
            prevCoordThread.projectId !== coordinator.projectId
          ) {
            syncPrimaryCoordinator(prevCoordThread.projectId);
          }
        }
        break;
      }

      case "ThreadCreated": {
        const { thread } = event.payload;
        const prevThread = threads[thread.id];
        const usedFamilies = mergeModelFamilies(
          thread.usedFamilies,
          inferModelFamily(thread.preferredEngine, thread.preferredModel),
          thread.routing?.family,
        );
        mutThreads()[thread.id] = {
          ...thread,
          ...(thread.role === "worker" && thread.repoId === undefined
            ? { repoId: findCurrentPrimaryRepoId(thread.projectId) }
            : {}),
          usedFamilies,
        };
        mutNextOrdinal()[thread.id] = nextOrdinalByThread[thread.id] ?? 0;
        if (idx) {
          if (prevThread) {
            removeThreadFromRoleIndexes(prevThread);
            if (prevThread.projectId !== thread.projectId) {
              idx.threadIdsByProject.delete(prevThread.projectId, thread.id);
            }
          }
          idx.threadIdsByProject.add(thread.projectId, thread.id);
          addThreadToRoleIndexes(thread);
          if (prevThread?.role === "coordinator" || thread.role === "coordinator") {
            syncPrimaryCoordinator(thread.projectId);
            if (prevThread && prevThread.projectId !== thread.projectId) {
              syncPrimaryCoordinator(prevThread.projectId);
            }
          }
        }
        break;
      }

      case "ThreadPermissionModeUpdated": {
        const existing = threads[event.payload.threadId];
        if (existing)
          mutThreads()[existing.id] = {
            ...existing,
            permissionMode: event.payload.permissionMode,
            revision: existing.revision + 1,
            updatedAt: event.createdAt,
          };
        break;
      }

      case "ThreadEngineSwitched": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        const usedFamilies = mergeModelFamilies(
          existing.usedFamilies,
          inferModelFamily(existing.preferredEngine, existing.preferredModel),
          inferModelFamily(event.payload.engine, event.payload.model),
        );
        if (idx) {
          const chipIds = idx.getBtwChipsForWorker(existing.id);
          if (chipIds) {
            for (const chipId of chipIds) {
              const chip = btwChips[chipId];
              if (chip && chip.engine !== event.payload.engine) {
                mutBtwChips()[chipId] = { ...chip, engine: event.payload.engine };
              }
            }
          }
        } else {
          for (const chipId in btwChips) {
            const chip = btwChips[chipId];
            if (
              chip &&
              chip.workerThreadId === existing.id &&
              chip.engine !== event.payload.engine
            ) {
              mutBtwChips()[chipId] = { ...chip, engine: event.payload.engine };
            }
          }
        }
        const existingPendingHandover = pendingHandoverByThread[existing.id];
        if (
          existingPendingHandover &&
          existingPendingHandover.targetEngine !== event.payload.engine
        ) {
          delete mutPendingHandover()[existing.id];
        }
        mutThreads()[existing.id] = {
          ...existing,
          preferredEngine: event.payload.engine,
          preferredModel: event.payload.model,
          preferredEffort: event.payload.effort,
          usedFamilies,
          revision: existing.revision + 1,
          updatedAt: event.createdAt,
        };
        break;
      }

      case "ThreadStatusChanged": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        syncBtwStatus(existing.id, event.payload.status);
        if (event.payload.status === "archived" && pendingHandoverByThread[existing.id]) {
          delete mutPendingHandover()[existing.id];
        }
        mutThreads()[existing.id] = {
          ...existing,
          status: event.payload.status,
          revision: existing.revision + 1,
          updatedAt: event.createdAt,
        };
        updateWorkerRunningIndex(existing, existing.status, event.payload.status);
        if (event.payload.status === "archived") {
          pruneHistoryForThread(existing.id);
          const nextDedup = pruneSpawnDedupKeys(
            spawnDedupKeys,
            (_key, entry) => entry.workerThreadId === existing.id,
          );
          if (nextDedup !== spawnDedupKeys) {
            spawnDedupKeys = nextDedup;
            changed = true;
          }
        }
        break;
      }

      case "TurnRequested": {
        const { turn } = event.payload;
        const thread = threads[turn.threadId];
        if (thread?.role === "coordinator" || turn.threadId === `triage:${event.projectId}`) {
          if (turn.triggerKind === "user") {
            mutAutonomousTurns()[event.projectId] = 0;
          } else if (isAutonomousTrigger(turn.triggerKind)) {
            const prev = autonomousTurnsSinceUserByProject[event.projectId] ?? 0;
            mutAutonomousTurns()[event.projectId] = prev + 1;
          }
        }
        if (thread && turn.triggerKind === "user" && (thread.repairAttemptsSinceUser ?? 0) !== 0) {
          mutThreads()[thread.id] = {
            ...thread,
            repairAttemptsSinceUser: 0,
            updatedAt: event.createdAt,
          };
        }
        if (pendingHandoverByThread[turn.threadId]) {
          delete mutPendingHandover()[turn.threadId];
        }
        mutTurns()[turn.id] = turn;
        if (idx) {
          idx.markThreadHasTurn(turn.threadId);
          if (typeof turn.ordinal === "number") {
            idx.maxTurnOrdinal(turn.threadId, turn.ordinal);
          }
          if (isTurnActive(turn.status)) {
            idx.activeTurnIdsByThread.add(turn.threadId, turn.id);
          }
        }
        break;
      }

      case "TurnDispatched": {
        const existing = turns[event.payload.turnId];
        if (!existing) {
          break;
        }
        mutTurns()[existing.id] = {
          ...existing,
          status: "dispatched",
          engineSessionId: event.payload.engineSessionId,
          startCheckpointRef: event.payload.startCheckpointRef,
          preambleBlobSha256: event.payload.preambleBlobSha256,
          ...(event.payload.executionEngine
            ? {
                executionEngine: event.payload.executionEngine,
                executionModel: event.payload.executionModel ?? null,
                executionEffort: event.payload.executionEffort ?? null,
              }
            : {}),
        };
        break;
      }

      case "TurnStreaming": {
        const existing = turns[event.payload.turnId];
        if (!existing) {
          break;
        }
        mutTurns()[existing.id] = {
          ...existing,
          status: "streaming",
        };
        break;
      }

      case "TurnUsageRecorded":
      case "TurnDispositionDeclared":
      case "BackgroundTurnFeedbackRecorded": {
        const turn = turns[event.payload.turnId];
        if (turn) mutTurns()[turn.id] = { ...turn, ...event.payload.attention };
        break;
      }
      case "TurnCompleted": {
        const existing = turns[event.payload.turnId];
        if (!existing) {
          break;
        }
        const existingThread = threads[existing.threadId];
        if (
          existingThread &&
          (event.payload.endCheckpointRef ||
            existingThread.pendingVerificationTurnId === existing.id)
        ) {
          mutThreads()[existingThread.id] = {
            ...existingThread,
            ...(event.payload.endCheckpointRef
              ? { latestCheckpointRef: event.payload.endCheckpointRef }
              : {}),
            ...(existingThread.pendingVerificationTurnId === existing.id
              ? { pendingVerificationTurnId: null }
              : {}),
            updatedAt: event.createdAt,
          };
        }
        mutTurns()[existing.id] = {
          ...existing,
          ...(event.payload.disposition !== undefined
            ? {
                disposition: event.payload.disposition,
                dispositionReason: event.payload.dispositionReason ?? null,
                dispositionHeadline: event.payload.dispositionHeadline ?? null,
              }
            : {}),
          ...(event.payload.madeProgress !== undefined
            ? { madeProgress: event.payload.madeProgress }
            : {}),
          ...(event.payload.reportedTokens !== undefined
            ? { reportedTokens: event.payload.reportedTokens }
            : {}),
          status: "completed",
          endCheckpointRef: event.payload.endCheckpointRef,
          endedAt: event.payload.endedAt,
        };
        if (idx) {
          idx.activeTurnIdsByThread.delete(existing.threadId, existing.id);
        }
        {
          const prefix = `${event.projectId}::${existing.id}::`;
          const nextDedup = pruneSpawnDedupKeys(spawnDedupKeys, (key) => key.startsWith(prefix));
          if (nextDedup !== spawnDedupKeys) {
            spawnDedupKeys = nextDedup;
            changed = true;
          }
        }
        break;
      }

      case "TurnFailed": {
        const existing = turns[event.payload.turnId];
        if (!existing) {
          break;
        }
        const existingThread = threads[existing.threadId];
        if (
          existingThread &&
          (event.payload.endCheckpointRef ||
            existingThread.pendingVerificationTurnId === existing.id)
        ) {
          mutThreads()[existingThread.id] = {
            ...existingThread,
            ...(event.payload.endCheckpointRef
              ? { latestCheckpointRef: event.payload.endCheckpointRef }
              : {}),
            ...(existingThread.pendingVerificationTurnId === existing.id
              ? { pendingVerificationTurnId: null }
              : {}),
            updatedAt: event.createdAt,
          };
        }
        mutTurns()[existing.id] = {
          ...existing,
          ...(event.payload.disposition !== undefined
            ? {
                disposition: event.payload.disposition,
                dispositionReason: event.payload.dispositionReason ?? null,
                dispositionHeadline: event.payload.dispositionHeadline ?? null,
              }
            : {}),
          ...(event.payload.madeProgress !== undefined
            ? { madeProgress: event.payload.madeProgress }
            : {}),
          ...(event.payload.reportedTokens !== undefined
            ? { reportedTokens: event.payload.reportedTokens }
            : {}),
          status: "failed",
          errorKind: event.payload.errorKind,
          errorDetail: event.payload.errorDetail,
          endCheckpointRef: event.payload.endCheckpointRef,
          endedAt: event.payload.endedAt,
        };
        if (idx) {
          idx.activeTurnIdsByThread.delete(existing.threadId, existing.id);
        }
        {
          const prefix = `${event.projectId}::${existing.id}::`;
          const nextDedup = pruneSpawnDedupKeys(spawnDedupKeys, (key) => key.startsWith(prefix));
          if (nextDedup !== spawnDedupKeys) {
            spawnDedupKeys = nextDedup;
            changed = true;
          }
        }
        break;
      }

      case "TurnInterrupted": {
        const existing = turns[event.payload.turnId];
        if (!existing) {
          break;
        }
        const existingThread = threads[existing.threadId];
        if (existingThread && existingThread.pendingVerificationTurnId === existing.id) {
          mutThreads()[existingThread.id] = {
            ...existingThread,
            pendingVerificationTurnId: null,
            updatedAt: event.createdAt,
          };
        }
        if (
          (event.payload.clearPendingHandover === true ||
            event.payload.reason === "cancelled_by_user") &&
          pendingHandoverByThread[existing.threadId]
        ) {
          delete mutPendingHandover()[existing.threadId];
        }
        mutTurns()[existing.id] = {
          ...existing,
          ...(event.payload.disposition !== undefined
            ? {
                disposition: event.payload.disposition,
                dispositionReason: event.payload.dispositionReason ?? null,
                dispositionHeadline: event.payload.dispositionHeadline ?? null,
              }
            : {}),
          ...(event.payload.madeProgress !== undefined
            ? { madeProgress: event.payload.madeProgress }
            : {}),
          ...(event.payload.reportedTokens !== undefined
            ? { reportedTokens: event.payload.reportedTokens }
            : {}),
          status: "interrupted",
          errorDetail: event.payload.reason,
          endedAt: event.payload.endedAt,
        };
        if (idx) {
          idx.activeTurnIdsByThread.delete(existing.threadId, existing.id);
        }
        {
          const prefix = `${event.projectId}::${existing.id}::`;
          const nextDedup = pruneSpawnDedupKeys(spawnDedupKeys, (key) => key.startsWith(prefix));
          if (nextDedup !== spawnDedupKeys) {
            spawnDedupKeys = nextDedup;
            changed = true;
          }
        }
        break;
      }

      case "MessageStarted": {
        const { item, ordinal } = event.payload;
        const currentNext = nextOrdinalByThread[item.threadId] ?? 0;
        mutNextOrdinal()[item.threadId] = Math.max(currentNext, ordinal + 1);
        if (
          item.status === "streaming" ||
          !isThreadHistoryPruned(threads[item.threadId], projects)
        ) {
          mutMessages()[item.id] = {
            ...item,
            ordinal,
            createdAt: item.createdAt ?? event.createdAt,
          };
          if (idx && item.status === "streaming") {
            idx.streamingMessagesByTurn.add(item.turnId, item.id);
          }
        }
        break;
      }

      case "MessageModelResolved": {
        const { messageId, model } = event.payload;
        const existing = messages[messageId];
        if (existing && existing.model !== model) mutMessages()[messageId] = { ...existing, model };
        break;
      }
      case "MessageCompleted": {
        const existing = messages[event.payload.messageId];
        if (!existing) {
          break;
        }
        if (idx && existing.status === "streaming") {
          idx.streamingMessagesByTurn.delete(existing.turnId, existing.id);
        }
        if (isThreadHistoryPruned(threads[existing.threadId], projects)) {
          delete mutMessages()[existing.id];
        } else {
          mutMessages()[existing.id] = {
            ...existing,
            status: "complete",
            ...(event.payload.model ? { model: event.payload.model } : {}),
            text: event.payload.text,
          };
        }
        break;
      }

      case "MessageInterrupted": {
        const existing = messages[event.payload.messageId];
        if (!existing) {
          break;
        }
        if (idx && existing.status === "streaming") {
          idx.streamingMessagesByTurn.delete(existing.turnId, existing.id);
        }
        if (isThreadHistoryPruned(threads[existing.threadId], projects)) {
          delete mutMessages()[existing.id];
        } else {
          mutMessages()[existing.id] = {
            ...existing,
            status: "interrupted",
            text: event.payload.text,
          };
        }
        break;
      }

      case "HtmlArtifactPresented": {
        const { threadId, ordinal } = event.payload.item;
        mutNextOrdinal()[threadId] = Math.max(nextOrdinalByThread[threadId] ?? 0, ordinal + 1);
        break;
      }

      case "ToolCallStarted": {
        const { item, ordinal } = event.payload;
        const currentNext = nextOrdinalByThread[item.threadId] ?? 0;
        mutNextOrdinal()[item.threadId] = Math.max(currentNext, ordinal + 1);
        const prev = toolCalls[item.id];
        if (idx && prev) {
          idx.runningToolCallsByTurn.delete(prev.turnId, prev.id);
        }
        if (item.status === "running" || !isThreadHistoryPruned(threads[item.threadId], projects)) {
          if (idx && item.status === "running") {
            idx.runningToolCallsByTurn.add(item.turnId, item.id);
          }
          mutToolCalls()[item.id] = {
            ...item,
            failureAttribution: item.failureAttribution ?? null,
            outputSummary: item.outputSummary ?? null,
            ordinal,
            createdAt: item.createdAt ?? event.createdAt,
          };
        } else if (prev) {
          delete mutToolCalls()[item.id];
        }
        break;
      }

      case "ToolCallUpdated": {
        const existing = toolCalls[event.payload.toolCallId];
        if (!existing) {
          break;
        }
        mutToolCalls()[existing.id] = {
          ...existing,
          ...(event.payload.toolName !== undefined ? { toolName: event.payload.toolName } : {}),
          ...(event.payload.toolKind !== undefined ? { toolKind: event.payload.toolKind } : {}),
          ...(event.payload.inputSummary !== undefined
            ? { inputSummary: event.payload.inputSummary }
            : {}),
        };
        break;
      }

      case "ToolCallCompleted": {
        const existing = toolCalls[event.payload.toolCallId];
        if (!existing) {
          break;
        }
        idx?.runningToolCallsByTurn.delete(existing.turnId, existing.id);
        if (isThreadHistoryPruned(threads[existing.threadId], projects)) {
          delete mutToolCalls()[existing.id];
        } else {
          mutToolCalls()[existing.id] = {
            ...existing,
            status: event.payload.status,
            failureAttribution: event.payload.failureAttribution ?? null,
            outputSummary: event.payload.outputSummary ?? null,
            outputBlobSha256: event.payload.outputBlobSha256,
            ...(event.payload.toolName !== undefined ? { toolName: event.payload.toolName } : {}),
            ...(event.payload.toolKind !== undefined ? { toolKind: event.payload.toolKind } : {}),
            ...(event.payload.inputSummary !== undefined
              ? { inputSummary: event.payload.inputSummary }
              : {}),
          };
        }
        break;
      }

      case "PrivilegedCommandRequested":
      case "PrivilegedCommandResolved":
      case "PrivilegedCommandStarted":
      case "PrivilegedCommandFinished":
      case "PrivilegedCommandCancelled":
      case "PrivilegedCommandExpired":
      case "PrivilegedCommandInterrupted": {
        const item = event.payload.command;
        const active = { ...privilegedCommands };
        if (
          item.status === "awaiting_approval" ||
          item.status === "approved" ||
          item.status === "started"
        )
          active[item.operationId] = item;
        else delete active[item.operationId];
        changed = true;
        privilegedCommands = active;
        break;
      }
      case "PermissionRequested": {
        const { permission } = event.payload;
        mutPermissions()[permission.id] = permission;
        if (idx && permission.status === "pending") {
          idx.pendingPermissionsByThread.add(permission.threadId, permission.id);
          idx.pendingPermissionsByTurn.add(permission.turnId, permission.id);
        }
        break;
      }

      case "PermissionResolved": {
        const existing = permissions[event.payload.permissionId];
        if (!existing) {
          break;
        }
        mutPermissions()[existing.id] = {
          ...existing,
          status: event.payload.decision,
          resolvedAt: event.payload.resolvedAt,
        };
        if (idx && existing.status === "pending") {
          idx.pendingPermissionsByThread.delete(existing.threadId, existing.id);
          idx.pendingPermissionsByTurn.delete(existing.turnId, existing.id);
        }
        break;
      }

      case "PermissionCancelled": {
        const existing = permissions[event.payload.permissionId];
        if (!existing) {
          break;
        }
        mutPermissions()[existing.id] = {
          ...existing,
          status: "cancelled",
          resolvedAt: event.payload.resolvedAt,
        };
        if (idx && existing.status === "pending") {
          idx.pendingPermissionsByThread.delete(existing.threadId, existing.id);
          idx.pendingPermissionsByTurn.delete(existing.turnId, existing.id);
        }
        break;
      }

      case "PermissionExpired": {
        const existing = permissions[event.payload.permissionId];
        if (!existing) {
          break;
        }
        mutPermissions()[existing.id] = {
          ...existing,
          status: "expired",
          resolvedAt: event.payload.resolvedAt,
        };
        if (idx && existing.status === "pending") {
          idx.pendingPermissionsByThread.delete(existing.threadId, existing.id);
          idx.pendingPermissionsByTurn.delete(existing.turnId, existing.id);
        }
        break;
      }

      case "ElicitationRequested": {
        const { elicitation } = event.payload;
        mutElicitations()[elicitation.id] = elicitation;
        if (idx && elicitation.status === "pending") {
          idx.pendingElicitationsByThread.add(elicitation.threadId, elicitation.id);
          idx.pendingElicitationsByTurn.add(elicitation.turnId, elicitation.id);
        }
        break;
      }

      case "ElicitationResolved": {
        const existing = elicitations[event.payload.elicitationId];
        if (!existing) {
          break;
        }
        const nextStatus =
          event.payload.action === "accept"
            ? "accepted"
            : event.payload.action === "decline"
              ? "declined"
              : "cancelled";
        mutElicitations()[existing.id] = {
          ...existing,
          status: nextStatus,
          deliveryStatus: "pending",
          responseAction: event.payload.action,
          responseContent: event.payload.responseContent,
          resolvedAt: event.payload.resolvedAt,
        };
        if (idx && existing.status === "pending") {
          idx.pendingElicitationsByThread.delete(existing.threadId, existing.id);
          idx.pendingElicitationsByTurn.delete(existing.turnId, existing.id);
        }
        break;
      }

      case "ElicitationDelivered": {
        const existing = elicitations[event.payload.elicitationId];
        if (!existing || existing.deliveryStatus === "delivered") {
          break;
        }
        mutElicitations()[existing.id] = {
          ...existing,
          deliveryStatus: "delivered",
        };
        break;
      }

      case "ElicitationDeliveryFailed": {
        const existing = elicitations[event.payload.elicitationId];
        const nextDeliveryStatus = event.payload.deliveryStatus ?? "failed";
        if (!existing || existing.deliveryStatus === nextDeliveryStatus) {
          break;
        }
        mutElicitations()[existing.id] = {
          ...existing,
          deliveryStatus: nextDeliveryStatus,
        };
        break;
      }

      case "ElicitationCancelled": {
        const existing = elicitations[event.payload.elicitationId];
        if (!existing) {
          break;
        }
        mutElicitations()[existing.id] = {
          ...existing,
          status: "cancelled",
          resolvedAt: event.payload.resolvedAt,
        };
        if (idx && existing.status === "pending") {
          idx.pendingElicitationsByThread.delete(existing.threadId, existing.id);
          idx.pendingElicitationsByTurn.delete(existing.turnId, existing.id);
        }
        break;
      }

      case "ElicitationExpired": {
        const existing = elicitations[event.payload.elicitationId];
        if (!existing) {
          break;
        }
        mutElicitations()[existing.id] = {
          ...existing,
          status: "expired",
          resolvedAt: event.payload.resolvedAt,
        };
        if (idx && existing.status === "pending") {
          idx.pendingElicitationsByThread.delete(existing.threadId, existing.id);
          idx.pendingElicitationsByTurn.delete(existing.turnId, existing.id);
        }
        break;
      }

      case "WorktreeCreated": {
        const { worktree } = event.payload;
        const existing = worktrees[worktree.threadId];
        if (existing && existing.repoId !== worktree.repoId) {
          const candidatePrimary = repositories[worktree.repoId]?.isPrimary ? 1 : 0;
          const existingPrimary = repositories[existing.repoId]?.isPrimary ? 1 : 0;
          const preferCandidate =
            candidatePrimary !== existingPrimary
              ? candidatePrimary > existingPrimary
              : worktree.repoId < existing.repoId;
          if (!preferCandidate) {
            break;
          }
        }
        mutWorktrees()[worktree.threadId] = worktree;
        break;
      }

      case "WorktreeRemoved": {
        const { threadId } = event.payload;
        if (!(threadId in worktrees)) {
          break;
        }
        delete mutWorktrees()[threadId];
        break;
      }

      case "ConflictsUpdated": {
        const { threadId, conflicts: nextThreadConflicts } = event.payload;
        const existingThread = threads[threadId];
        if (existingThread) {
          const conflictThreadIds = [
            ...new Set(nextThreadConflicts.map((c) => c.conflictingThreadId)),
          ];
          mutThreads()[threadId] = {
            ...existingThread,
            conflictThreadIds,
            conflictDetails: nextThreadConflicts,
            revision: existingThread.revision + 1,
            updatedAt: event.createdAt,
          };
        }
        mutConflicts()[threadId] = nextThreadConflicts;
        break;
      }

      case "WorkRequestUpserted": {
        const { workRequest } = event.payload;
        workRequests = { ...workRequests, [workRequest.id]: workRequest };
        changed = true;
        break;
      }
      case "CoordinatorPromptIntakeUpserted": {
        const { intake } = event.payload;
        promptIntakes = { ...promptIntakes, [intake.userMessageId]: intake };
        changed = true;
        break;
      }
      case "PullRequestMerged":
      case "PullRequestCreated": {
        const { pr } = event.payload;
        const existingList = prs[pr.threadId] ?? [];
        const filtered = existingList.filter((item) => item.prUrl !== pr.prUrl);
        filtered.push(pr);
        mutPrs()[pr.threadId] = filtered;
        break;
      }

      case "TaskUpserted": {
        const { task } = event.payload;
        const prevTask = tasks[task.id];
        mutTasks()[task.id] = task;
        if (idx) {
          if (
            prevTask &&
            prevTask.assignedThreadId !== null &&
            prevTask.assignedThreadId !== task.assignedThreadId
          ) {
            idx.taskIdsByAssignedThread.delete(prevTask.assignedThreadId, task.id);
          }
          if (task.assignedThreadId !== null) {
            idx.taskIdsByAssignedThread.add(task.assignedThreadId, task.id);
          }
        }
        break;
      }

      case "WorkerFinished": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        const shouldTrackPendingVerification =
          event.payload.status === "done" &&
          event.payload.turnId !== null &&
          getRepoVerificationSpec({ verificationSpecs }, existing.repoId) !== undefined;
        mutThreads()[existing.id] = {
          ...existing,
          finishSummary: event.payload.summary,
          finishNextSteps: event.payload.nextSteps,
          ...(shouldTrackPendingVerification
            ? { pendingVerificationTurnId: event.payload.turnId }
            : {}),
          revision: event.payload.revision,
          updatedAt: event.createdAt,
        };
        break;
      }

      case "WorkerCheckpointRecorded": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        mutThreads()[existing.id] = {
          ...existing,
          latestCheckpointSummary: event.payload.summary,
          finishNextSteps: event.payload.nextSteps,
          revision: event.payload.revision,
          updatedAt: event.createdAt,
        };
        break;
      }

      case "SharedContextCurationProposalUpserted":
      case "SharedContextCurated":
      case "SharedContextCurationReverted": {
        const prev = sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
        mutSharedContext()[event.projectId] = projectContextCuration(
          prev,
          event.payload.proposal,
          event.eventType === "SharedContextCurationProposalUpserted" ? undefined : event.payload,
        );
        break;
      }
      case "SharedContextDocUpdated": {
        const { doc, overallVersion } = event.payload;
        const prev = sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
        mutSharedContext()[event.projectId] = {
          ...prev,
          docs: {
            ...prev.docs,
            [doc.docName]: doc,
          },
          lastRewriteVersion: overallVersion,
          overallVersion,
        };
        break;
      }

      case "SharedContextEntryAppended": {
        const { entry, docVersion, overallVersion } = event.payload;
        const prev = sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
        const existingDoc = prev.docs[entry.docName];
        const nextDoc: SharedContextDoc = {
          projectId: event.projectId,
          docName: entry.docName,
          version: docVersion,
          sections: existingDoc?.sections ?? [],
          updatedAt: event.createdAt,
        };
        mutSharedContext()[event.projectId] = {
          ...prev,
          docs: {
            ...prev.docs,
            [entry.docName]: nextDoc,
          },
          entries: [...prev.entries, entry],
          overallVersion,
        };
        break;
      }

      case "SharedContextProposalUpserted": {
        const { proposal } = event.payload;
        const prev = sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
        const existingIdx = prev.proposals.findIndex((p) => p.id === proposal.id);
        const nextProposals =
          existingIdx >= 0
            ? prev.proposals.map((p, i) => (i === existingIdx ? proposal : p))
            : [...prev.proposals, proposal];
        mutSharedContext()[event.projectId] = {
          ...prev,
          proposals: nextProposals,
        };
        break;
      }

      case "InboxItemEnqueued": {
        const { item, supersededItemIds } = event.payload;
        const target = mutInboxItems();
        for (const oldId of supersededItemIds) {
          const oldItem = target[oldId];
          if (oldItem) {
            if (idx) {
              if (oldItem.status === "pending") {
                idx.pendingInboxByThread.delete(oldItem.threadId, oldId);
              } else if (oldItem.status === "delivered" && oldItem.deliveredTurnId !== null) {
                idx.deliveredInboxByTurn.delete(oldItem.deliveredTurnId, oldId);
              }
            }
            target[oldId] = { ...oldItem, status: "superseded" };
          }
        }
        const prevItem = target[item.id];
        if (idx && prevItem) {
          if (prevItem.status === "pending") {
            idx.pendingInboxByThread.delete(prevItem.threadId, prevItem.id);
          } else if (prevItem.status === "delivered" && prevItem.deliveredTurnId !== null) {
            idx.deliveredInboxByTurn.delete(prevItem.deliveredTurnId, prevItem.id);
          }
        }
        target[item.id] =
          item.kind === "worker_finished" || item.kind === "worker_question"
            ? { ...item, receivedAt: item.receivedAt ?? event.createdAt }
            : item;
        if (idx) {
          if (item.status === "pending") {
            idx.pendingInboxByThread.add(item.threadId, item.id);
            if (prevItem !== undefined || isArrayIndexKey(item.id)) {
              idx.pendingInboxByThread.canonicalizeKey(item.threadId, target);
            }
          } else if (item.status === "delivered" && item.deliveredTurnId !== null) {
            idx.deliveredInboxByTurn.add(item.deliveredTurnId, item.id);
            idx.deliveredInboxByTurn.canonicalizeKey(item.deliveredTurnId, target);
          }
        }
        break;
      }

      case "InboxBatchDelivered": {
        const { turnId, itemIds } = event.payload;
        const target = mutInboxItems();
        for (const id of itemIds) {
          const existing = target[id];
          if (existing) {
            if (idx) {
              if (existing.status === "pending") {
                idx.pendingInboxByThread.delete(existing.threadId, id);
              } else if (existing.status === "delivered" && existing.deliveredTurnId !== null) {
                idx.deliveredInboxByTurn.delete(existing.deliveredTurnId, id);
              }
              idx.deliveredInboxByTurn.add(turnId, id);
            }
            target[id] = {
              ...existing,
              status: "delivered",
              deliveredTurnId: turnId,
            };
          }
        }
        if (idx) {
          idx.deliveredInboxByTurn.canonicalizeKey(turnId, target);
        }
        break;
      }

      case "InboxBatchRequeued": {
        const { itemIds } = event.payload;
        const target = mutInboxItems();
        let singleTouchedThreadId: string | null = null;
        let touchedThreadIds: Set<string> | null = null;
        for (const id of itemIds) {
          const existing = target[id];
          if (existing) {
            if (idx) {
              if (existing.status === "delivered" && existing.deliveredTurnId !== null) {
                idx.deliveredInboxByTurn.delete(existing.deliveredTurnId, id);
              }
              idx.pendingInboxByThread.add(existing.threadId, id);
              if (singleTouchedThreadId === null) {
                singleTouchedThreadId = existing.threadId;
              } else if (singleTouchedThreadId !== existing.threadId) {
                if (!touchedThreadIds) {
                  touchedThreadIds = new Set<string>([singleTouchedThreadId]);
                }
                touchedThreadIds.add(existing.threadId);
              }
            }
            target[id] = {
              ...existing,
              status: "pending",
              deliveredTurnId: null,
            };
          }
        }
        if (idx) {
          if (touchedThreadIds) {
            for (const tid of touchedThreadIds) {
              idx.pendingInboxByThread.canonicalizeKey(tid, target);
            }
          } else if (singleTouchedThreadId !== null) {
            idx.pendingInboxByThread.canonicalizeKey(singleTouchedThreadId, target);
          }
        }
        break;
      }

      case "AutonomousLoopPaused": {
        mutAutonomousTurns()[event.projectId] = event.payload.consecutiveTurns;
        mutAutonomousPaused()[event.projectId] = true;
        break;
      }

      case "AutonomousLoopResumed": {
        mutAutonomousTurns()[event.projectId] = event.payload.consecutiveTurns;
        mutAutonomousPaused()[event.projectId] = false;
        break;
      }

      case "CoordinatorViolationRecorded": {
        const { violation } = event.payload;
        const prev = violations[event.projectId] ?? [];
        mutViolations()[event.projectId] = [...prev, violation];
        break;
      }

      case "ProjectSettingsUpdated": {
        const { project } = event.payload;
        mutProjects()[project.id] = project;
        break;
      }

      case "SubscriptionCreated":
      case "SubscriptionUpdated": {
        const { subscription } = event.payload;
        mutSubscriptions()[subscription.id] = subscription;
        break;
      }

      case "SubscriptionDeleted": {
        const { subscriptionId } = event.payload;
        if (!subscriptions[subscriptionId]) {
          break;
        }
        delete mutSubscriptions()[subscriptionId];
        if (subscriptionDedupeKeys[subscriptionId]) {
          delete mutSubscriptionDedupeKeys()[subscriptionId];
        }
        break;
      }

      case "SubscriptionTriggered": {
        const { subscription, trigger, inboxItemId } = event.payload;
        mutSubscriptions()[subscription.id] = subscription;
        if (inboxItemId !== null) {
          const prevBucket = subscriptionDedupeKeys[subscription.id];
          const nextBucket = recordSubscriptionDedupeKey(
            prevBucket,
            trigger.dedupeKey,
            inboxItemId,
          );
          if (nextBucket !== prevBucket) {
            mutSubscriptionDedupeKeys()[subscription.id] = nextBucket;
          }
        }
        break;
      }

      case "WorkerRouted": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        const usedFamilies = mergeModelFamilies(
          existing.usedFamilies,
          inferModelFamily(existing.preferredEngine, existing.preferredModel),
          event.payload.routing.family,
        );
        mutThreads()[existing.id] = {
          ...existing,
          routing: event.payload.routing,
          usedFamilies,
          updatedAt: event.createdAt,
        };
        if (idx) {
          if (existing.routing?.slot === "review" && existing.routing.reviewOfThreadId) {
            idx.reviewThreadsByTarget.delete(existing.routing.reviewOfThreadId, existing.id);
          }
          if (event.payload.routing.slot === "review" && event.payload.routing.reviewOfThreadId) {
            idx.reviewThreadsByTarget.add(event.payload.routing.reviewOfThreadId, existing.id);
          }
        }
        break;
      }

      case "BtwSpawned": {
        const { chip, ordinal } = event.payload;
        const currentNext = nextOrdinalByThread[chip.threadId] ?? 0;
        mutBtwChips()[chip.id] = chip;
        mutNextOrdinal()[chip.threadId] = Math.max(currentNext, ordinal + 1);
        if (idx) {
          idx.btwChipsByWorker.add(chip.workerThreadId, chip.id);
        }
        break;
      }

      case "ArenaStarted":
      case "ArenaUpdated":
      case "ArenaWinnerAdopted":
      case "ArenaDiscarded": {
        const { arena } = event.payload;
        const prevArena = arenas[arena.id];
        const repoId =
          arena.repoId ??
          prevArena?.repoId ??
          findCurrentPrimaryRepoId(arena.projectId) ??
          undefined;
        const nextArena = arena.repoId === undefined && repoId ? { ...arena, repoId } : arena;
        mutArenas()[arena.id] = nextArena;
        if (idx) {
          if (
            prevArena?.dedupKey &&
            (prevArena.projectId !== nextArena.projectId ||
              prevArena.dedupKey !== nextArena.dedupKey)
          ) {
            if (idx.deleteArenaDedupKey(prevArena.projectId, prevArena.dedupKey, prevArena.id)) {
              for (const existingId in arenas) {
                const candidate = arenas[existingId];
                if (
                  candidate &&
                  candidate.projectId === prevArena.projectId &&
                  candidate.dedupKey === prevArena.dedupKey
                ) {
                  idx.setArenaDedupKey(candidate.projectId, candidate.dedupKey, candidate.id);
                  break;
                }
              }
            }
          }
          if (nextArena.dedupKey) {
            idx.setArenaDedupKey(nextArena.projectId, nextArena.dedupKey, nextArena.id);
          }
        }
        break;
      }

      case "ReminderScheduled": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        mutThreads()[existing.id] = {
          ...existing,
          status: existing.role === "coordinator" ? existing.status : "reminded",
          remindAt: event.payload.remindAt,
          scheduledBy: event.payload.scheduledBy ?? "user",
          remindNote: event.payload.note,
          revision: existing.revision + 1,
          updatedAt: event.createdAt,
        };
        if (existing.role === "coordinator") break;
        syncBtwStatus(existing.id, "reminded");
        updateWorkerRunningIndex(existing, existing.status, "reminded");
        break;
      }

      case "ReminderCancelled": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        const nextStatus: ThreadStatus = existing.status === "reminded" ? "idle" : existing.status;
        mutThreads()[existing.id] = {
          ...existing,
          status: nextStatus,
          remindAt: null,
          scheduledBy: "user",
          remindNote: null,
          revision: existing.revision + 1,
          updatedAt: event.createdAt,
        };
        syncBtwStatus(existing.id, nextStatus);
        updateWorkerRunningIndex(existing, existing.status, nextStatus);
        break;
      }

      case "ReminderTriggered": {
        const existing = threads[event.payload.threadId];
        if (!existing) {
          break;
        }
        const nextStatus: ThreadStatus = existing.status === "reminded" ? "idle" : existing.status;
        mutThreads()[existing.id] = {
          ...existing,
          status: nextStatus,
          remindAt: null,
          scheduledBy: "user",
          remindNote: null,
          revision: existing.revision + 1,
          updatedAt: event.createdAt,
        };
        syncBtwStatus(existing.id, nextStatus);
        updateWorkerRunningIndex(existing, existing.status, nextStatus);
        break;
      }

      case "EngineCircuitUpdated": {
        const { circuit } = event.payload;
        mutEngineCircuits()[circuit.engine] = circuit;
        break;
      }

      case "FailoverSuggested":
      case "FailoverResolved": {
        const { suggestion } = event.payload;
        if (suggestion.status === "accepted" && suggestion.suggestedEngine !== null) {
          const activeIds = idx?.getActiveTurnsForThread(suggestion.threadId);
          mutPendingHandover()[suggestion.threadId] = {
            suggestionId: suggestion.id,
            failedEngine: suggestion.failedEngine,
            targetEngine: suggestion.suggestedEngine,
            reason: suggestion.reason,
            isAuto: event.eventType === "FailoverSuggested",
            trustLevel:
              suggestion.trustLevel ??
              resolveFailoverTrustLevelFromTurns(turns, suggestion.threadId, activeIds),
          };
        } else if (
          suggestion.status === "dismissed" &&
          pendingHandoverByThread[suggestion.threadId]?.suggestionId === suggestion.id
        ) {
          delete mutPendingHandover()[suggestion.threadId];
        }
        mutFailoverSuggestions()[suggestion.id] = suggestion;
        if (idx) {
          if (suggestion.status === "pending") {
            idx.pendingFailoversByThread.add(suggestion.threadId, suggestion.id);
          } else {
            idx.pendingFailoversByThread.delete(suggestion.threadId, suggestion.id);
          }
        }
        break;
      }

      case "RepositoryVerificationSpecUpdated": {
        const { spec } = event.payload;
        mutVerificationSpecs()[spec.repoId] = spec;
        break;
      }

      case "RepositoryBaseAdvanced": {
        mutRepoBaseShaByRepoId()[event.payload.repoId] = event.payload.currentBaseSha;
        break;
      }

      case "ManualCheckpointCaptured": {
        const existing = threads[event.payload.threadId];
        if (existing) {
          mutThreads()[existing.id] = {
            ...existing,
            latestCheckpointRef: event.payload.checkpointRef,
            updatedAt: event.payload.capturedAt,
          };
        }
        break;
      }

      case "VerificationQueued":
      case "VerificationRecorded": {
        const { run } = event.payload;
        mutVerificationRuns()[run.id] = run;
        break;
      }

      case "VerificationStarted": {
        const existing = verificationRuns[event.payload.runId];
        if (existing) {
          mutVerificationRuns()[existing.id] = {
            ...existing,
            status: "running",
            baseRef: event.payload.baseRef,
            baseSha: event.payload.baseSha,
            headTreeHash: event.payload.headTreeHash,
            ...(event.payload.checkpointRef ? { checkpointRef: event.payload.checkpointRef } : {}),
            startedAt: event.payload.startedAt,
          };
        }
        break;
      }

      case "VerificationApprovalRequested": {
        const existing = verificationRuns[event.payload.runId];
        if (existing) {
          mutVerificationRuns()[existing.id] = {
            ...existing,
            status: "awaiting_approval",
            mergedTreeHash: event.payload.mergedTreeHash,
            verifiedCommitSha: event.payload.verifiedCommitSha,
            testDelta: event.payload.testDelta,
            sandboxMode: event.payload.sandboxMode,
          };
        }
        break;
      }

      case "VerificationInterrupted": {
        const existing = verificationRuns[event.payload.runId];
        if (existing) {
          mutVerificationRuns()[existing.id] = {
            ...existing,
            status: "interrupted",
            errorKind: event.payload.reason,
            endedAt: event.payload.endedAt,
          };
        }
        break;
      }

      case "ReviewVerdictRecorded": {
        const { verdict } = event.payload;
        mutReviewVerdicts()[verdict.id] = verdict;
        break;
      }

      case "RepairTurnScheduled": {
        const existing = threads[event.payload.threadId];
        if (existing) {
          mutThreads()[existing.id] = {
            ...existing,
            repairAttemptsSinceUser: event.payload.attempt,
            updatedAt: event.createdAt,
          };
        }
        break;
      }

      case "RepairLoopHalted": {
        break;
      }

      case "DecisionUpserted": {
        const { decision } = event.payload;
        mutDecisions()[decision.id] = decision;
        break;
      }

      case "DecisionResolved": {
        const { decision } = event.payload;
        mutDecisions()[decision.id] = decision;
        if (
          decision.kind === "repair_exhausted" &&
          decision.threadId &&
          event.payload.optionId !== "dismiss"
        ) {
          const existing = threads[decision.threadId];
          if (existing && (existing.repairAttemptsSinceUser ?? 0) !== 0) {
            mutThreads()[existing.id] = {
              ...existing,
              repairAttemptsSinceUser: 0,
              updatedAt: event.payload.resolvedAt,
            };
          }
        }
        break;
      }

      case "DecisionInvalidated": {
        const existing = decisions[event.payload.decisionId];
        if (existing) {
          mutDecisions()[existing.id] = {
            ...existing,
            status: event.payload.status,
            reason: event.payload.reason,
            resolvedAt: event.payload.invalidatedAt,
          };
        }
        break;
      }

      case "ExecutionPlanSubmitted":
      case "ExecutionPlanPatched": {
        const { plan, nodes } = event.payload;
        mutExecutionPlans()[plan.id] = plan;
        mutExecutionPlanNodes()[plan.id] = [...nodes];
        for (const node of nodes) {
          if (node.assignedThreadId) {
            const existing = threads[node.assignedThreadId];
            if (existing && (existing.planId !== plan.id || existing.planNodeId !== node.nodeId)) {
              mutThreads()[existing.id] = {
                ...existing,
                planId: plan.id,
                planNodeId: node.nodeId,
                updatedAt: event.createdAt,
              };
            }
          }
        }
        break;
      }

      case "ExecutionPlanApproved": {
        const existing = executionPlans[event.payload.planId];
        if (existing) {
          mutExecutionPlans()[existing.id] = {
            ...existing,
            status: "running",
            revision: event.payload.revision,
            permissionEnvelope: event.payload.permissionEnvelope,
            updatedAt: event.payload.approvedAt,
          };
        }
        break;
      }

      case "ExecutionPlanNodeUpdated": {
        const { planId, node, planStatus } = event.payload;
        const existingNodes = executionPlanNodes[planId] ?? [];
        const idxFound = existingNodes.findIndex((n) => n.nodeId === node.nodeId);
        mutExecutionPlanNodes()[planId] =
          idxFound >= 0
            ? existingNodes.map((n, i) => (i === idxFound ? node : n))
            : [...existingNodes, node];
        if (planStatus !== undefined) {
          const existingPlan = executionPlans[planId];
          if (existingPlan) {
            mutExecutionPlans()[planId] = {
              ...existingPlan,
              status: planStatus,
              updatedAt: event.createdAt,
            };
          }
        }
        if (node.assignedThreadId) {
          const existing = threads[node.assignedThreadId];
          if (existing && (existing.planId !== planId || existing.planNodeId !== node.nodeId)) {
            mutThreads()[existing.id] = {
              ...existing,
              planId,
              planNodeId: node.nodeId,
              updatedAt: event.createdAt,
            };
          }
        }
        break;
      }

      case "RoutingOutcomeRecorded": {
        const { outcome } = event.payload;
        mutRoutingOutcomes()[outcome.id] = outcome;
        break;
      }

      case "IntegrationTrainUpdated": {
        const { train } = event.payload;
        mutIntegrationTrains()[train.id] = train;
        break;
      }

      case "WorkspaceVerificationRecorded": {
        const { run } = event.payload;
        mutWorkspaceVerificationRuns()[run.id] = run;
        break;
      }

      case "MediaArtifactsRecorded": {
        for (const artifact of event.payload.artifacts) {
          mutMediaArtifacts()[artifact.id] = artifact;
        }
        break;
      }

      case "MediaArtifactsEvicted": {
        for (const artifactId of event.payload.artifactIds) {
          const existing = mediaArtifacts[artifactId];
          if (existing && existing.availability !== "evicted") {
            mutMediaArtifacts()[artifactId] = { ...existing, availability: "evicted" };
          }
        }
        break;
      }

      default: {
        const exhaustive: never = event;
        throw new Error(`Unhandled domain event in applyEventsToState: ${String(exhaustive)}`);
      }
    }
  }

  if (!changed) {
    return state;
  }

  const nextState: OrchestratorState = {
    projects,
    repositories,
    detachedRepositories,
    threads,
    turns,
    messages,
    toolCalls,
    privilegedCommands,
    permissions,
    elicitations,
    worktrees,
    conflicts,
    prs,
    nextOrdinalByThread,
    tasks,
    workRequests,
    promptIntakes,
    sharedContextByProject,
    inboxItems,
    autonomousTurnsSinceUserByProject,
    autonomousPausedByProject,
    spawnDedupKeys,
    violations,
    btwChips,
    arenas,
    engineCircuits,
    failoverSuggestions,
    pendingHandoverByThread,
    subscriptions,
    subscriptionDedupeKeys,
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
  if (idx) {
    stateIndexCache.set(nextState, idx.finish());
  }
  return nextState;
}

/**
 * Pure state reducer applying a single DomainEvent to an immutable OrchestratorState.
 */
export function applyEventToState(state: OrchestratorState, event: DomainEvent): OrchestratorState {
  return applyEventsToState(state, [event]);
}

function resolveFailoverTrustLevelFromTurns(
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

function resolveFailoverTrustLevel(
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
function executionRouteOf(
  thread: Pick<Thread, "preferredEngine" | "preferredModel" | "preferredEffort">,
): TurnExecutionRoute {
  return {
    executionEngine: thread.preferredEngine,
    executionModel: thread.preferredModel,
    executionEffort: thread.preferredEffort,
  };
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
  const thread = state.threads[options.threadId];
  // 同じ決定の中で切り替える場合、モデルと effort は切り替え先の既定に戻る。
  const handoverRoute =
    thread?.preferredEngine === options.targetEngine
      ? executionRouteOf(thread)
      : { executionEngine: options.targetEngine, executionModel: null, executionEffort: null };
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
    ...handoverRoute,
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
  if (hasOtherActiveTurnForThread(state, threadId, endingTurnId)) {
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

function hasNewerVerificationRunForThread(
  state: OrchestratorState,
  target: VerificationRun,
): boolean {
  const runIds = Object.keys(state.verificationRuns);
  const targetOrder = runIds.indexOf(target.id);
  return runIds.some((id, idx) => {
    const other = state.verificationRuns[id];
    if (!other || other.threadId !== target.threadId || other.id === target.id) {
      return false;
    }
    if (other.startedAt !== target.startedAt) {
      return other.startedAt > target.startedAt;
    }
    return targetOrder >= 0 && idx > targetOrder;
  });
}

function requeueOrSettleSpecChangedVerification(
  workingState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  thread: Thread,
  run: VerificationRun,
  currentRepoSpec: RepositoryVerificationSpec | undefined,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  blockedPlans: Set<string>,
  excludeRunId?: string,
): "requeued" | "settled" {
  const planNode = findPlanNode(workingState, thread.planId, thread.planNodeId);
  const alreadyAdopted = isThreadAdopted(workingState, projectId, thread, run);
  const effectiveSpec =
    currentRepoSpec && currentRepoSpec.commands.length > 0 ? currentRepoSpec : undefined;
  if (
    effectiveSpec &&
    thread.status !== "archived" &&
    thread.latestCheckpointRef &&
    !alreadyAdopted &&
    !hasInflightVerificationForThread(workingState, thread.id)
  ) {
    const requeueRunId = ctx.nextId();
    const requestedScope: VerificationRequestedScope =
      planNode?.stage === "contract" ? "contract_partial" : run.requestedScope;
    const planVerificationExtras = resolvePlanVerificationPayloadExtras(
      workingState,
      thread,
      planNode,
    );
    const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, run);
    const requeuedRun = buildQueuedVerificationRun({
      id: requeueRunId,
      projectId,
      repoId: effectiveSpec.repoId,
      threadId: thread.id,
      turnId: run.turnId,
      checkpointRef: thread.latestCheckpointRef,
      specHash: effectiveSpec.specHash,
      requestedScope,
      baseRef: run.baseRef,
      baseTarget: run.baseTarget ?? "local",
      ...(inheritedProof.proofMode !== undefined ? { proofMode: inheritedProof.proofMode } : {}),
      ...(inheritedProof.reproCommandIds !== undefined
        ? { reproCommandIds: inheritedProof.reproCommandIds }
        : {}),
      startedAt: ctx.now,
    });
    events.push({
      eventId: ctx.nextId(),
      projectId,
      repoId: effectiveSpec.repoId,
      aggregateKind: "verification",
      aggregateId: requeueRunId,
      eventType: "VerificationQueued",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { run: requeuedRun },
    });
    outboxEffects.push({
      id: ctx.nextId(),
      projectId,
      effectType: "RUN_VERIFICATION",
      idempotencyClass: "at-most-once",
      payload: {
        runId: requeueRunId,
        repoId: effectiveSpec.repoId,
        threadId: thread.id,
        turnId: run.turnId,
        checkpointRef: thread.latestCheckpointRef,
        specHash: effectiveSpec.specHash,
        requestedScope,
        baseTarget: run.baseTarget ?? "local",
        ...(run.baseRef ? { baseRef: run.baseRef } : {}),
        captureManualCheckpoint: false,
        ...planVerificationExtras,
        ...inheritedProof,
      },
    });
    return "requeued";
  }

  if (!effectiveSpec || (run.status === "interrupted" && !alreadyAdopted)) {
    const reason = effectiveSpec ? "verification_spec_changed" : "verification_spec_removed";
    if (
      thread.planId &&
      planNode &&
      (planNode.status === "running" || planNode.status === "verifying")
    ) {
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: planNode.repoId,
        aggregateKind: "plan",
        aggregateId: thread.planId,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          planId: thread.planId,
          node: { ...planNode, status: "blocked" },
          ...(blockedPlans.has(thread.planId) ? {} : { planStatus: "blocked" as const }),
        },
      });
      blockedPlans.add(thread.planId);
    }
    if (
      thread.status !== "archived" &&
      !alreadyAdopted &&
      findPendingDecisionsByThreadAndKind(workingState, thread.id, "repair_exhausted").length === 0
    ) {
      emitUpsertDecisionEvent(
        ctx,
        buildRepairExhaustedDecision(
          workingState,
          ctx,
          thread,
          run,
          reason,
          resolveThreadTrustLevel(workingState, thread.id, run.turnId),
        ),
        events,
      );
    }
    maybeEnqueueDeferredWorkerFinished(workingState, ctx, projectId, thread, run, events);
  }
  maybeEmitArenaReadyEvent(
    workingState,
    ctx,
    projectId,
    thread.id,
    thread.status,
    events,
    undefined,
    excludeRunId,
  );
  return "settled";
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
  const existingAdopt = findPendingDecisionBySourceRef(state, "adopt", arena.id);
  if (existingAdopt) {
    emitInvalidateDecision(ctx, existingAdopt, "superseded", "arena_reopened", events);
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
  excludeVerificationRunId?: string,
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

  const allSettled = arena.workerThreadIds.every((tid) => {
    const t = state.threads[tid];
    const st = tid === updatedThreadId ? updatedStatus : t?.status;
    return (
      st !== undefined &&
      isSettled(st) &&
      !hasOtherActiveTurnForThread(state, tid, endingTurnId) &&
      (t?.pendingVerificationTurnId ?? null) === null &&
      !hasInflightVerificationForThread(state, tid, excludeVerificationRunId)
    );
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
    if (!findPendingDecisionBySourceRef(state, "adopt", arena.id)) {
      emitUpsertDecisionEvent(
        ctx,
        {
          id: ctx.nextId(),
          projectId,
          threadId: null,
          kind: "adopt",
          status: "pending",
          trustLevel: "trusted",
          sourceRefId: arena.id,
          riskLevel: "low",
          reason: "arena_ready",
          question: `Arena "${arena.title}" is ready. Select winner to adopt?`,
          options: [
            ...arena.workerThreadIds.map((wid) => ({
              id: `adopt:${wid}`,
              label: `Adopt ${state.threads[wid]?.title ?? wid}`,
              riskLevel: "low" as const,
              action: "adopt",
            })),
            {
              id: "discard",
              label: "Discard arena",
              riskLevel: "medium",
              action: "discard",
            },
          ],
          recommendedOptionId: null,
          evidence: { summary: `${arena.workerThreadIds.length} arena candidates ready` },
          blockingScope: buildBlockingScope(state, projectId, [...arena.workerThreadIds]),
          defaultOnIdle: "hold_blocked_continue_others",
          chosenOptionId: null,
          responseNote: null,
          createdAt: ctx.now,
          resolvedAt: null,
        },
        events,
      );
    }
  }
}

function isUnsettledArenaParticipant(state: OrchestratorState, thread: Thread): boolean {
  if (!thread.arenaGroupId) {
    return false;
  }
  const arena = state.arenas[thread.arenaGroupId];
  return arena !== undefined && arena.status !== "adopted" && arena.status !== "discarded";
}

export function isWorkerThreadAdopted(
  state: OrchestratorState,
  projectId: string,
  thread: Thread,
): boolean {
  const latestTurn = findLatestTurnForThread(state, thread.id);
  const lastWorkAt = latestTurn ? Math.max(latestTurn.startedAt, latestTurn.endedAt ?? 0) : 0;
  const currentCheckpointRef = thread.latestCheckpointRef ?? latestTurn?.endCheckpointRef ?? null;
  const task = findAssignedTask(state, projectId, thread.id);
  if (task?.status === "merged" && task.updatedAt >= lastWorkAt) {
    return true;
  }
  if (thread.arenaGroupId) {
    const arena = state.arenas[thread.arenaGroupId];
    if (
      arena?.status === "adopted" &&
      arena.winnerThreadId === thread.id &&
      (!task || task.status === "merged") &&
      (state.prs[thread.id]?.length ?? 0) === 0 &&
      arena.updatedAt >= lastWorkAt
    ) {
      return true;
    }
  }
  for (const decId in state.decisions) {
    const dec = state.decisions[decId];
    if (
      dec &&
      dec.kind === "adopt" &&
      dec.status === "resolved" &&
      dec.threadId === thread.id &&
      (dec.chosenOptionId === "merge" || dec.chosenOptionId === "merge_local") &&
      (dec.resolvedAt ?? dec.createdAt) >= lastWorkAt
    ) {
      const runId = dec.evidence?.verificationRunId ?? dec.sourceRefId;
      const run = runId ? state.verificationRuns[runId] : undefined;
      if (run && currentCheckpointRef !== null && run.checkpointRef !== currentCheckpointRef) {
        continue;
      }
      return true;
    }
  }
  for (const trainId in state.integrationTrains) {
    const train = state.integrationTrains[trainId];
    if (
      train &&
      train.projectId === projectId &&
      train.status === "adopted" &&
      train.adoptedCommit !== null &&
      train.prUrl === null &&
      train.updatedAt >= lastWorkAt
    ) {
      const member = train.members.find((m) => m.threadId === thread.id);
      if (
        member &&
        (currentCheckpointRef === null || member.checkpointRef === currentCheckpointRef)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isThreadAdopted(
  state: OrchestratorState,
  projectId: string,
  thread: Thread,
  run: VerificationRun,
): boolean {
  const task = findAssignedTask(state, projectId, thread.id);
  if (task?.status === "merged") {
    return true;
  }
  if (thread.arenaGroupId) {
    const arena = state.arenas[thread.arenaGroupId];
    if (arena?.status === "adopted" && arena.winnerThreadId === thread.id) {
      return true;
    }
  }
  for (const decId in state.decisions) {
    const dec = state.decisions[decId];
    if (
      dec &&
      dec.kind === "adopt" &&
      dec.status === "resolved" &&
      dec.threadId === thread.id &&
      (dec.chosenOptionId === "merge" || dec.chosenOptionId === "merge_local") &&
      (dec.sourceRefId === run.id || dec.evidence?.verificationRunId === run.id)
    ) {
      return true;
    }
  }
  for (const trainId in state.integrationTrains) {
    const train = state.integrationTrains[trainId];
    if (
      train &&
      train.projectId === projectId &&
      train.status === "adopted" &&
      train.adoptedCommit !== null &&
      train.members.some((m) => m.threadId === thread.id)
    ) {
      return true;
    }
  }
  return false;
}

function emitThreadsAndTasksMerged(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadIds: readonly string[],
  events: DomainEvent[],
): void {
  const seenThreads = new Set<string>();
  const seenTasks = new Set<string>();
  for (const threadId of threadIds) {
    if (seenThreads.has(threadId)) {
      continue;
    }
    seenThreads.add(threadId);
    const thread = state.threads[threadId];
    if (thread && thread.status !== "archived" && thread.status !== "completed") {
      events.push(makeThreadStatusEvent(ctx, projectId, thread.id, "completed"));
    }
    const assignedTaskIds = getStateIndex(state).taskIdsByAssignedThread.get(threadId);
    if (assignedTaskIds) {
      for (const taskId of assignedTaskIds) {
        const task = state.tasks[taskId];
        if (
          task &&
          task.projectId === projectId &&
          task.assignedThreadId === threadId &&
          !seenTasks.has(task.id) &&
          task.status !== "merged" &&
          task.status !== "cancelled"
        ) {
          seenTasks.add(task.id);
          events.push({
            eventId: ctx.nextId(),
            projectId,
            repoId: null,
            aggregateKind: "task",
            aggregateId: task.id,
            eventType: "TaskUpserted",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              task: { ...task, status: "merged", updatedAt: ctx.now },
            },
          });
        }
      }
    }
  }
}

function buildValidatedPlanPatchResult(params: {
  readonly state: OrchestratorState;
  readonly projectId: string;
  readonly plan: ExecutionPlan;
  readonly existingNodes: readonly ExecutionPlanNode[];
  readonly addNodes: readonly ExecutionPlanNodeInput[];
  readonly cancelNodeIds: readonly string[];
}): {
  readonly mergedNodes: readonly ExecutionPlanNode[];
  readonly updatedAllowedRepoIds: readonly string[];
  readonly updatedSpecHashes: Readonly<Record<string, string>>;
} {
  const cancelIds = new Set(
    params.cancelNodeIds.map((id) => id.trim()).filter((id) => id.length > 0),
  );
  const existingById = new Map(params.existingNodes.map((n) => [n.nodeId, n]));
  for (const cancelId of cancelIds) {
    const target = existingById.get(cancelId);
    if (!target) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Node "${cancelId}" not found in plan ${params.plan.id}`,
      );
    }
    if (target.status !== "pending" && target.status !== "ready" && target.status !== "blocked") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot cancel node "${cancelId}" in status "${target.status}"`,
      );
    }
  }

  const survivingExisting = params.existingNodes.filter(
    (n) => !cancelIds.has(n.nodeId) && n.status !== "cancelled",
  );
  const cancelledExisting = params.existingNodes
    .filter((n) => cancelIds.has(n.nodeId) || n.status === "cancelled")
    .map((n) => (cancelIds.has(n.nodeId) ? { ...n, status: "cancelled" as const } : n));

  const collidingAdd = params.addNodes.find((n) => existingById.has(n.nodeId.trim()));
  if (collidingAdd) {
    throw new OrchestratorError(
      "ALREADY_EXISTS",
      `Node "${collidingAdd.nodeId}" already exists in plan ${params.plan.id}`,
    );
  }

  const combinedInputs: ExecutionPlanNodeInput[] = [
    ...survivingExisting.map((n) => ({
      nodeId: n.nodeId,
      stage: n.stage,
      title: n.title,
      prompt: n.prompt,
      repoId: n.repoId,
      dependsOn: n.dependsOn,
      scopeHints: n.scopeHints,
      lockUpstreamTests: n.lockUpstreamTests,
      requestedSlot: n.requestedSlot,
      ...(n.proofMode !== undefined ? { proofMode: n.proofMode } : {}),
      ...(n.reproCommandIds !== undefined ? { reproCommandIds: n.reproCommandIds } : {}),
    })),
    ...params.addNodes,
  ];

  const primaryRepo = findPrimaryRepo(params.state, params.projectId);
  const validation = validateExecutionPlanSpec({
    projectId: params.projectId,
    planId: params.plan.id,
    template: params.plan.template,
    planVersion: params.plan.planVersion ?? 1,
    nodes: combinedInputs,
    repositories: params.state.repositories,
    verificationSpecs: params.state.verificationSpecs,
    primaryRepoId: primaryRepo?.id ?? null,
  });
  if (!validation.ok) {
    throw new OrchestratorError("INVALID_STATE", `${validation.code}: ${validation.message}`, {
      reason: validation.code,
    });
  }

  const mergedNodes: ExecutionPlanNode[] = [
    ...validation.nodes.map((validated) => {
      const prev = existingById.get(validated.nodeId);
      return prev ? { ...prev } : validated;
    }),
    ...cancelledExisting,
  ];

  const updatedAllowedRepoIds = Array.from(
    new Set([...params.plan.permissionEnvelope.allowedRepoIds, ...validation.allowedRepoIds]),
  );
  const updatedSpecHashes: Record<string, string> = {
    ...params.plan.permissionEnvelope.allowedVerificationSpecHashes,
    ...validation.allowedVerificationSpecHashes,
  };
  return { mergedNodes, updatedAllowedRepoIds, updatedSpecHashes };
}

function emitVerificationInterrupted(
  ctx: DecisionContext,
  run: VerificationRun,
  reason: string,
  events: DomainEvent[],
  endedAt = ctx.now,
): void {
  events.push({
    eventId: ctx.nextId(),
    projectId: run.projectId,
    repoId: run.repoId,
    aggregateKind: "verification",
    aggregateId: run.id,
    eventType: "VerificationInterrupted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: endedAt,
    payload: {
      runId: run.id,
      threadId: run.threadId,
      repoId: run.repoId,
      reason,
      endedAt,
    },
  });
}

function invalidatePendingVerificationApprovals(
  state: OrchestratorState,
  ctx: DecisionContext,
  threadId: string,
  reason: string,
  events: DomainEvent[],
): void {
  const interruptedRunIds = new Set<string>();
  for (const dec of findPendingDecisionsByThreadAndKind(state, threadId, "permission")) {
    const linkedRun = state.verificationRuns[dec.sourceRefId];
    if (
      linkedRun &&
      !isIntegrationTrainRun(linkedRun) &&
      linkedRun.status === "awaiting_approval"
    ) {
      emitInvalidateDecision(ctx, dec, "superseded", reason, events);
      if (!interruptedRunIds.has(linkedRun.id)) {
        interruptedRunIds.add(linkedRun.id);
        emitVerificationInterrupted(ctx, linkedRun, reason, events);
      }
    }
  }
  for (const runId in state.verificationRuns) {
    const run = state.verificationRuns[runId];
    if (
      run &&
      run.threadId === threadId &&
      !isIntegrationTrainRun(run) &&
      run.status === "awaiting_approval"
    ) {
      if (!interruptedRunIds.has(run.id)) {
        interruptedRunIds.add(run.id);
        emitVerificationInterrupted(ctx, run, reason, events);
      }
    }
  }
}

function invalidateAffectedIntegrationTrainsForThread(
  state: OrchestratorState,
  ctx: DecisionContext,
  threadId: string,
  reason: string,
  events: DomainEvent[],
): void {
  for (const train of Object.values(state.integrationTrains)) {
    if (train.status !== "queued" && train.status !== "running") {
      continue;
    }
    if (!train.members.some((m) => m.threadId === threadId)) {
      continue;
    }
    const permDec = findPendingDecisionBySourceRef(state, "permission", train.id);
    if (permDec) {
      emitInvalidateDecision(ctx, permDec, "superseded", reason, events);
    }
    if (train.verificationRunId) {
      const linkedRun = state.verificationRuns[train.verificationRunId];
      if (linkedRun && isVerificationRunInflight(linkedRun.status)) {
        emitVerificationInterrupted(ctx, linkedRun, reason, events);
      }
    }
    events.push({
      eventId: ctx.nextId(),
      projectId: train.projectId,
      repoId: train.repoId,
      aggregateKind: "verification",
      aggregateId: train.id,
      eventType: "IntegrationTrainUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        train: {
          ...train,
          status: "cancelled",
          adoptable: false,
          updatedAt: ctx.now,
        },
      },
    });
    if (train.planId && train.targetNodeId) {
      const targetNode = findPlanNode(state, train.planId, train.targetNodeId);
      if (targetNode && targetNode.status === "verifying" && targetNode.assignedThreadId === null) {
        events.push({
          eventId: ctx.nextId(),
          projectId: train.projectId,
          repoId: targetNode.repoId,
          aggregateKind: "plan",
          aggregateId: train.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: train.planId,
            node: { ...targetNode, status: "pending" },
          },
        });
      }
    }
  }
}

function maybeEnqueueDeferredWorkerFinished(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  thread: Thread,
  run: VerificationRun,
  events: DomainEvent[],
): void {
  if (thread.role !== "worker" || thread.readOnly) {
    return;
  }
  const coord = findPrimaryCoordinatorThread(state, projectId);
  if (!coord) {
    return;
  }
  const isBtw = thread.origin === "btw";
  const inboxKind: InboxItemKind =
    run.status === "passed" ? (isBtw ? "btw_finished" : "worker_finished") : "worker_failed";
  // Avoid duplicating an already-delivered/pending verification inbox item for this run,
  // and avoid re-waking the Coordinator when auto-reverification passes again on the same
  // (checkpointRef, specHash) with no intervening failure notification.
  const refRev = thread.revision;
  const runTag = `[run:${run.id}]`;
  const cpTag = `[cp:${run.checkpointRef}]`;
  const specTag = `[spec:${run.specHash}]`;
  let latestVerificationItem: CoordinatorInboxItem | null = null;
  for (const id in state.inboxItems) {
    const item = state.inboxItems[id];
    if (!item || item.threadId !== coord.id || item.refId !== thread.id) {
      continue;
    }
    if (item.kind === inboxKind && item.summary?.includes(runTag)) {
      return;
    }
    if (
      item.kind === "worker_finished" ||
      item.kind === "btw_finished" ||
      item.kind === "worker_failed"
    ) {
      if (!latestVerificationItem || item.createdSeq >= latestVerificationItem.createdSeq) {
        latestVerificationItem = item;
      }
    }
  }
  for (const ev of events) {
    if (ev.eventType !== "InboxItemEnqueued") {
      continue;
    }
    const item = ev.payload.item;
    if (item.threadId !== coord.id || item.refId !== thread.id) {
      continue;
    }
    if (item.kind === inboxKind && item.summary?.includes(runTag)) {
      return;
    }
    if (
      item.kind === "worker_finished" ||
      item.kind === "btw_finished" ||
      item.kind === "worker_failed"
    ) {
      latestVerificationItem = item;
    }
  }
  if (
    run.status === "passed" &&
    latestVerificationItem &&
    latestVerificationItem.kind === inboxKind &&
    latestVerificationItem.summary?.includes(cpTag) &&
    latestVerificationItem.summary?.includes(specTag)
  ) {
    return;
  }
  const supersededItemIds = findCoalescableInboxIds(state, coord.id, inboxKind, thread.id);
  const supersededSet = new Set(supersededItemIds);
  const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
  const scopeLabel = thread.repoId ?? "unverifiable: non-git workspace";
  const summaryDetail =
    run.status === "passed"
      ? `verification passed (adoptable=${run.adoptable})`
      : `verification ${run.status}${run.errorKind ? `: ${run.errorKind}` : run.failedCommandId ? `: ${run.failedCommandId}` : ""}`;
  const inboxItem: CoordinatorInboxItem = {
    id: ctx.nextId(),
    projectId,
    threadId: coord.id,
    kind: inboxKind,
    refId: thread.id,
    refRev,
    wakes: !isBtw,
    trustLevel: resolveThreadTrustLevel(state, thread.id, run.turnId),
    status: "pending",
    deliveredTurnId: null,
    createdSeq: 0,
    summary: `[${run.status}] ${thread.title} (${scopeLabel}) ${runTag} ${cpTag} ${specTag}: ${summaryDetail}`,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId,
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

  const reviewerIds = getStateIndex(state).reviewThreadsByTarget.get(thread.id);
  if (reviewerIds) {
    for (const candidateId of orderedCandidateIds(state.threads, reviewerIds)) {
      const candidate = state.threads[candidateId];
      if (
        !candidate ||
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
}

function findLatestRoutingOutcome(
  state: OrchestratorState,
  projectId: string,
  threadId: string,
  verificationOnly = false,
): RoutingOutcome | null {
  let latest: RoutingOutcome | null = null;
  for (const outcome of Object.values(state.routingOutcomes)) {
    if (
      (verificationOnly && outcome.source === "review") ||
      outcome.projectId !== projectId ||
      outcome.threadId !== threadId
    ) {
      continue;
    }
    if (!latest || outcome.recordedAt >= latest.recordedAt) {
      latest = outcome;
    }
  }
  return latest;
}

/** 記録済みの実績を同じ ID で上書きする。 */
function emitRoutingOutcomeUpdate(
  ctx: DecisionContext,
  outcome: RoutingOutcome,
  createdAt: number,
  events: DomainEvent[],
): void {
  events.push({
    eventId: ctx.nextId(),
    projectId: outcome.projectId,
    repoId: outcome.repoId,
    aggregateKind: "verification",
    aggregateId: outcome.id,
    eventType: "RoutingOutcomeRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt,
    payload: { outcome },
  });
}

function emitAdoptedRoutingOutcomes(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadIds: readonly string[],
  events: DomainEvent[],
): void {
  const seenThreadIds = new Set<string>();
  for (const threadId of threadIds) {
    if (!threadId || seenThreadIds.has(threadId)) {
      continue;
    }
    seenThreadIds.add(threadId);
    const latest =
      findLatestRoutingOutcome(state, projectId, threadId, true) ??
      findLatestRoutingOutcome(state, projectId, threadId);
    if (!latest || latest.adopted) {
      continue;
    }
    emitRoutingOutcomeUpdate(ctx, { ...latest, adopted: true }, ctx.now, events);
  }
}

function resolvePlanVerificationPayloadExtras(
  state: OrchestratorState,
  thread: Thread,
  planNode: ExecutionPlanNode | undefined,
): {
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
  readonly lockUpstreamTests?: boolean;
  readonly lockedTestPaths?: readonly string[];
  readonly contractCheckpointRef?: string | null;
} {
  if (!planNode || !thread.planId) {
    return {};
  }
  const nodes = state.executionPlanNodes[thread.planId] ?? [];
  const sameRepoContractParent = nodes.find(
    (n) =>
      planNode.dependsOn.includes(n.nodeId) &&
      n.stage === "contract" &&
      n.repoId === planNode.repoId,
  );
  const contractCheckpointRef = sameRepoContractParent
    ? ((sameRepoContractParent.verifiedRunId
        ? state.verificationRuns[sameRepoContractParent.verifiedRunId]?.checkpointRef
        : null) ??
      (sameRepoContractParent.assignedThreadId
        ? state.threads[sameRepoContractParent.assignedThreadId]?.latestCheckpointRef
        : null) ??
      null)
    : null;
  const effectiveLockedPaths =
    planNode.lockedTestPaths.length > 0
      ? planNode.lockedTestPaths
      : planNode.lockUpstreamTests && sameRepoContractParent
        ? sameRepoContractParent.lockedTestPaths
        : [];
  return {
    ...(planNode.proofMode !== undefined ? { proofMode: planNode.proofMode } : {}),
    ...(planNode.reproCommandIds !== undefined
      ? { reproCommandIds: planNode.reproCommandIds }
      : {}),
    ...(planNode.lockUpstreamTests ? { lockUpstreamTests: true } : {}),
    ...(effectiveLockedPaths.length > 0 ? { lockedTestPaths: effectiveLockedPaths } : {}),
    ...(contractCheckpointRef !== null ? { contractCheckpointRef } : {}),
  };
}

function resolveInheritedProofExtras(
  planVerificationExtras: ReturnType<typeof resolvePlanVerificationPayloadExtras>,
  sourceRun: VerificationRun | undefined,
): {
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
} {
  if (sourceRun?.redGreenProof?.required) {
    const sourceIds = sourceRun.redGreenProof.reproCommandIds;
    const planIds =
      planVerificationExtras.proofMode === "red_green"
        ? (planVerificationExtras.reproCommandIds ?? [])
        : [];
    let mergedReproIds: readonly string[] | undefined;
    if (sourceIds.length > 0 || planIds.length > 0) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const id of [...sourceIds, ...planIds]) {
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      mergedReproIds = out;
    }
    return {
      proofMode: "red_green",
      ...(mergedReproIds !== undefined ? { reproCommandIds: mergedReproIds } : {}),
    };
  }
  return {
    ...(planVerificationExtras.proofMode !== undefined
      ? { proofMode: planVerificationExtras.proofMode }
      : {}),
    ...(planVerificationExtras.reproCommandIds !== undefined
      ? { reproCommandIds: planVerificationExtras.reproCommandIds }
      : {}),
  };
}

function mergeExtraAllowedCommands(
  existing: readonly ExtraAllowedCommandRule[],
  extra: readonly ExtraAllowedCommandRule[] | undefined,
): readonly ExtraAllowedCommandRule[] {
  if (!extra || extra.length === 0) {
    return existing;
  }
  const seen = new Set<string>(existing.map((r) => JSON.stringify([r.executable, r.argsPrefix])));
  const merged = [...existing];
  for (const rule of extra) {
    const exe = rule.executable.trim();
    if (exe.length === 0) {
      continue;
    }
    const normalized: ExtraAllowedCommandRule = {
      executable: exe,
      argsPrefix: rule.argsPrefix.map((a) => String(a)),
    };
    const key = JSON.stringify([normalized.executable, normalized.argsPrefix]);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(normalized);
    }
  }
  return merged;
}

function buildCrossRepoBarrierPreambleText(
  state: OrchestratorState,
  parentNode: ExecutionPlanNode,
): string {
  const parentRun = parentNode.verifiedRunId
    ? state.verificationRuns[parentNode.verifiedRunId]
    : undefined;
  const parentThread = parentNode.assignedThreadId
    ? state.threads[parentNode.assignedThreadId]
    : undefined;
  const checkpointRef = parentRun?.checkpointRef ?? parentThread?.latestCheckpointRef ?? null;
  const summary =
    parentThread?.finishSummary?.trim() ?? parentThread?.latestCheckpointSummary?.trim() ?? null;
  const lines: string[] = [
    "[Cross-Repo Contract Barrier]",
    `- Upstream Contract Node: ${parentNode.nodeId} (${parentNode.title})`,
    `- Upstream Repository: ${parentNode.repoId}`,
  ];
  if (parentNode.verifiedRunId) {
    lines.push(`- Upstream Verified Run: ${parentNode.verifiedRunId}`);
  }
  if (checkpointRef) {
    lines.push(`- Upstream Contract Checkpoint: ${checkpointRef}`);
  }
  if (summary) {
    lines.push(`- Upstream Contract Summary: ${summary}`);
  }
  if (parentNode.lockedTestPaths.length > 0) {
    lines.push(`- Upstream Contract Test Paths: ${parentNode.lockedTestPaths.join(", ")}`);
  }
  return lines.join("\n");
}

function collectUpstreamAuthorFamiliesForNode(
  state: OrchestratorState,
  planId: string,
  node: ExecutionPlanNode,
  train?: IntegrationTrain,
): ModelFamily[] {
  const nodes = state.executionPlanNodes[planId] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  const families = new Set<ModelFamily>();
  const threadIds = new Set<string>();
  for (const depId of node.dependsOn) {
    const dep = nodeById.get(depId);
    if (dep?.assignedThreadId) {
      threadIds.add(dep.assignedThreadId);
    }
  }
  if (train) {
    for (const member of train.members) {
      threadIds.add(member.threadId);
    }
  }
  for (const tid of threadIds) {
    const t = state.threads[tid];
    if (t) {
      for (const f of collectThreadFamilyHistory(t)) {
        families.add(f);
      }
    }
  }
  return Array.from(families);
}

function interruptSupersededPlanAuditTurn(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  auditThreadId: string | null,
  events: DomainEvent[],
): void {
  if (!auditThreadId) {
    return;
  }
  const activeTurn = findActiveTurnForThread(state, auditThreadId);
  if (!activeTurn) {
    return;
  }
  closeRunningToolCallsForTurn(state, ctx, projectId, activeTurn.id, "cancelled", events);
  const pendingPermIds = getStateIndex(state).pendingPermissionsByTurn.get(activeTurn.id);
  if (pendingPermIds) {
    for (const permId of orderedCandidateIds(state.permissions, pendingPermIds)) {
      const perm = state.permissions[permId];
      if (perm && perm.turnId === activeTurn.id && perm.status === "pending") {
        events.push({
          eventId: ctx.nextId(),
          projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: activeTurn.id,
          eventType: "PermissionCancelled",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            permissionId: perm.id,
            threadId: perm.threadId,
            turnId: perm.turnId,
            resolvedAt: ctx.now,
          },
        });
        const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", perm.id);
        if (pendingPermDec) {
          emitInvalidateDecision(ctx, pendingPermDec, "expired", "permission_cancelled", events);
        }
      }
    }
  }
  events.push(
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: activeTurn.id,
      eventType: "TurnInterrupted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        turnId: activeTurn.id,
        threadId: auditThreadId,
        reason: "superseded_by_reverification",
        endedAt: ctx.now,
        clearPendingHandover: true,
      },
    },
    makeThreadStatusEvent(ctx, projectId, auditThreadId, "idle"),
  );
}

function spawnPlanNodeWorker(
  workingState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  plan: ExecutionPlan,
  node: ExecutionPlanNode,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
  options: {
    readonly fromCommitOverride?: string | null;
    readonly train?: IntegrationTrain;
  } = {},
): OrchestratorState {
  const project = workingState.projects[projectId];
  const repo = workingState.repositories[node.repoId];
  if (!project || !repo) {
    return workingState;
  }
  const nodes = workingState.executionPlanNodes[plan.id] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));

  let role: WorkerIntentRole;
  let workClass: WorkerWorkClass = "standard";
  let workClassReason: string | null = null;
  let reviewOfThreadId: string | null = null;
  let authorFamilies: ModelFamily[] = [];

  if (node.stage === "audit") {
    role = "review";
    authorFamilies = collectUpstreamAuthorFamiliesForNode(
      workingState,
      plan.id,
      node,
      options.train,
    );
    const firstParent =
      node.dependsOn.length > 0 ? nodeById.get(node.dependsOn[0] as string) : undefined;
    reviewOfThreadId = firstParent?.assignedThreadId ?? options.train?.members[0]?.threadId ?? null;
  } else if (node.requestedSlot === "explore" || node.requestedSlot === "chore") {
    role = node.requestedSlot;
  } else {
    role = "implement";
    if (node.requestedSlot === "visual" || node.requestedSlot === "perf") {
      workClass = node.requestedSlot;
      workClassReason = "plan_requested_slot";
    } else if (node.requestedSlot === "implement_hard") {
      workClass = "high_repair_cost";
      workClassReason = "plan_requested_slot";
    }
  }

  const routeResult = resolveWorkerRoute({
    role,
    workClass,
    workClassReason,
    ...(node.scopeHints.length > 0 ? { targetPaths: node.scopeHints } : {}),
    reviewOfThreadId,
    authorFamilies,
    preset: project.routingPreset ?? "balanced",
    defaultWorkerEngine: project.defaultWorkerEngine,
    requireIndependentReview: project.requireIndependentReview ?? true,
    ...(project.slotProfileOverrides ? { slotProfileOverrides: project.slotProfileOverrides } : {}),
    ...(project.slotRouteOverrides ? { slotRouteOverrides: project.slotRouteOverrides } : {}),
    ...ctx.routingAvailability,
    engineCircuits: workingState.engineCircuits,
    nowMs: ctx.now,
  });

  if (!routeResult.ok) {
    const blockedNode: ExecutionPlanNode = { ...node, status: "blocked" };
    const haltDecision: Decision = {
      id: ctx.nextId(),
      projectId,
      threadId: null,
      kind: "repair_exhausted",
      status: "pending",
      trustLevel: "trusted",
      sourceRefId: `${plan.id}:${node.nodeId}`,
      riskLevel: "high",
      reason: routeResult.code,
      question: `Unable to route plan node "${node.title}" (${routeResult.code}).`,
      options: [
        {
          id: "dismiss",
          label: "Dismiss",
          consequenceSummary: "Leave plan node blocked",
          riskLevel: "low",
          action: "dismiss",
        },
      ],
      recommendedOptionId: null,
      evidence: { summary: routeResult.message },
      blockingScope: buildBlockingScope(workingState, projectId, [], [node.nodeId]),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    };
    const nodeEvents: DomainEvent[] = [
      {
        eventId: ctx.nextId(),
        projectId,
        repoId: node.repoId,
        aggregateKind: "plan",
        aggregateId: plan.id,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { planId: plan.id, node: blockedNode, planStatus: "blocked" },
      },
    ];
    emitUpsertDecisionEvent(ctx, haltDecision, nodeEvents);
    events.push(...nodeEvents);
    return applyEventsToState(workingState, nodeEvents);
  }

  const { routing, readOnly } = routeResult;
  const detached = node.stage === "audit";

  let fromCommit: string | undefined;
  if (options.fromCommitOverride !== undefined && options.fromCommitOverride !== null) {
    fromCommit = options.fromCommitOverride;
  } else if (node.stage === "audit") {
    const parentNode =
      node.dependsOn.length > 0 ? nodeById.get(node.dependsOn[0] as string) : undefined;
    const parentRun = parentNode?.verifiedRunId
      ? workingState.verificationRuns[parentNode.verifiedRunId]
      : undefined;
    const parentThread = parentNode?.assignedThreadId
      ? workingState.threads[parentNode.assignedThreadId]
      : undefined;
    fromCommit =
      parentRun?.verifiedCommitSha ??
      parentRun?.checkpointRef ??
      parentThread?.latestCheckpointRef ??
      undefined;
  } else if (node.stage === "implement" && node.dependsOn.length > 0) {
    const parentNode = nodeById.get(node.dependsOn[0] as string);
    if (parentNode && parentNode.repoId === node.repoId) {
      const parentRun = parentNode.verifiedRunId
        ? workingState.verificationRuns[parentNode.verifiedRunId]
        : undefined;
      const parentThread = parentNode.assignedThreadId
        ? workingState.threads[parentNode.assignedThreadId]
        : undefined;
      if (parentNode.stage === "contract") {
        fromCommit = parentRun?.checkpointRef ?? parentThread?.latestCheckpointRef ?? undefined;
      } else {
        fromCommit =
          parentRun?.verifiedCommitSha ??
          parentRun?.checkpointRef ??
          parentThread?.latestCheckpointRef ??
          undefined;
      }
    }
  }

  let lockedTestPaths = [...node.lockedTestPaths];
  if (node.lockUpstreamTests && lockedTestPaths.length === 0) {
    const pathSet = new Set<string>();
    for (const depId of node.dependsOn) {
      const parentNode = nodeById.get(depId);
      if (
        parentNode &&
        parentNode.repoId === node.repoId &&
        parentNode.lockedTestPaths.length > 0
      ) {
        for (const p of parentNode.lockedTestPaths) {
          pathSet.add(p);
        }
      }
    }
    lockedTestPaths = Array.from(pathSet);
  }

  const promptParts: string[] = [];
  if (node.stage === "audit") {
    if (options.train) {
      promptParts.push(
        [
          "[Integration Train Audit]",
          `- Integration Train ID: ${options.train.id}`,
          `- Target Thread ID: ${options.train.members[0]?.threadId ?? ""}`,
          `- Target Tree Hash: ${options.train.combinedTreeHash ?? ""}`,
          `- Verified Commit SHA: ${options.train.verifiedCommitSha ?? ""}`,
          `- Member Threads: ${options.train.members.map((m) => m.threadId).join(", ")}`,
          "- Call submit_review({ targetThreadId, targetTreeHash, verdict, summary, findingsJson? }) before calling finish.",
        ].join("\n"),
      );
    } else {
      const parentNode =
        node.dependsOn.length > 0 ? nodeById.get(node.dependsOn[0] as string) : undefined;
      const parentRun = parentNode?.verifiedRunId
        ? workingState.verificationRuns[parentNode.verifiedRunId]
        : undefined;
      promptParts.push(
        [
          "[Audit Target]",
          `- Target Thread ID: ${parentNode?.assignedThreadId ?? ""}`,
          `- Target Tree Hash: ${parentRun?.mergedTreeHash ?? parentRun?.headTreeHash ?? ""}`,
          `- Verified Commit SHA: ${parentRun?.verifiedCommitSha ?? ""}`,
          `- Verification Run ID: ${parentRun?.id ?? ""}`,
          "- Call submit_review({ targetThreadId, targetTreeHash, verdict, summary, findingsJson? }) before calling finish.",
        ].join("\n"),
      );
    }
  } else if (node.stage === "implement") {
    for (const depId of node.dependsOn) {
      const parentNode = nodeById.get(depId);
      if (parentNode && parentNode.repoId !== node.repoId && parentNode.stage === "contract") {
        promptParts.push(buildCrossRepoBarrierPreambleText(workingState, parentNode));
      }
    }
    if (lockedTestPaths.length > 0) {
      promptParts.push(
        `[Locked Upstream Tests — DO NOT MODIFY OR DELETE]: ${lockedTestPaths.join(", ")}`,
      );
    }
  }
  promptParts.push(node.prompt);
  const promptText = promptParts.join("\n\n");

  const workerThreadId = ctx.nextId();
  const taskId = ctx.nextId();
  const turnId = ctx.nextId();
  const msgId = ctx.nextId();

  const workerThread: Thread = {
    id: workerThreadId,
    repoId: repo.id,
    projectId,
    role: "worker",
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: plan.coordinatorThreadId,
    forkFromSeq: null,
    title: node.title,
    preferredEngine: routing.engine,
    preferredModel: routing.model,
    preferredEffort: routing.effort,
    status: "running",
    requiresWorktree: true,
    ...(readOnly ? { readOnly: true } : {}),
    ...(detached ? { requiresDetachedWorktree: true } : {}),
    routing,
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    repairAttemptsSinceUser: 0,
    pendingVerificationTurnId: null,
    planId: plan.id,
    planNodeId: node.nodeId,
    revision: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  const task: TaskItem = {
    id: taskId,
    projectId,
    title: node.title,
    assignedThreadId: workerThreadId,
    arenaGroupId: null,
    status: "in_progress",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  const turn: Turn = {
    id: turnId,
    threadId: workerThreadId,
    engineSessionId: null,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "requested",
    ordinal: 0,
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    ...executionRouteOf(workerThread),
    startedAt: ctx.now,
    endedAt: null,
  };

  const userMessage: MessageItem = {
    kind: "message",
    id: msgId,
    threadId: workerThreadId,
    turnId,
    role: "user",
    status: "complete",
    text: promptText,
    ordinal: 0,
    createdAt: ctx.now,
  };

  const updatedNode: ExecutionPlanNode = {
    ...node,
    assignedThreadId: workerThreadId,
    lockedTestPaths,
    status: "running",
    ...(node.stage === "audit" ? { verifiedRunId: null } : {}),
  };

  const spawnedEvents: DomainEvent[] = [
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: repo.id,
      aggregateKind: "thread",
      aggregateId: workerThreadId,
      eventType: "ThreadCreated",
      eventVersion: 2,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { thread: workerThread },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "task",
      aggregateId: taskId,
      eventType: "TaskUpserted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { task },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: workerThreadId,
      eventType: "WorkerRouted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { threadId: workerThreadId, routing },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: repo.id,
      aggregateKind: "plan",
      aggregateId: plan.id,
      eventType: "ExecutionPlanNodeUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        planId: plan.id,
        node: updatedNode,
        ...(plan.status === "completed" ? { planStatus: "running" as const } : {}),
      },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turnId,
      eventType: "TurnRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turn, userMessage },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turnId,
      eventType: "MessageStarted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: userMessage, ordinal: 0 },
    },
  ];

  outboxEffects.push(
    {
      id: ctx.nextId(),
      projectId,
      effectType: "CREATE_WORKTREE",
      idempotencyClass: "idempotent",
      payload: {
        threadId: workerThreadId,
        repoId: repo.id,
        baseBranch: repo.defaultBaseBranch,
        ...(detached ? { detached: true } : {}),
        ...(fromCommit ? { fromCommit } : {}),
        ...(project.worktreeSetupScript !== null
          ? { setupScript: project.worktreeSetupScript }
          : {}),
      },
    },
    {
      id: ctx.nextId(),
      projectId,
      effectType: "START_TURN",
      idempotencyClass: "at-most-once",
      payload: {
        threadId: workerThreadId,
        turnId,
        userMessageId: msgId,
        text: promptText,
      },
    },
  );

  for (const request of Object.values(workingState.workRequests)) {
    if (
      request.projectId === projectId &&
      request.planIds.includes(plan.id) &&
      !request.threadIds.includes(workerThreadId)
    )
      spawnedEvents.push(
        upsertWorkRequest(ctx, { ...request, threadIds: [...request.threadIds, workerThreadId] }),
      );
  }
  events.push(...spawnedEvents);
  return applyEventsToState(workingState, spawnedEvents);
}

function queueIntegrationTrainForPlanAuditNode(
  workingState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  plan: ExecutionPlan,
  auditNode: ExecutionPlanNode,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  const nodes = workingState.executionPlanNodes[plan.id] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  const members: IntegrationTrainMember[] = [];
  for (const depId of auditNode.dependsOn) {
    const dep = nodeById.get(depId);
    if (dep?.status !== "verified" || !dep.assignedThreadId) {
      return workingState;
    }
    const depThread = workingState.threads[dep.assignedThreadId];
    const depRun = dep.verifiedRunId ? workingState.verificationRuns[dep.verifiedRunId] : undefined;
    const checkpointRef = depRun?.checkpointRef ?? depThread?.latestCheckpointRef ?? null;
    if (!checkpointRef) {
      return workingState;
    }
    members.push({
      threadId: dep.assignedThreadId,
      checkpointRef,
      headTreeHash: depRun?.headTreeHash ?? null,
      verificationRunId: dep.verifiedRunId,
      nodeId: dep.nodeId,
      baseSha: depRun?.baseSha ?? null,
    });
  }

  // Avoid duplicate in-flight or already-matching passed train for the same member runs
  const memberSignature = members
    .map((m) => `${m.threadId}:${m.verificationRunId ?? m.checkpointRef}`)
    .join("|");
  for (const train of Object.values(workingState.integrationTrains)) {
    if (
      train.projectId === projectId &&
      train.planId === plan.id &&
      train.targetNodeId === auditNode.nodeId &&
      (train.status === "queued" || train.status === "running" || train.status === "passed")
    ) {
      const sig = train.members
        .map((m) => `${m.threadId}:${m.verificationRunId ?? m.checkpointRef}`)
        .join("|");
      if (sig === memberSignature) {
        return workingState;
      }
    }
  }

  const repo = workingState.repositories[auditNode.repoId];
  const spec = getRepoVerificationSpec(workingState, auditNode.repoId);
  const trainId = ctx.nextId();
  const train: IntegrationTrain = {
    id: trainId,
    projectId,
    repoId: auditNode.repoId,
    planId: plan.id,
    targetNodeId: auditNode.nodeId,
    members,
    baseRef: repo ? `refs/heads/${repo.defaultBaseBranch}` : null,
    baseSha: members[0]?.baseSha ?? workingState.repoBaseShaByRepoId[auditNode.repoId] ?? null,
    combinedTreeHash: null,
    verifiedCommitSha: null,
    verificationRunId: null,
    specHash: spec?.specHash ?? "",
    adoptable: false,
    conflictingThreadId: null,
    conflictingFiles: [],
    prUrl: null,
    adoptedCommit: null,
    status: "queued",
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };

  const trainEvents: DomainEvent[] = [
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: auditNode.repoId,
      aggregateKind: "verification",
      aggregateId: trainId,
      eventType: "IntegrationTrainUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { train },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: auditNode.repoId,
      aggregateKind: "plan",
      aggregateId: plan.id,
      eventType: "ExecutionPlanNodeUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        planId: plan.id,
        node: {
          ...auditNode,
          status: "verifying",
          assignedThreadId: null,
          verifiedRunId: null,
        },
        ...(plan.status === "completed" ||
        (plan.status === "blocked" &&
          !(workingState.executionPlanNodes[plan.id] ?? []).some(
            (n) => n.nodeId !== auditNode.nodeId && n.status === "blocked",
          ))
          ? { planStatus: "running" as const }
          : {}),
      },
    },
  ];

  outboxEffects.push({
    id: ctx.nextId(),
    projectId,
    effectType: "RUN_INTEGRATION_TRAIN",
    idempotencyClass: "at-most-once",
    payload: {
      trainId,
      repoId: auditNode.repoId,
      threadIds: members.map((m) => m.threadId),
      planId: plan.id,
      targetNodeId: auditNode.nodeId,
    },
  });

  events.push(...trainEvents);
  return applyEventsToState(workingState, trainEvents);
}

function launchReadyPlanNodes(
  initialState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  planId: string,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  let workingState = initialState;
  const plan = workingState.executionPlans[planId];
  if (
    !plan ||
    plan.projectId !== projectId ||
    plan.status === "cancelled" ||
    plan.status === "completed" ||
    plan.status === "awaiting_approval" ||
    plan.status === "blocked"
  ) {
    return workingState;
  }

  const nodes = workingState.executionPlanNodes[planId] ?? [];
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  const project = workingState.projects[projectId];
  for (const node of nodes) {
    const isPendingFanInAuditCatchup =
      node.stage === "audit" &&
      node.dependsOn.length > 1 &&
      node.status === "verifying" &&
      node.assignedThreadId === null;
    if (node.status !== "pending" && node.status !== "ready" && !isPendingFanInAuditCatchup) {
      continue;
    }
    const depsReady = node.dependsOn.every((depId) => {
      const parent = nodeById.get(depId);
      if (parent?.status !== "verified") {
        return false;
      }
      if (
        parent.assignedThreadId &&
        hasInflightVerificationForThread(workingState, parent.assignedThreadId)
      ) {
        return false;
      }
      return true;
    });
    if (!depsReady) {
      continue;
    }
    if (node.stage === "audit" && node.dependsOn.length > 1) {
      if (isPendingFanInAuditCatchup) {
        const trainsForNode = Object.values(workingState.integrationTrains).filter(
          (t) =>
            t.projectId === projectId && t.planId === plan.id && t.targetNodeId === node.nodeId,
        );
        const hasActiveTrain = trainsForNode.some(
          (t) => t.status === "queued" || t.status === "running",
        );
        if (hasActiveTrain) {
          continue;
        }
        const passedTrain = trainsForNode
          .filter((t) => t.status === "passed" && t.adoptable)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .find((train) =>
            node.dependsOn.every((depId) => {
              const parent = nodeById.get(depId);
              if (!parent?.assignedThreadId) return false;
              const parentRun = parent.verifiedRunId
                ? workingState.verificationRuns[parent.verifiedRunId]
                : undefined;
              const expectedCp =
                parentRun?.checkpointRef ??
                workingState.threads[parent.assignedThreadId]?.latestCheckpointRef;
              return (
                expectedCp !== null &&
                expectedCp !== undefined &&
                train.members.some(
                  (m) => m.threadId === parent.assignedThreadId && m.checkpointRef === expectedCp,
                )
              );
            }),
          );
        if (passedTrain) {
          if (
            project &&
            countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers
          ) {
            continue;
          }
          workingState = spawnPlanNodeWorker(
            workingState,
            ctx,
            projectId,
            plan,
            node,
            events,
            outboxEffects,
            {
              fromCommitOverride: passedTrain.verifiedCommitSha,
              train: passedTrain,
            },
          );
        }
        continue;
      }
      workingState = queueIntegrationTrainForPlanAuditNode(
        workingState,
        ctx,
        projectId,
        plan,
        node,
        events,
        outboxEffects,
      );
    } else {
      if (project && countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers) {
        if (node.status === "pending") {
          const readyEv: DomainEvent = {
            eventId: ctx.nextId(),
            projectId,
            repoId: node.repoId,
            aggregateKind: "plan",
            aggregateId: plan.id,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: plan.id,
              node: { ...node, status: "ready" },
            },
          };
          events.push(readyEv);
          workingState = applyEventsToState(workingState, [readyEv]);
        }
        continue;
      }
      workingState = spawnPlanNodeWorker(
        workingState,
        ctx,
        projectId,
        plan,
        node,
        events,
        outboxEffects,
      );
    }
  }
  return workingState;
}

function launchReadyPlansForProject(
  initialState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string | null | undefined,
  events: DomainEvent[],
  outboxEffects: OutboxEffect[],
): OrchestratorState {
  if (!projectId) {
    return initialState;
  }
  let workingState = initialState;
  const project = workingState.projects[projectId];
  if (!project || countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers) {
    return workingState;
  }
  const activePlans = Object.values(workingState.executionPlans)
    .filter((p) => p.projectId === projectId && p.status === "running")
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const plan of activePlans) {
    if (countRunningWorkers(workingState, projectId) >= project.maxConcurrentWorkers) {
      break;
    }
    workingState = launchReadyPlanNodes(
      workingState,
      ctx,
      projectId,
      plan.id,
      events,
      outboxEffects,
    );
  }
  return workingState;
}

function collectCarriedOverCrossRepoAdoptedCommits(
  state: OrchestratorState,
  planId: string,
  nodes: readonly ExecutionPlanNode[],
): Readonly<Record<string, string>> {
  const activeImplementRepos = new Set(
    nodes.filter((n) => n.status !== "cancelled" && n.stage === "implement").map((n) => n.repoId),
  );
  const priorDecisions = Object.values(state.decisions)
    .filter(
      (d) =>
        d.kind === "adopt" &&
        d.sourceRefId === planId &&
        d.reason === "cross_repo_plan_verified" &&
        d.evidence?.adoptedCommitsByRepoId &&
        Object.keys(d.evidence.adoptedCommitsByRepoId).length > 0,
    )
    .sort((a, b) => b.createdAt - a.createdAt);
  const latestMap = priorDecisions[0]?.evidence?.adoptedCommitsByRepoId;
  if (!latestMap) {
    return {};
  }

  const carried: Record<string, string> = {};
  for (const [repoId, commitSha] of Object.entries(latestMap)) {
    if (!activeImplementRepos.has(repoId) || !commitSha) {
      continue;
    }
    const repoTrains = Object.values(state.integrationTrains)
      .filter((t) => t.planId === planId && t.repoId === repoId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const hasPendingPassedTrain = repoTrains.some((t) => t.status === "passed" && t.adoptable);
    if (hasPendingPassedTrain) {
      continue;
    }
    const hasMatchingAdoptedTrain = repoTrains.some(
      (t) => t.status === "adopted" && t.adoptedCommit === commitSha,
    );
    if (hasMatchingAdoptedTrain) {
      carried[repoId] = commitSha;
      continue;
    }
    const repoImplNodes = nodes.filter(
      (n) => n.status !== "cancelled" && n.stage === "implement" && n.repoId === repoId,
    );
    if (
      repoImplNodes.length === 1 &&
      repoImplNodes[0]?.assignedThreadId &&
      state.threads[repoImplNodes[0].assignedThreadId]?.status === "completed"
    ) {
      carried[repoId] = commitSha;
    }
  }
  return carried;
}

function findLatestPassedVerificationRunForThread(
  state: OrchestratorState,
  thread: Thread,
  preferredRunId?: string | null,
  requireAdoptable = true,
): VerificationRun | undefined {
  let candidate: VerificationRun | undefined = preferredRunId
    ? state.verificationRuns[preferredRunId]
    : undefined;
  if (!candidate || candidate.threadId !== thread.id || isIntegrationTrainRun(candidate)) {
    candidate = undefined;
    for (const runId in state.verificationRuns) {
      const r = state.verificationRuns[runId];
      if (!r || r.threadId !== thread.id || isIntegrationTrainRun(r)) {
        continue;
      }
      if (thread.latestCheckpointRef && r.checkpointRef !== thread.latestCheckpointRef) {
        continue;
      }
      if (!candidate || r.startedAt >= candidate.startedAt) {
        candidate = r;
      }
    }
  }
  if (candidate?.status !== "passed") {
    return undefined;
  }
  if (requireAdoptable && !candidate.adoptable) {
    return undefined;
  }
  if (thread.latestCheckpointRef && candidate.checkpointRef !== thread.latestCheckpointRef) {
    return undefined;
  }
  const currentRepoSpec = getRepoVerificationSpec(state, candidate.repoId);
  if (currentRepoSpec && currentRepoSpec.specHash !== candidate.specHash) {
    return undefined;
  }
  return candidate;
}

function maybeCompletePlanAndEmitCrossRepoAdopt(
  initialState: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  planId: string,
  events: DomainEvent[],
  latestReviewVerdict?: ReviewVerdict,
): OrchestratorState {
  let workingState = initialState;
  const plan = workingState.executionPlans[planId];
  const nodes = workingState.executionPlanNodes[planId] ?? [];
  if (
    !plan ||
    plan.projectId !== projectId ||
    plan.status === "cancelled" ||
    !areAllActivePlanNodesVerified(nodes)
  ) {
    return workingState;
  }

  // Do not finalize while any plan thread still has an inflight verification (e.g. base reverify)
  for (const node of nodes) {
    if (
      node.status !== "cancelled" &&
      node.assignedThreadId &&
      hasInflightVerificationForThread(workingState, node.assignedThreadId)
    ) {
      return workingState;
    }
  }

  const followUpEvents: DomainEvent[] = [];
  if (plan.status !== "completed") {
    const firstActive = nodes.find((n) => n.status !== "cancelled");
    if (firstActive) {
      followUpEvents.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: firstActive.repoId,
        aggregateKind: "plan",
        aggregateId: plan.id,
        eventType: "ExecutionPlanNodeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          planId: plan.id,
          node: firstActive,
          planStatus: "completed",
        },
      });
    }
  }

  if (plan.planVersion === 2 && isMultiRepoExecutionPlan(nodes)) {
    const existingAdopt = findPendingDecisionBySourceRef(workingState, "adopt", plan.id);
    if (existingAdopt) {
      emitInvalidateDecision(
        ctx,
        existingAdopt,
        "superseded",
        "cross_repo_plan_reverified",
        followUpEvents,
      );
    }
    let trustLevel: TrustLevel = "trusted";
    for (const node of nodes) {
      if (
        node.assignedThreadId &&
        resolveThreadTrustLevel(workingState, node.assignedThreadId) === "untrusted"
      ) {
        trustLevel = "untrusted";
        break;
      }
    }
    const carriedCommits = collectCarriedOverCrossRepoAdoptedCommits(workingState, plan.id, nodes);
    emitUpsertDecisionEvent(
      ctx,
      buildCrossRepoAdoptDecision({
        state: workingState,
        ctx,
        plan,
        nodes,
        trustLevel,
        ...(latestReviewVerdict ? { reviewVerdict: latestReviewVerdict } : {}),
        ...(Object.keys(carriedCommits).length > 0
          ? { adoptedCommitsByRepoId: carriedCommits }
          : {}),
      }),
      followUpEvents,
    );
  }

  if (followUpEvents.length > 0) {
    events.push(...followUpEvents);
    workingState = applyEventsToState(workingState, followUpEvents);
  }
  return workingState;
}

function progressSnapshot(state: OrchestratorState, projectId: string) {
  return JSON.stringify([
    Object.values(state.tasks)
      .filter((t) => t.projectId === projectId)
      .map((t) => [t.id, t.status])
      .sort(),
    Object.values(state.threads)
      .filter((t) => t.projectId === projectId && t.latestCheckpointRef)
      .map((t) => [t.id, t.latestCheckpointRef])
      .sort(),
    Object.values(state.verificationRuns)
      .filter((t) => t.projectId === projectId)
      .map((t) => t.id)
      .sort(),
    Object.values(state.decisions)
      .filter((t) => t.projectId === projectId)
      .map((t) => t.id)
      .sort(),
  ]);
}
export function hasActiveBackgroundChild(state: OrchestratorState, projectId: string) {
  return Object.values(state.turns).some(
    (t) =>
      t.backgroundParentId &&
      state.threads[t.threadId]?.projectId === projectId &&
      isTurnActive(t.status),
  );
}
export function backgroundDelay(
  state: OrchestratorState,
  projectId: string,
  causeKey: string,
  now: number,
) {
  const day = 86400000;
  const recent = Object.values(state.turns)
    .filter(
      (t) =>
        (t.triggerKind === "subscription" || t.backgroundParentId !== undefined) &&
        state.threads[t.threadId]?.projectId === projectId,
    )
    .sort((a, b) => b.startedAt - a.startedAt);
  let delay = hasActiveBackgroundChild(state, projectId) ? 30000 : 0;
  let tokens = 0,
    wakes = 0;
  for (const t of recent) {
    if (isTurnActive(t.status)) delay = Math.max(delay, 30000);
    if (now - t.startedAt >= day) continue;
    tokens += t.reportedTokens ?? 0;
    const remaining = (duration: number) => t.startedAt + duration - now;
    if (tokens >= 50000) delay = Math.max(delay, remaining(day));
    if (t.backgroundParentId) continue;
    wakes++;
    if (wakes === 3) delay = Math.max(delay, remaining(3600000));
    if (wakes === 10) delay = Math.max(delay, remaining(day));
    for (const source of t.backgroundSources ?? [])
      if (source.causeKey === causeKey) {
        const cooldown = state.subscriptions[source.subscriptionId]?.config.cooldownMs ?? 0;
        delay = Math.max(delay, remaining(Math.max(600000, cooldown)));
      }
  }
  return delay;
}
function lastFeedbackChoice(state: OrchestratorState, projectId: string) {
  return Object.values(state.decisions)
    .filter(
      (d) =>
        d.projectId === projectId &&
        d.kind === "question" &&
        d.sourceRefId === "background-feedback" &&
        d.status === "resolved",
    )
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0) || b.id.localeCompare(a.id))[0];
}
function recordBackgroundProgress(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  turn: Turn,
  projectId: string,
  status: "completed" | "failed" | "interrupted",
  checkpointChanged = false,
) {
  if (!turn.backgroundSources?.length) return false;
  const observed =
    status === "completed" &&
    turn.declaredDisposition != null &&
    !Object.values(state.turns).some(
      (t) =>
        t.backgroundParentId === turn.id &&
        (t.status === "failed" || state.threads[t.threadId]?.status === "blocked"),
    );
  const madeProgress =
    observed ||
    checkpointChanged ||
    events.some(
      (e) => e.eventType === "DecisionUpserted" && !state.decisions[e.payload.decision.id],
    ) ||
    turn.progressBaseline !== progressSnapshot(state, projectId);
  if (!madeProgress)
    for (const id of new Set(turn.backgroundSources?.map((s) => s.subscriptionId))) {
      const subscription = state.subscriptions[id];
      if (!subscription?.enabled || subscription.projectId !== projectId) continue;
      const previous = Object.values(state.turns)
        .filter(
          (t) =>
            t.madeProgress !== undefined &&
            state.threads[t.threadId]?.projectId === projectId &&
            t.backgroundSources?.some((s) => s.subscriptionId === id),
        )
        .sort((a, b) => b.startedAt - a.startedAt)[0];
      if (previous?.madeProgress !== false) continue;
      const lastError = "2回連続で進捗がなかったため停止しました";
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "subscription",
        aggregateId: id,
        eventType: "SubscriptionUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          subscription: { ...subscription, enabled: false, lastError, updatedAt: ctx.now },
        },
      });
      backgroundQuestion(
        state,
        ctx,
        events,
        projectId,
        `background-pause:${id}`,
        `${subscription.name} — ${lastError}`,
      );
    }
  return madeProgress;
}
function backgroundQuestion(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  projectId: string,
  sourceRefId: string,
  question: string,
) {
  if (
    Object.values(state.decisions).some(
      (d) => d.projectId === projectId && d.sourceRefId === sourceRefId && d.status === "pending",
    )
  )
    return;
  emitUpsertDecisionEvent(
    ctx,
    buildEscalateQuestionDecision({
      state,
      ctx,
      projectId,
      decisionId: ctx.nextId(),
      sourceRefId,
      question,
      reason: question,
      trustLevel: "trusted",
      options:
        sourceRefId === "background-feedback"
          ? [
              {
                id: "prefer_briefing",
                label: "Switch silent checks to briefing",
                riskLevel: "low",
              },
              { id: "keep_silent", label: "Keep silent mode", riskLevel: "low", action: "dismiss" },
            ]
          : [{ id: "dismiss", label: "OK", riskLevel: "low", action: "dismiss" }],
      recommendedOptionId: null,
      blockedThreadIds: [],
      blockedNodeIds: [],
    }),
    events,
  );
}
export function parseTriageVerdict(output: string) {
  if (output.length <= 1024)
    try {
      const trimmed = output.trim();
      const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i.exec(trimmed);
      const v: unknown = JSON.parse(fenced?.[1] ?? trimmed);
      if (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        Object.keys(v).length === 3 &&
        "verdict" in v &&
        "headline" in v &&
        "reasonCode" in v &&
        (v.verdict === "ignore" || v.verdict === "briefing" || v.verdict === "needs_decision") &&
        typeof v.headline === "string" &&
        v.headline.trim() &&
        v.headline.length <= 160 &&
        !/[<>\p{Cc}\p{Cf}]/u.test(v.headline) &&
        typeof v.reasonCode === "string" &&
        /^[a-zA-Z0-9_-]{1,48}$/.test(v.reasonCode)
      )
        return { verdict: v.verdict, headline: v.headline.trim(), reasonCode: v.reasonCode };
    } catch {
      // 構文エラーは外部本文を出力せず、人間の確認に回す。
    }
  return {
    verdict: "needs_decision",
    headline: "External notification requires review",
    reasonCode: "invalid_output",
  };
}
function finishTriage(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  turnId: string,
  output: string,
  interrupted: boolean,
  tokens?: number,
  unavailable = false,
) {
  const threadId = `triage:${projectId}`,
    turn = state.turns[turnId];
  if (!turn || turn.threadId !== threadId || !isTurnActive(turn.status))
    throw new OrchestratorError("INVALID_STATE", "Triage not active");
  const events: DomainEvent[] = [];
  if (tokens !== undefined)
    events.push(
      ...decideCommand(
        state,
        { type: "RecordTurnUsage", projectId, threadId, turnId, reportedTokens: tokens },
        ctx,
      ).events,
    );
  const base = {
    projectId,
    repoId: null,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    aggregateKind: "turn" as const,
    aggregateId: turnId,
  };
  const items = Object.values(state.inboxItems).filter((i) => i.deliveredTurnId === turnId);
  if (interrupted) {
    events.push({
      ...base,
      eventId: ctx.nextId(),
      eventType: "TurnInterrupted",
      eventVersion: 2,
      payload: {
        threadId,
        turnId,
        endedAt: ctx.now,
        reason: "triage_interrupted",
        disposition: "briefing",
      },
    });
    const coord = items[0]?.threadId;
    if (coord)
      events.push(
        ...decideCommand(
          state,
          { type: "RequeueInboxBatch", projectId, threadId: coord, deliveredTurnId: turnId },
          ctx,
        ).events,
      );
  } else {
    const { verdict, headline } = unavailable
      ? { verdict: "briefing", headline: "External notification · triage unavailable" }
      : parseTriageVerdict(output);
    const advisory = verdict === "briefing";
    if (verdict !== "ignore") {
      const sources = items.map((item) => {
        const subscriptionId = item.subscriptionId ?? "";
        const { sourceKind, refId } = item.receivedSource ?? { sourceKind: "unknown", refId: "" };
        return {
          subscriptionId,
          sourceKind,
          refId,
          excerpt: (item.summary ?? "").slice(0, 480).replace(/[\p{Cc}\p{Cf}]/gu, " "),
        };
      });
      const groups = unavailable
        ? Array.from(new Set(sources.map((s) => s.subscriptionId)), (id) =>
            sources.filter((s) => s.subscriptionId === id),
          )
        : [sources];
      for (const group of groups) {
        const sourceRefId = unavailable ? `triage-unavailable:${group[0]?.subscriptionId}` : turnId;
        const prior = unavailable
          ? Object.values(state.decisions).find(
              (d) =>
                d.projectId === projectId &&
                d.status === "pending" &&
                d.sourceRefId === sourceRefId &&
                d.reason === "untrusted_briefing",
            )
          : undefined;
        // Inbox delivery consumes each event once. Different events can share a channel or PR.
        const retained = prior ? [...(prior.evidence?.sources ?? []), ...group] : group;
        let summary = unavailable ? `${headline} (${retained.length} references)` : headline;
        for (const [index, source] of retained.entries()) {
          const line = `\n${source.sourceKind} ${source.refId} ${source.excerpt}`;
          // Reserve room for the omission count. Handoff always uses the full source list.
          if (unavailable && summary.length + line.length > 4096 - 64) {
            summary += `\nExcerpts omitted: ${retained.length - index}`;
            break;
          }
          summary += line;
        }
        const d = buildEscalateQuestionDecision({
          state,
          ctx,
          projectId,
          decisionId: prior?.id ?? ctx.nextId(),
          sourceRefId,
          question: "Review external notifications",
          reason: advisory ? "untrusted_briefing" : "untrusted_triage",
          trustLevel: "untrusted",
          options: [
            { id: "act", label: "Hand off to Coordinator", riskLevel: "high" },
            { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
          ],
          recommendedOptionId: null,
          blockedThreadIds: [],
          blockedNodeIds: [],
        });
        emitUpsertDecisionEvent(
          ctx,
          {
            ...d,
            riskLevel: unavailable ? "medium" : advisory ? "low" : "high",
            evidence: {
              sources: retained,
              summary,
            },
          },
          events,
        );
      }
    }
    events.push(
      {
        ...base,
        eventId: ctx.nextId(),
        eventVersion: 1,
        eventType: "TurnDispositionDeclared",
        payload: {
          threadId,
          turnId,
          attention: { declaredDisposition: verdict === "ignore" ? "silent" : "briefing" },
        },
      },
      {
        ...base,
        eventId: ctx.nextId(),
        eventVersion: 2,
        eventType: "TurnCompleted",
        payload: {
          threadId,
          turnId,
          endCheckpointRef: null,
          endedAt: ctx.now,
          madeProgress: true,
          disposition: verdict === "ignore" ? "silent" : advisory ? "briefing" : "interrupt",
          dispositionReason: `triage_${verdict}`,
        },
      },
    );
  }
  return finalizeDecision(state, events, []);
}
function finalizeDecision(
  state: OrchestratorState,
  events: readonly DomainEvent[],
  outboxEffects: readonly OutboxEffect[],
): DecisionResult {
  return { events, outboxEffects, nextState: applyEventsToState(state, events) };
}
function finalizeTurnAttention(initial: OrchestratorState, result: DecisionResult): DecisionResult {
  const { events, outboxEffects, nextState: state } = result;
  if (
    !events.some(
      (e) =>
        e.eventType === "TurnCompleted" ||
        e.eventType === "TurnFailed" ||
        e.eventType === "TurnInterrupted",
    )
  )
    return result;
  const finalized = events.map((event): DomainEvent => {
    if (
      event.eventType !== "TurnCompleted" &&
      event.eventType !== "TurnFailed" &&
      event.eventType !== "TurnInterrupted"
    )
      return event;
    const turn = state.turns[event.payload.turnId];
    if (!turn || turn.threadId === `triage:${event.projectId}`) return event;
    const pid = event.projectId;
    const pending = Object.values(state.decisions).filter(
      (d) => d.projectId === pid && d.status === "pending",
    );
    const hasPendingInterrupt =
      pending.some(
        (d) =>
          classifyAttentionTier({
            kind: "decision_requested",
            decisionKind: d.kind,
            decisionReason: d.reason ?? "",
          }) !== "briefing",
      ) ||
      Object.values(state.privilegedCommands).some(
        (c) => c.projectId === pid && c.status === "awaiting_approval",
      ) ||
      [...Object.values(state.permissions), ...Object.values(state.elicitations)].some(
        (p) => p.status === "pending" && state.threads[p.threadId]?.projectId === pid,
      ) ||
      Object.values(state.threads).some(
        (t) => t.projectId === pid && t.role === "worker" && t.status === "blocked",
      );
    const hasAdvisoryProposal =
      pending.length > 0 ||
      !!state.sharedContextByProject[pid]?.proposals.some((p) => p.status === "pending");
    const minimum = computeFinalTurnDisposition(turn.declaredDisposition ?? null, {
      ...turn,
      terminalStatus:
        event.eventType === "TurnCompleted"
          ? "completed"
          : event.eventType === "TurnFailed"
            ? "failed"
            : "interrupted",
      interruptedByUserMessage:
        event.eventType === "TurnInterrupted" &&
        event.payload.reason === "interrupted_by_user_message",
      hasPendingInterrupt,
      hasAdvisoryProposal,
    });
    const promoted =
      minimum === "silent" && lastFeedbackChoice(state, pid)?.chosenOptionId === "prefer_briefing";
    const attention = {
      disposition: promoted ? "briefing" : minimum,
      dispositionHeadline: turn.dispositionHeadline ?? null,
      dispositionReason: promoted
        ? "prefer_briefing"
        : minimum === null
          ? null
          : hasPendingInterrupt
            ? "pending_interrupt"
            : hasAdvisoryProposal
              ? "proposal"
              : turn.trustLevel === "untrusted"
                ? "untrusted"
                : event.eventType !== "TurnCompleted"
                  ? "incomplete"
                  : (turn.dispositionReason ?? turn.declaredDisposition ?? "undeclared"),
    };
    return {
      ...event,
      eventVersion: 2,
      payload: { ...event.payload, ...attention },
    } as DomainEvent;
  });
  return { events: finalized, outboxEffects, nextState: applyEventsToState(initial, finalized) };
}

function emitWorkerQuestion(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  worker: Thread,
  trustLevel: TrustLevel,
  summary: string,
  questionText: string,
) {
  emitUpsertDecisionEvent(
    ctx,
    {
      id: ctx.nextId(),
      projectId: worker.projectId,
      threadId: worker.id,
      kind: "question",
      status: "pending",
      trustLevel,
      sourceRefId: worker.id,
      riskLevel: "low",
      reason: "needs_input",
      question: questionText,
      options: [
        {
          id: "reply",
          label: "Respond to worker",
          riskLevel: "low",
          action: "reply",
        },
        {
          id: "mark_done",
          label: "Mark as completed",
          riskLevel: "low",
          action: "mark_done",
        },
        {
          id: "dismiss",
          label: "Dismiss",
          riskLevel: "low",
          action: "dismiss",
        },
      ],
      recommendedOptionId: "reply",
      evidence: { summary },
      blockingScope: buildBlockingScope(
        state,
        worker.projectId,
        [worker.id],
        worker.planNodeId ? [worker.planNodeId] : [],
      ),
      defaultOnIdle: "hold_blocked_continue_others",
      chosenOptionId: null,
      responseNote: null,
      createdAt: ctx.now,
      resolvedAt: null,
    },
    events,
  );
}

function latestWorkerNotifications(state: OrchestratorState, projectId: string) {
  // 権限設定などでも Thread の revision は変わるため、完了通知同士で新旧を判定する。
  const latest = new Map<string, CoordinatorInboxItem>();
  for (const item of Object.values(state.inboxItems)) {
    if (
      state.threads[item.threadId]?.projectId !== projectId ||
      (item.kind !== "worker_question" && item.kind !== "worker_finished")
    )
      continue;
    if ((latest.get(item.refId)?.refRev ?? -1) < item.refRev) latest.set(item.refId, item);
  }
  return latest;
}

function escalateDeliveredBlocks(
  state: OrchestratorState,
  ctx: DecisionContext,
  events: DomainEvent[],
  thread: Thread,
  completedTurnId: string,
) {
  const dismissed = new Set<string>();
  const covered = new Set<string>();
  for (const decision of Object.values(state.decisions)) {
    if (decision.projectId !== thread.projectId) continue;
    if (decision.kind === "context_proposal" || decision.reason === "routing_recommendation")
      continue;
    if (
      decision.status === "resolved" &&
      decision.kind === "question" &&
      (decision.chosenOptionId === "dismiss" ||
        decision.options.some((o) => o.id === decision.chosenOptionId && o.action === "dismiss"))
    ) {
      for (const id of decision.evidence?.blockedInboxItemIds ?? []) dismissed.add(id);
    }
    if (decision.status !== "pending") continue;
    if (decision.threadId) covered.add(decision.threadId);
    for (const id of decision.blockingScope.blockedThreadIds) covered.add(id);
  }
  const latest = latestWorkerNotifications(state, thread.projectId);
  for (const item of latest.values()) {
    if (
      item.status !== "delivered" ||
      !item.deliveredTurnId ||
      covered.has(item.refId) ||
      dismissed.has(item.id)
    )
      continue;
    if (thread.role === "coordinator") {
      if (item.threadId !== thread.id || item.deliveredTurnId !== completedTurnId) continue;
    } else {
      // Coordinator が先に終了した場合は、停止した Worker 自身の完了時だけ再評価する。
      const delivery = state.turns[item.deliveredTurnId];
      if (
        item.refId !== thread.id ||
        delivery?.threadId !== item.threadId ||
        delivery.status !== "completed"
      )
        continue;
    }
    const worker = state.threads[item.refId];
    if (
      worker?.role !== "worker" ||
      worker.projectId !== thread.projectId ||
      worker.status !== "blocked" ||
      (thread.role === "coordinator" && findActiveTurnForThread(state, worker.id))
    )
      continue;
    const summary = worker.finishSummary ?? worker.title;
    emitWorkerQuestion(
      state,
      ctx,
      events,
      worker,
      resolveThreadTrustLevel(state, worker.id, null),
      summary,
      (worker.finishNextSteps?.trim() || summary).slice(0, 240),
    );
  }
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

function isThreadUnfinished(state: OrchestratorState, index: StateIndex, thread: Thread): boolean {
  return (
    thread.status === "running" ||
    thread.status === "queued" ||
    thread.status === "awaiting_permission" ||
    Boolean(state.pendingHandoverByThread[thread.id]) ||
    (index.activeTurnIdsByThread.get(thread.id)?.size ?? 0) > 0 ||
    (index.pendingPermissionsByThread.get(thread.id)?.size ?? 0) > 0 ||
    (index.pendingElicitationsByThread.get(thread.id)?.size ?? 0) > 0 ||
    (index.pendingFailoversByThread.get(thread.id)?.size ?? 0) > 0
  );
}

function buildCreateProjectEvent(
  state: OrchestratorState,
  command: Extract<Command, { type: "CreateProject" }>,
  ctx: DecisionContext,
): DomainEvent {
  if (
    typeof command.projectId !== "string" ||
    !command.projectId ||
    command.projectId === CHAT_SCOPE
  ) {
    throw new OrchestratorError("INVALID_STATE", "Reserved project ID");
  }
  if (state.projects[command.projectId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Project ${command.projectId} already exists`);
  }
  const project: Project = {
    id: command.projectId,
    name: command.name,
    defaultCoordinatorEngine: command.defaultCoordinatorEngine,
    defaultWorkerEngine: command.defaultWorkerEngine,
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: DEFAULT_MAX_AUTONOMOUS_TURNS,
    worktreeSetupScript: command.worktreeSetupScript ?? null,
    routingPreset: "balanced",
    requireIndependentReview: true,
    autoRepairEnabled: false,
    maxRepairAttempts: 2,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
  if (!project.name.trim() || state.threads[command.primaryThreadId]) {
    throw new OrchestratorError("INVALID_STATE", "Provide a project name and a unique thread ID");
  }
  const repository: ProjectRepository | null = command.rootPath
    ? {
        kind: command.primaryKind ?? "git",
        id: command.repoId ?? ctx.nextId(),
        projectId: command.projectId,
        rootPath: command.rootPath,
        ...(command.checkoutIdentity ? { checkoutIdentity: command.checkoutIdentity } : {}),
        defaultBaseBranch:
          command.primaryKind === "folder" ? "" : (command.defaultBaseBranch ?? "main"),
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
  return {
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
  };
}

function decideLibraryChange(
  state: OrchestratorState,
  command: ManageLibraryItemCommand,
  ctx: DecisionContext,
): DecisionResult {
  const { projectId, target, action, expectedVersion } = command;
  if (typeof projectId !== "string" || !projectId || !target || !action)
    throw new OrchestratorError("INVALID_STATE", "Choose a thread or project and an action.");
  const project = Object.hasOwn(state.projects, projectId) ? state.projects[projectId] : undefined;
  const subject =
    (target.kind === "worker" || target.kind === "chat") && typeof target.threadId === "string"
      ? state.threads[target.threadId]
      : undefined;
  const arena =
    target.kind === "arena" && typeof target.arenaGroupId === "string"
      ? state.arenas[target.arenaGroupId]
      : undefined;
  if (target.kind === "arena") {
    if (!project || isHidden(project) || !arena || arena.projectId !== projectId)
      throw new OrchestratorError("NOT_FOUND", "Comparison not found.");
  } else if (target.kind === "project") {
    if (!project) throw new OrchestratorError("NOT_FOUND", "Project not found.");
  } else if (
    (target.kind !== "chat" && target.kind !== "worker") ||
    subject?.role !== target.kind ||
    subject.projectId !== projectId ||
    ((target.kind === "worker" || projectId !== CHAT_SCOPE) && (!project || isHidden(project)))
  ) {
    throw new OrchestratorError("NOT_FOUND", "This thread is no longer here.");
  }

  const current = arena ?? subject ?? project;
  if (!current || (current.library && isTrashExpired(current.library, ctx.now)))
    throw new OrchestratorError("NOT_FOUND", "This item is no longer available.");
  if (expectedVersion !== (current.library?.version ?? 0))
    throw new OrchestratorError("VERSION_CONFLICT", "This item changed. Reopen the menu.");

  if (
    target.kind === "worker" &&
    action.kind !== "trash" &&
    action.kind !== "restore" &&
    action.kind !== "delete"
  )
    throw new OrchestratorError("INVALID_STATE", "Unsupported worker library action.");
  if (arena) {
    if (action.kind === "trash") {
      if (isHidden(arena) || (arena.status !== "adopted" && arena.status !== "discarded"))
        throw new OrchestratorError("INVALID_STATE", "Finish or discard this comparison first.");
    } else if (
      (action.kind !== "restore" && action.kind !== "delete") ||
      arena.library?.status !== "trashed"
    )
      throw new OrchestratorError("INVALID_STATE", "Invalid comparison library action.");
  }
  let name = arena?.title ?? subject?.title ?? project?.name ?? "";
  let status: LibraryState["status"] = "active";
  const events: DomainEvent[] = [];
  if (action.kind === "delete") {
    if (current.library?.status !== "trashed")
      throw new OrchestratorError("INVALID_STATE", "Move this item to trash first.");
    status = "trashed";
  } else if (action.kind === "restore") {
    if (target.kind === "worker" && current.library?.status !== "trashed")
      throw new OrchestratorError("INVALID_STATE", "Worker is not in trash.");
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
  } else if (arena && action.kind === "trash") {
    status = "trashed";
  } else if (action.kind === "archive" || action.kind === "trash") {
    const index = getStateIndex(state);
    if (subject) {
      if (
        target.kind === "worker" &&
        (action.kind !== "trash" || subject.status !== "archived" || isHidden(subject))
      )
        throw new OrchestratorError("INVALID_STATE", "Archive this worker first.");
      if (isThreadUnfinished(state, index, subject)) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          "Finish running work and resolve pending requests first.",
        );
      }
    } else {
      const projectThreadIds = index.threadIdsByProject.get(projectId);
      if (projectThreadIds) {
        for (const tid of projectThreadIds) {
          const thread = state.threads[tid];
          if (thread && isThreadUnfinished(state, index, thread)) {
            throw new OrchestratorError(
              "THREAD_BUSY",
              "Finish running work and resolve pending requests first.",
            );
          }
        }
      }
    }
    status = action.kind === "archive" ? "archived" : "trashed";
    if (action.kind === "trash" && !subject) {
      if (action.chats !== "keep" && action.chats !== "trash")
        throw new OrchestratorError("INVALID_STATE", "Choose what to do with the project's chats.");
      // プロジェクトごと隠せば、復元時に個別のアーカイブ状態や期限もそのまま戻る。
      // 残す場合だけ所属を外す。通常の移動と同じ境界でセッションを切り替える。
      if (action.chats === "keep") {
        const projectThreadIds = index.threadIdsByProject.get(projectId);
        if (projectThreadIds) {
          const chatsToKeep: Thread[] = [];
          for (const tid of projectThreadIds) {
            const thread = state.threads[tid];
            if (
              thread &&
              thread.role === "chat" &&
              !thread.id.startsWith("triage:") &&
              !(thread.library && isTrashExpired(thread.library, ctx.now))
            ) {
              chatsToKeep.push(thread);
            }
          }
          if (chatsToKeep.length > 1) {
            chatsToKeep.sort(
              (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            );
          }
          for (const thread of chatsToKeep) {
            events.push(...chatMoveEvents(state, thread, CHAT_SCOPE, ctx));
          }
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
    aggregateKind: arena ? "arena" : subject ? "thread" : "project",
    aggregateId: current.id,
    eventType: "LibraryItemChanged",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      operation: action.kind,
      target:
        target.kind === "project"
          ? { kind: "project" }
          : target.kind === "arena"
            ? { kind: "arena", arenaGroupId: target.arenaGroupId }
            : { kind: target.kind, threadId: target.threadId },
      name,
      library: {
        status,
        version: expectedVersion + 1,
        changedAt: action.kind === "delete" ? ctx.now - TRASH_RETENTION_MS : ctx.now,
      },
    },
  });
  return finalizeDecision(state, events, []);
}

function assertChatCanMove(state: OrchestratorState, chat: Thread): void {
  const index = getStateIndex(state);
  if (isThreadUnfinished(state, index, chat))
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Finish the turn and resolve pending requests before moving this chat.",
    );
  if (chat.projectId === CHAT_SCOPE) return;
  const projectThreadIds = index.threadIdsByProject.get(chat.projectId);
  if (!projectThreadIds) return;
  for (const tid of projectThreadIds) {
    const t = state.threads[tid];
    if (
      t &&
      t.role === "worker" &&
      (t.status === "running" ||
        t.status === "queued" ||
        t.status === "awaiting_permission" ||
        (index.activeTurnIdsByThread.get(t.id)?.size ?? 0) > 0 ||
        Boolean(state.pendingHandoverByThread[t.id]))
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        "Wait for this project's workers to finish before moving the chat.",
      );
    }
  }
}

function privilegedEvent(
  state: OrchestratorState,
  cmd: PrivilegedCommand,
  ctx: DecisionContext,
): PrivilegedCommandEvent {
  const { operationId, projectId } = cmd;
  const current = state.privilegedCommands[operationId];
  const base = {
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "thread" as const,
    aggregateId: cmd.type === "RequestPrivilegedCommand" ? cmd.threadId : (current?.threadId ?? ""),
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  };
  const invalid = (code = "invalid_input"): never => {
    throw new OrchestratorError("INVALID_STATE", code);
  };
  const entries = Object.values(state.privilegedCommands);
  if (cmd.type === "RequestPrivilegedCommand") {
    const { threadId, hostId, argv, cwd, reason, requestDigest, mutableInputs } = cmd;
    const thread = state.threads[threadId];
    if (
      !thread ||
      thread.projectId !== projectId ||
      projectId === CHAT_SCOPE ||
      thread.role === "coordinator" ||
      thread.readOnly ||
      thread.status === "archived" ||
      thread.routing?.slot === "review" ||
      thread.routing?.slot === "explore" ||
      resolveThreadTrustLevel(state, threadId) !== "trusted"
    )
      return invalid("forbidden");
    if (
      !isValidPrivilegedArgv(argv) ||
      !isValidPrivilegedReason(reason) ||
      !cwd.startsWith("/") ||
      !/^[a-f0-9]{64}$/.test(requestDigest) ||
      current
    )
      return invalid();
    if (entries.some((c) => c.threadId === threadId)) return invalid("thread_busy");
    if (entries.filter((c) => c.hostId === hostId && c.status === "awaiting_approval").length >= 8)
      return invalid("limit_reached");
    return {
      ...base,
      eventType: "PrivilegedCommandRequested",
      payload: {
        command: {
          operationId,
          projectId,
          hostId,
          threadId,
          argv,
          cwd,
          reason,
          requestDigest,
          mutableInputs,
          createdAt: ctx.now,
          updatedAt: ctx.now,
          approvalExpiresAt: ctx.now + 600000,
          status: "awaiting_approval",
          outcome: "not_started",
          commandMayHaveRun: false,
        },
      },
    };
  }
  if (!current || current.projectId !== projectId) return invalid();
  const item = { ...current, updatedAt: ctx.now };
  const pending = item.status === "awaiting_approval";
  switch (cmd.type) {
    case "ResolvePrivilegedCommand":
      if (!pending || cmd.requestDigest !== item.requestDigest) return invalid();
      if (ctx.now >= item.approvalExpiresAt) return invalid("expired");
      if (
        cmd.decision === "approved" &&
        entries.some((c) => c.hostId === item.hostId && c.status !== "awaiting_approval")
      )
        return invalid("limit_reached");
      return {
        ...base,
        eventType: "PrivilegedCommandResolved",
        payload: { command: { ...item, status: cmd.decision } },
      };
    case "StartPrivilegedCommand":
      if (item.status !== "approved") return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandStarted",
        payload: {
          command: { ...item, status: "started", outcome: "unknown", commandMayHaveRun: true },
        },
      };
    case "FinishPrivilegedCommand":
      if (item.status !== "started") return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandFinished",
        payload: {
          command: {
            ...item,
            status: "finished",
            exitCode: cmd.exitCode,
            ...(cmd.failure
              ? { failure: cmd.failure, outcome: "not_started", commandMayHaveRun: false }
              : { outcome: "completed" }),
          },
        },
      };
    case "CancelPrivilegedCommand":
      return {
        ...base,
        eventType: "PrivilegedCommandCancelled",
        payload: {
          command: {
            ...item,
            status: "cancelled",
            outcome: "not_started",
            commandMayHaveRun: false,
            failure: "cancelled",
          },
        },
      };
    case "ExpirePrivilegedCommand":
      if (cmd.stage === "approval" ? !pending : item.status !== "started") return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandExpired",
        payload: {
          stage: cmd.stage,
          reason: cmd.reason,
          command: {
            ...item,
            status: "expired",
            failure: "expired",
            outcome: "not_started",
            commandMayHaveRun: false,
          },
        },
      };
    case "InterruptPrivilegedCommand":
      if (pending || (cmd.outcome === "unknown" && item.status !== "started")) return invalid();
      return {
        ...base,
        eventType: "PrivilegedCommandInterrupted",
        payload: {
          command: {
            ...item,
            status: "interrupted",
            outcome: cmd.outcome,
            commandMayHaveRun: cmd.outcome === "unknown",
            failure: cmd.failure,
          },
        },
      };
  }
}

/** 完了を投影してから同じトランザクションで整理し、他の処理中の通知は保護する。 */
function pruneDeliveredPrWatches(
  result: DecisionResult,
  turnId: string,
  ctx: DecisionContext,
): DecisionResult {
  let state = result.nextState;
  const turn = state.turns[turnId];
  if (turn?.status !== "completed") return result;
  const thread = state.threads[turn.threadId];
  if (thread?.role !== "coordinator") return result;
  const removals: DomainEvent[] = [];
  for (const id of getStateIndex(state).deliveredInboxByTurn.get(turnId) ?? []) {
    const item = state.inboxItems[id];
    if (item?.kind !== "subscription" || item.threadId !== thread.id) continue;
    const subscriptionId = inboxSubscriptionId(item);
    const sub = state.subscriptions[subscriptionId];
    if (!sub || sub.enabled) continue;
    const run = parseGithubPrWatchRun(sub.cursorStateJson);
    if (!run || !item.refId.endsWith(`:one_shot:${run.runId}`)) continue;
    try {
      const removal = decide(
        state,
        {
          type: "DeleteSubscription",
          projectId: thread.projectId,
          subscriptionId,
          onlyStoppedPrWatch: true,
        },
        ctx,
      );
      removals.push(...removal.events);
      state = removal.nextState;
    } catch {
      // 不整合のある監視を残し、ターンの完了と他の監視の整理は確定する。
    }
  }
  return removals.length
    ? { ...result, events: [...result.events, ...removals], nextState: state }
    : result;
}

/**
 * Strictly pure Orchestrator decision function: no I/O, no timers, no SQLite, no Git.
 */
export function decide(
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
): DecisionResult {
  const result = finalizeTurnAttention(state, decideCommand(state, command, ctx));
  if (!result.events.length) return result;
  switch (command.type) {
    case "CompleteTurn":
      return pruneDeliveredPrWatches(result, command.turnId, ctx);
    case "CompleteMessage":
    case "SendPrompt":
    case "SpawnWorkerFromMcp":
    case "StartArena":
    case "SteerWorker":
    case "SubmitExecutionPlan":
    case "DeliverInboxBatch":
    case "CreateSubscription":
    case "UpdateSubscription": {
      const extra = workRequestEvents(result.nextState, command, ctx);
      return extra.length
        ? {
            ...result,
            events: [...result.events, ...extra],
            nextState: applyEventsToState(result.nextState, extra),
          }
        : result;
    }
    default:
      return result;
  }
}
function decideCommand(
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];

  if (
    command.type === "ManageLibraryItem" &&
    "threadId" in command.target &&
    command.target.threadId.startsWith("triage:")
  )
    throw new OrchestratorError("FORBIDDEN", "Internal thread");
  if (
    (command.type === "InterruptTurn" || command.type === "CancelTurn") &&
    command.threadId === `triage:${command.projectId}`
  ) {
    return finishTriage(state, ctx, command.projectId, command.turnId, "", true);
  } else if (command.type === "ManageLibraryItem") return decideLibraryChange(state, command, ctx);
  if (command.type === "TrashArchivedWorkers" || command.type === "TrashPastArenas") {
    const project =
      typeof command.projectId === "string" && Object.hasOwn(state.projects, command.projectId)
        ? state.projects[command.projectId]
        : undefined;
    if (!project || isHidden(project))
      throw new OrchestratorError("NOT_FOUND", "Project not found.");
  }
  if (
    isHidden(state.projects[command.projectId]) ||
    ("arenaGroupId" in command &&
      command.arenaGroupId &&
      isHidden(state.arenas[command.arenaGroupId])) ||
    ("threadId" in command &&
      command.threadId &&
      isHidden(state.threads[command.threadId]) &&
      !(
        command.type === "RecordTurnUsage" && command.threadId === `triage:${command.projectId}`
      )) ||
    ("sourceThreadId" in command &&
      command.sourceThreadId &&
      isHidden(state.threads[command.sourceThreadId]))
  )
    throw new OrchestratorError("INVALID_STATE", "Restore this item before continuing.");

  switch (command.type) {
    case "CloseWorkRequest":
    case "ReopenWorkRequest":
    case "UpdateWorkRequests":
      return finalizeDecision(state, workRequestEvents(state, command, ctx), outboxEffects);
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
        (!command.text.trim() && !command.attachments?.length) ||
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
            title: chatTitle(text || command.attachments?.[0]?.name || ""),
            preferredEngine: engine,
          },
          ctx.now,
        ),
        preferredModel: command.model?.trim() || null,
        preferredEffort: command.effort?.trim() || null,
      };
      const activeTurn = findActiveTurnForThread(state, threadId);
      if (activeTurn) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Thread ${threadId} already has active turn ${activeTurn.id} (${activeTurn.status})`,
        );
      }
      if (state.turns[turnId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `Turn ${turnId} already exists`);
      }
      if (state.messages[userMessageId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `Message ${userMessageId} already exists`);
      }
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
      // 最初の発話にも通常のターン状態機械と at-most-once 制約を適用する (単一 applyEventsToState パスで確定)。
      const ordinal = getNextOrdinal(state, threadId);
      const turn: Turn = {
        id: turnId,
        threadId,
        engineSessionId: null,
        triggerKind: "user",
        trustLevel: "trusted",
        status: "requested",
        ordinal: getNextTurnOrdinal(state, threadId),
        preambleBlobSha256: null,
        startCheckpointRef: null,
        endCheckpointRef: null,
        errorKind: null,
        errorDetail: null,
        ...executionRouteOf(thread),
        startedAt: ctx.now,
        endedAt: null,
      };
      const userMessage: MessageItem = {
        ...(command.attachments?.length ? { attachments: command.attachments } : {}),
        kind: "message",
        id: userMessageId,
        threadId,
        turnId,
        role: "user",
        status: "complete",
        text,
        ordinal,
        createdAt: ctx.now,
      };
      events.push(
        created,
        {
          eventId: ctx.nextId(),
          projectId,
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
          projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: turn.id,
          eventType: "MessageStarted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { item: userMessage, ordinal },
        },
        makeThreadStatusEvent(ctx, projectId, threadId, "running"),
      );
      outboxEffects.push({
        id: ctx.nextId(),
        projectId,
        effectType: "START_TURN",
        idempotencyClass: "at-most-once",
        payload: {
          threadId,
          turnId,
          userMessageId,
          text,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "MoveChat": {
      const { threadId, projectId, destination } = command;
      const thread = state.threads[threadId];
      if (typeof threadId !== "string" || thread?.role !== "chat" || thread.projectId !== projectId)
        throw new OrchestratorError("NOT_FOUND", "This chat is no longer here");
      if (command.expectedRevision !== undefined && command.expectedRevision !== thread.revision)
        throw new OrchestratorError("VERSION_CONFLICT", "Chat changed. Reopen the move menu.");
      assertChatCanMove(state, thread);
      if (
        !destination ||
        (destination.kind !== "project" &&
          destination.kind !== "new" &&
          destination.kind !== "unfiled")
      )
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
        events.push(
          buildCreateProjectEvent(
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
          ),
        );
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
      const created = buildCreateProjectEvent(state, command, ctx);
      events.push(created);
      let nextState = applyEventToState(state, created);
      for (const repository of command.additionalRepositories ?? []) {
        const attached = decide(
          nextState,
          {
            type: "AttachRepository",
            projectId: command.projectId,
            repoId: ctx.nextId(),
            defaultBaseBranch: command.defaultBaseBranch ?? "main",
            ...repository,
          },
          ctx,
        );
        events.push(...attached.events);
        nextState = attached.nextState;
      }
      return { events, nextState, outboxEffects };
    }

    case "AttachRepository":
    case "DetachRepository":
    case "SetFolderSharedWrite":
    case "SetPrimaryRepository": {
      const { projectId } = command;
      if (!state.projects[projectId]) throw new OrchestratorError("NOT_FOUND", "Project not found");
      const index = getStateIndex(state);
      const previousId = selectRepository(state, projectId)?.id ?? null;
      let primaryRepoId = previousId;
      let repository: ProjectRepository;
      if (command.type === "AttachRepository") {
        let prior: ProjectRepository | undefined;
        const detachedIds = index.detachedRepoIdsByProject.get(projectId);
        if (detachedIds) {
          for (const rid of orderedCandidateIds(state.detachedRepositories, detachedIds)) {
            const candidate = state.detachedRepositories[rid];
            if (candidate && sameCheckout(candidate, command)) {
              prior = candidate;
              break;
            }
          }
        }
        repository = {
          id: prior?.id ?? command.repoId,
          projectId,
          rootPath: command.rootPath,
          ...(command.checkoutIdentity ? { checkoutIdentity: command.checkoutIdentity } : {}),
          kind: command.kind ?? "git",
          defaultBaseBranch: command.kind === "folder" ? "" : command.defaultBaseBranch,
          isPrimary: previousId === null,
        };
        validateRepository(state, repository);
        if (repository.isPrimary) primaryRepoId = repository.id;
      } else {
        const selected =
          typeof command.repoId === "string" ? state.repositories[command.repoId] : undefined;
        if (!selected || selected.projectId !== projectId) {
          throw new OrchestratorError("NOT_FOUND", "Repository not found in this project");
        }
        repository = selected;
        if (command.type === "SetFolderSharedWrite") {
          if (selected.kind !== "folder" || typeof command.sharedWrite !== "boolean")
            throw new OrchestratorError("INVALID_INPUT", "Expected a local folder and a boolean");
          repository = { ...selected, sharedWrite: command.sharedWrite };
        } else if (command.type === "SetPrimaryRepository") {
          primaryRepoId = selected.id;
        } else {
          const projectThreadIds = index.threadIdsByProject.get(projectId);
          if (projectThreadIds) {
            for (const tid of projectThreadIds) {
              const t = state.threads[tid];
              if (
                t?.role !== "worker" ||
                (t.repoId !== selected.id &&
                  (t.readOnly || !t.additionalWriteRepoIds?.includes(selected.id)))
              ) {
                continue;
              }
              const arenaStatus = t.arenaGroupId ? state.arenas[t.arenaGroupId]?.status : undefined;
              if (
                (index.activeTurnIdsByThread.get(t.id)?.size ?? 0) > 0 ||
                t.status === "queued" ||
                t.status === "awaiting_permission" ||
                arenaStatus === "running" ||
                arenaStatus === "ready"
              ) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  "Finish pending work or comparisons before disconnecting this repository",
                );
              }
            }
          }
          if (selected.isPrimary) {
            let nextPrimary: string | null = null;
            const projectRepoIds = index.repoIdsByProject.get(projectId);
            if (projectRepoIds) {
              for (const rid of projectRepoIds) {
                if (rid !== selected.id && (nextPrimary === null || rid < nextPrimary)) {
                  nextPrimary = rid;
                }
              }
            }
            primaryRepoId = nextPrimary;
          }
        }
      }
      const resetCoordinatorIds: string[] = [];
      if (previousId !== primaryRepoId) {
        const coordIds = index.coordinatorThreadIdsByProject.get(projectId);
        if (coordIds) {
          for (const cid of orderedCandidateIds(state.threads, coordIds)) {
            if (findActiveTurnForThread(state, cid)) {
              throw new OrchestratorError(
                "INVALID_STATE",
                "Wait for Main chat to finish before changing its repository",
              );
            }
            resetCoordinatorIds.push(cid);
          }
        }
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
              : command.type === "SetFolderSharedWrite"
                ? "FolderSharedWriteChanged"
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
        ...(repo && repo.kind !== "folder" && command.createWorktree
          ? { requiresWorktree: true }
          : {}),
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
        repairAttemptsSinceUser: 0,
        pendingVerificationTurnId: null,
        planId: null,
        planNodeId: null,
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
      if (command.createWorktree && repo && repo.kind !== "folder") {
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

    case "UpdateThreadPermissionMode": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", "Thread not found in project");
      }
      if (thread.role === "coordinator" || thread.readOnly) {
        throw new OrchestratorError("INVALID_STATE", "Thread cannot override permissions");
      }
      if (command.permissionMode !== null && !isPermissionMode(command.permissionMode)) {
        throw new OrchestratorError("INVALID_INPUT", "Invalid permissionMode");
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "thread",
        aggregateId: thread.id,
        eventType: "ThreadPermissionModeUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { threadId: thread.id, permissionMode: command.permissionMode },
      });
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
        const pendingFailoverIds = getStateIndex(state).pendingFailoversByThread.get(thread.id);
        if (pendingFailoverIds) {
          for (const suggestionId of orderedCandidateIds(
            state.failoverSuggestions,
            pendingFailoverIds,
          )) {
            const suggestion = state.failoverSuggestions[suggestionId];
            if (
              suggestion &&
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
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "SendPrompt": {
      const submission = command.surfaceSubmission;
      let prompt = command.text;
      if (
        !submission &&
        (typeof command.text !== "string" || (!command.text.trim() && !command.attachments?.length))
      )
        throw new OrchestratorError("INVALID_STATE", "Empty prompt");
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      threadRepository(state, thread);
      assertFolderWriterAvailable(state, thread);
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
      if (submission) {
        if (thread.status === "awaiting_permission" || thread.status === "running")
          throw new OrchestratorError("THREAD_BUSY", "この会話は実行中です");
        const surface = ctx.surface;
        if (
          !isSurfaceSubmission(submission) ||
          !surface ||
          surface.latestRevision !== submission.revision ||
          command.attachments !== undefined
        )
          throw new OrchestratorError("INVALID_STATE", "最新の操作画面を開いてください");
        if (
          surface.untrusted ||
          findLatestTurnForThread(state, thread.id)?.trustLevel === "untrusted" ||
          Object.values(surface.schema.properties).some((field) => field.isSecret)
        )
          throw new OrchestratorError("FORBIDDEN", "未信頼の操作画面は送信できません");
        if (surface.submittedRevision === submission.revision && submission.resubmit !== true)
          throw new OrchestratorError("INVALID_STATE", "この版は送信済みです");
        const valid = validateElicitationResponse(surface.schema, "accept", submission.values);
        if (!valid.ok || !valid.content)
          throw new OrchestratorError("INVALID_STATE", "操作画面の入力値が不正です");
        prompt = formatSurfaceSubmissionPrompt({
          ...submission,
          schema: surface.schema,
          title: surface.title,
          values: valid.content,
        });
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
        const reviewId = thread.routing?.slot === "review" ? thread.routing.reviewOfThreadId : null;
        if (reviewId && thread.requiresDetachedWorktree) {
          const target = state.threads[reviewId];
          const generation = command.reviewGeneration;
          if (
            !target ||
            !generation ||
            ["running", "queued", "awaiting_permission"].includes(target.status) ||
            getOrchestratorStateIndex(state).activeTurnIdsByThread.get(reviewId)?.size ||
            generation.turnId !== (findLatestTurnForThread(state, reviewId)?.id ?? null) ||
            generation.checkpoint !== (target.latestCheckpointRef ?? null)
          )
            throw new OrchestratorError("THREAD_BUSY", "Review target changed before promotion");
        }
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
      const nudgeParent =
        triggerKind === "finish_nudge"
          ? findLatestTurnForThread(state, thread.id)?.backgroundParentId
          : undefined;
      if (nudgeParent && hasActiveBackgroundChild(state, command.projectId))
        throw new OrchestratorError("THREAD_BUSY", "Another background Worker is active");
      if (
        triggerKind === "subscription" &&
        (command.backgroundSources?.length ? command.backgroundSources : [{ causeKey: "" }]).some(
          (source) => backgroundDelay(state, command.projectId, source.causeKey, ctx.now) > 0,
        )
      )
        throw new OrchestratorError("INVALID_STATE", "Background wake budget exhausted");
      const project = state.projects[command.projectId];
      if (thread.role === "coordinator") {
        if (isAutonomousTrigger(triggerKind)) {
          const consecutive = state.autonomousTurnsSinceUserByProject[command.projectId] ?? 0;
          const limit = project?.maxAutonomousTurns ?? DEFAULT_MAX_AUTONOMOUS_TURNS;
          if (
            isAutonomousTurnLimitEnabled(limit) &&
            (state.autonomousPausedByProject[command.projectId] || consecutive >= limit)
          ) {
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
        ...(nudgeParent ? { backgroundParentId: nudgeParent } : {}),
        ...(command.backgroundSources
          ? {
              backgroundSources: command.backgroundSources,
              progressBaseline: progressSnapshot(state, command.projectId),
            }
          : {}),
        // 常設の Coordinator は起動元ごとに判定し、Worker の信頼履歴は維持する。
        trustLevel:
          thread.role === "coordinator"
            ? (command.trustLevel ?? "trusted")
            : command.trustLevel === "untrusted"
              ? "untrusted"
              : resolveThreadTrustLevel(state, command.threadId),
        status: "requested",
        ordinal: getNextTurnOrdinal(state, command.threadId),
        preambleBlobSha256: null,
        startCheckpointRef: null,
        endCheckpointRef: null,
        errorKind: null,
        errorDetail: null,
        ...executionRouteOf(thread),
        startedAt: ctx.now,
        endedAt: null,
      };
      const userMessage: MessageItem = {
        ...(command.attachments?.length ? { attachments: command.attachments } : {}),
        kind: "message",
        id: command.userMessageId,
        threadId: command.threadId,
        turnId: command.turnId,
        role: "user",
        status: "complete",
        text: prompt,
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
          payload: {
            turn,
            ...(submission
              ? {
                  surfaceSubmission: {
                    surfaceId: submission.surfaceId,
                    revision: submission.revision,
                  },
                }
              : { userMessage }),
          },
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
      invalidatePendingVerificationApprovals(
        state,
        ctx,
        command.threadId,
        "new_turn_started",
        events,
      );
      invalidateAffectedIntegrationTrainsForThread(
        state,
        ctx,
        command.threadId,
        "new_turn_started",
        events,
      );
      if (triggerKind === "user") {
        for (const kind of ["repair_exhausted", "question", "adopt"] as const) {
          for (const dec of findPendingDecisionsByThreadAndKind(state, command.threadId, kind)) {
            emitInvalidateDecision(ctx, dec, "superseded", "human_prompt_sent", events);
          }
        }
      }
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
          text: prompt,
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
      const dispatchThread = state.threads[turn.threadId];
      const route: TurnExecutionRoute = command.executionEngine
        ? {
            executionEngine: command.executionEngine,
            executionModel: command.executionModel ?? null,
            executionEffort: command.executionEffort ?? null,
          }
        : dispatchThread
          ? executionRouteOf(dispatchThread)
          : {};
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
          ...route,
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

    case "ResolveReplyModels": {
      const { projectId, threadId, turnId, model } = command;
      if (state.threads[threadId]?.projectId === projectId) {
        for (const messageId of command.messageIds) {
          const msg = state.messages[messageId];
          if (
            !msg ||
            msg.threadId !== threadId ||
            msg.turnId !== turnId ||
            msg.role !== "assistant" ||
            msg.status !== "complete" ||
            msg.model === model
          )
            continue;
          events.push({
            eventId: ctx.nextId(),
            projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: turnId,
            eventType: "MessageModelResolved",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { threadId, turnId, messageId, model },
          });
        }
      }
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
          ...(msg.role === "assistant" && command.model ? { model: command.model } : {}),
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordHtmlArtifact": {
      const { threadId, turnId, projectId, artifactId, title, sha256, byteLength } = command;
      const turn = state.turns[turnId];
      if (!turn || turn.threadId !== threadId || state.threads[threadId]?.projectId !== projectId) {
        throw new OrchestratorError("NOT_FOUND", "HTML の保存先が見つかりません");
      }
      if (turn.status !== "streaming" && turn.status !== "dispatched") {
        throw new OrchestratorError(
          "INVALID_TURN_TRANSITION",
          "実行中のターンにのみ HTML を保存できます",
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turnId,
        eventType: "HtmlArtifactPresented",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          item: {
            kind: command.surfaceId ? "interactive" : "html",
            ...(command.surfaceId
              ? {
                  surfaceId: command.surfaceId,
                  revision: (ctx.surface?.latestRevision ?? 0) + 1,
                  ...(ctx.surface?.submittedRevision
                    ? { submittedRevision: ctx.surface.submittedRevision }
                    : {}),
                }
              : {}),
            id: artifactId,
            projectId,
            threadId,
            turnId,
            ordinal: getNextOrdinal(state, threadId),
            title,
            sha256,
            byteLength,
            untrusted: command.untrusted || turn.trustLevel !== "trusted",
            createdAt: ctx.now,
          },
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
        outputSummary: null,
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

    case "RecordToolCallUpdated": {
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
        eventType: "ToolCallUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          toolCallId: tc.id,
          threadId: tc.threadId,
          turnId: tc.turnId,
          ...(command.toolName !== undefined ? { toolName: command.toolName } : {}),
          ...(command.toolKind !== undefined ? { toolKind: command.toolKind } : {}),
          ...(command.inputSummary !== undefined ? { inputSummary: command.inputSummary } : {}),
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordToolCallCompleted": {
      const tc = state.toolCalls[command.toolCallId];
      if (!tc || tc.turnId !== command.turnId) {
        throw new OrchestratorError("NOT_FOUND", `ToolCall ${command.toolCallId} not found`);
      }
      events.push(makeToolCallCompletedEvent(ctx, command.projectId, tc, command));
      return finalizeDecision(state, events, outboxEffects);
    }

    case "TrashPastArenas": {
      const { projectId, arenaGroupIds: ids } = command;
      if (
        ids !== undefined &&
        (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id))
      )
        throw new OrchestratorError("INVALID_STATE", "Invalid comparison IDs.");

      const arenas = ids
        ? [...new Set(ids)].map((id) => {
            const arena = state.arenas[id];
            if (arena?.projectId !== projectId)
              throw new OrchestratorError("NOT_FOUND", "Comparison not found.");
            if (arena.status !== "adopted" && arena.status !== "discarded")
              throw new OrchestratorError(
                "INVALID_STATE",
                "Finish or discard this comparison first.",
              );
            return arena;
          })
        : Object.values(state.arenas)
            .filter(
              (t) =>
                t.projectId === projectId && (t.status === "adopted" || t.status === "discarded"),
            )
            .sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      for (const arena of arenas) {
        if (isHidden(arena)) continue;
        events.push({
          eventId: ctx.nextId(),
          projectId,
          repoId: null,
          aggregateKind: "arena",
          aggregateId: arena.id,
          eventType: "LibraryItemChanged",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            operation: "trash",
            target: { kind: "arena", arenaGroupId: arena.id },
            name: arena.title,
            library: {
              status: "trashed",
              changedAt: ctx.now,
              version: (arena.library?.version ?? 0) + 1,
            },
          },
        });
      }
      return finalizeDecision(state, events, []);
    }
    case "TrashArchivedWorkers": {
      const { projectId, workerThreadIds: ids } = command;
      if (
        ids !== undefined &&
        (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id))
      )
        throw new OrchestratorError("INVALID_STATE", "Invalid worker IDs.");
      const index = getStateIndex(state);
      const workers = ids
        ? [...new Set(ids)].map((id) => {
            const worker = state.threads[id];
            if (worker?.role !== "worker" || worker.projectId !== projectId)
              throw new OrchestratorError("NOT_FOUND", "Worker not found.");
            if (worker.status !== "archived")
              throw new OrchestratorError("INVALID_STATE", "Archive this worker first.");
            return worker;
          })
        : Object.values(state.threads)
            .filter(
              (t) => t.projectId === projectId && t.role === "worker" && t.status === "archived",
            )
            .sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      for (const worker of workers) {
        if (isHidden(worker)) continue;
        if (isThreadUnfinished(state, index, worker)) {
          if (ids) throw new OrchestratorError("THREAD_BUSY", "Worker is busy.");
          continue;
        }
        events.push({
          eventId: ctx.nextId(),
          projectId,
          repoId: null,
          aggregateKind: "thread",
          aggregateId: worker.id,
          eventType: "LibraryItemChanged",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            operation: "trash",
            target: { kind: "worker", threadId: worker.id },
            name: worker.title,
            library: {
              status: "trashed",
              changedAt: ctx.now,
              version: (worker.library?.version ?? 0) + 1,
            },
          },
        });
      }
      return finalizeDecision(state, events, []);
    }
    case "ArchiveWorkers": {
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of command.threadIds) {
        const id = rawId.trim();
        if (id.length > 0 && !seen.has(id)) {
          seen.add(id);
          uniqueIds.push(id);
        }
      }
      if (uniqueIds.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "ArchiveWorkers requires at least one worker thread ID",
        );
      }

      const activeArenaWorkerIds = new Set<string>();
      for (const arena of Object.values(state.arenas)) {
        if (
          arena.projectId === command.projectId &&
          (arena.status === "running" || arena.status === "ready")
        ) {
          for (const wid of arena.workerThreadIds) {
            activeArenaWorkerIds.add(wid);
          }
        }
      }

      const toArchive: Thread[] = [];
      for (const workerId of uniqueIds) {
        const worker = state.threads[workerId];
        if (!worker || worker.projectId !== command.projectId || worker.role !== "worker") {
          throw new OrchestratorError(
            "NOT_FOUND",
            `Worker thread ${workerId} not found in project ${command.projectId}`,
          );
        }
        if (
          command.taskOutcome !== undefined &&
          (command.taskOutcome !== "merged" ||
            command.trustLevel !== "trusted" ||
            worker.readOnly ||
            uniqueIds.length !== 1)
        ) {
          throw new OrchestratorError(
            "FORBIDDEN",
            "A merged outcome requires one writable Worker and a trusted caller",
          );
        }
        if (worker.status === "archived") {
          continue;
        }
        if (
          worker.status === "running" ||
          worker.status === "awaiting_permission" ||
          worker.status === "queued" ||
          findActiveTurnForThread(state, worker.id) !== undefined
        ) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Cannot archive active worker thread ${worker.id} (${worker.status})`,
          );
        }
        if (hasInflightVerificationForThread(state, worker.id)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Cannot archive worker thread ${worker.id} while verification is in progress`,
          );
        }
        if (activeArenaWorkerIds.has(worker.id)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Cannot archive worker thread ${worker.id} while it belongs to an open Arena`,
          );
        }
        toArchive.push(worker);
      }

      if (toArchive.length === 0) {
        return finalizeDecision(state, events, outboxEffects);
      }

      const archivedIdSet = new Set(toArchive.map((w) => w.id));
      for (const worker of toArchive) {
        events.push(makeThreadStatusEvent(ctx, command.projectId, worker.id, "archived"));

        // Clear archived worker's conflict list immediately
        const ownConflicts = state.conflicts[worker.id] ?? worker.conflictDetails ?? [];
        if (ownConflicts.length > 0 || worker.conflictThreadIds.length > 0) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: worker.repoId ?? null,
            aggregateKind: "thread",
            aggregateId: worker.id,
            eventType: "ConflictsUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { threadId: worker.id, conflicts: [] },
          });
        }

        const adopted = isWorkerThreadAdopted(state, command.projectId, worker);

        // Sync linked Task status (schema supports 'queued'|'in_progress'|'review'|'merged'|'cancelled').
        // リモートの成果とローカルブランチの破棄可否は独立。追加コミットを失わない。
        const merged =
          adopted ||
          command.taskOutcome === "merged" ||
          state.prs[worker.id]?.some((pr) => pr.mergedAt !== undefined);
        const task = findAssignedTask(state, command.projectId, worker.id);
        if (task && task.status !== "merged" && (merged || task.status !== "cancelled")) {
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
                status: merged ? "merged" : "cancelled",
                updatedAt: ctx.now,
              },
            },
          });
        }

        // Supersede pending decisions targeting the archived worker
        for (const dec of Object.values(state.decisions)) {
          if (
            dec.projectId === command.projectId &&
            dec.threadId === worker.id &&
            dec.status === "pending"
          ) {
            emitInvalidateDecision(ctx, dec, "superseded", "worker_archived", events);
          }
        }

        // Queue idempotent worktree cleanup when a managed worktree exists.
        // Preserve unmerged non-readOnly worker Git branches so work is never silently lost.
        const wt = state.worktrees[worker.id];
        const repoId = wt?.repoId ?? (worker.requiresWorktree ? worker.repoId : null);
        if (repoId && (wt !== undefined || worker.requiresWorktree)) {
          const preserveBranch = !adopted && worker.readOnly !== true;
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "REMOVE_WORKTREE",
            idempotencyClass: "idempotent",
            payload: {
              threadId: worker.id,
              repoId,
              force: true,
              preserveBranch,
              ...(!preserveBranch && wt?.branchName ? { branchName: wt.branchName } : {}),
              ...(wt?.worktreePath ? { worktreePath: wt.worktreePath } : {}),
            },
          });
        }
      }

      // Symmetrically strip archived worker IDs from remaining threads' conflict lists
      for (const other of Object.values(state.threads)) {
        if (other.projectId !== command.projectId || archivedIdSet.has(other.id)) {
          continue;
        }
        const existingConflicts = state.conflicts[other.id] ?? other.conflictDetails ?? [];
        const hasConflictRef =
          existingConflicts.some((c) => archivedIdSet.has(c.conflictingThreadId)) ||
          other.conflictThreadIds.some((cid) => archivedIdSet.has(cid));
        if (!hasConflictRef) {
          continue;
        }
        const filtered = existingConflicts.filter((c) => !archivedIdSet.has(c.conflictingThreadId));
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: other.repoId ?? null,
          aggregateKind: "thread",
          aggregateId: other.id,
          eventType: "ConflictsUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { threadId: other.id, conflicts: filtered },
        });
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequestPrivilegedCommand":
    case "ResolvePrivilegedCommand":
    case "StartPrivilegedCommand":
    case "FinishPrivilegedCommand":
    case "CancelPrivilegedCommand":
    case "ExpirePrivilegedCommand":
    case "InterruptPrivilegedCommand":
      return finalizeDecision(state, [privilegedEvent(state, command, ctx)], []);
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
      const escalationReason = parsePermissionEscalationReason(command.escalationReason);
      const permission: Permission = {
        id: command.permissionId,
        threadId: command.threadId,
        turnId: command.turnId,
        engineGeneration: command.engineGeneration,
        acpRequestId: command.acpRequestId,
        ...(command.privileged ? { privileged: true } : {}),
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
        ...(escalationReason ? { escalationReason } : {}),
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
      emitUpsertDecisionEvent(
        ctx,
        buildPermissionDecisionFromAcp(state, ctx, command.projectId, permission),
        events,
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
      const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
      if (pendingPermDec) {
        emitResolveDecisionEvent(
          ctx,
          pendingPermDec,
          command.decision === "approved" ? "approve" : "deny",
          null,
          false,
          events,
        );
      }
      const restoredStatus = deriveRestoredThreadStatusAfterPermission(
        state,
        permission.threadId,
        new Set([permission.id]),
      );
      if (restoredStatus !== null) {
        events.push(
          makeThreadStatusEvent(ctx, command.projectId, permission.threadId, restoredStatus),
        );
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CancelPermission": {
      const permission = state.permissions[command.permissionId];
      if (!permission || state.threads[permission.threadId]?.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", `Permission ${command.permissionId} not found`);
      }
      if (permission.status !== "pending") {
        return finalizeDecision(state, events, outboxEffects);
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: permission.turnId,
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
      const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
      if (pendingPermDec) {
        emitInvalidateDecision(
          ctx,
          pendingPermDec,
          "expired",
          command.reason ?? "permission_cancelled",
          events,
        );
      }
      const restoredStatus = deriveRestoredThreadStatusAfterPermission(
        state,
        permission.threadId,
        new Set([permission.id]),
      );
      if (restoredStatus !== null) {
        events.push(
          makeThreadStatusEvent(ctx, command.projectId, permission.threadId, restoredStatus),
        );
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequestElicitation": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", `Thread ${command.threadId} not found`);
      }
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      if (!isTurnActive(turn.status)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot request elicitation on inactive turn ${turn.id} (${turn.status})`,
        );
      }
      if (state.elicitations[command.elicitationId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Elicitation ${command.elicitationId} already exists`,
        );
      }
      if (!isElicitationAllowedForTurn(thread, turn)) {
        throw new OrchestratorError(
          "FORBIDDEN",
          `Interactive form elicitation is unavailable for ${thread.role} (${thread.origin}, trigger=${turn.triggerKind})`,
        );
      }
      const effectiveTrustLevel: TrustLevel =
        command.trustLevel === "untrusted" ||
        resolveThreadTrustLevel(state, thread.id, turn.id) === "untrusted"
          ? "untrusted"
          : "trusted";
      if (
        effectiveTrustLevel === "untrusted" &&
        (command.hasFreeformField || command.hasSecretField || command.sourceKind === "dialog")
      ) {
        throw new OrchestratorError(
          "FORBIDDEN",
          "Untrusted threads cannot request freeform, secret, or dialog elicitations",
        );
      }
      const subscriptionId =
        command.subscriptionId ??
        (effectiveTrustLevel === "untrusted" ? findTurnSubscriptionId(state, turn.id) : null);
      const elicitation: Elicitation = {
        id: command.elicitationId,
        threadId: command.threadId,
        turnId: command.turnId,
        engineGeneration: command.engineGeneration,
        acpRequestId: command.acpRequestId,
        toolCallId: command.toolCallId ?? null,
        sourceKind: command.sourceKind,
        delivery: command.delivery,
        trustLevel: effectiveTrustLevel,
        ...(subscriptionId ? { subscriptionId } : {}),
        message: command.message,
        requestedSchema: command.requestedSchema,
        hasSecretField: command.hasSecretField,
        hasFreeformField: command.hasFreeformField,
        autoResolutionAt: command.autoResolutionAt ?? null,
        status: "pending",
        deliveryStatus: "pending",
        responseAction: null,
        responseContent: null,
        createdAt: ctx.now,
        resolvedAt: null,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "ElicitationRequested",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { elicitation },
      });
      emitUpsertDecisionEvent(
        ctx,
        buildElicitationDecision(state, ctx, command.projectId, elicitation),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CommitElicitationResolution": {
      const elicitation = state.elicitations[command.elicitationId];
      if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
      }
      if (elicitation.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Elicitation ${elicitation.id} is already ${elicitation.status}`,
        );
      }
      const turn = state.turns[elicitation.turnId];
      if (!turn || !isTurnActive(turn.status)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot resolve elicitation ${elicitation.id} on inactive turn ${elicitation.turnId}`,
        );
      }
      const validated = validateElicitationResponse(
        elicitation.requestedSchema,
        command.action,
        command.redactedContent ?? undefined,
        { skipSecretFieldValues: true },
      );
      if (!validated.ok) {
        throw new OrchestratorError("INVALID_STATE", validated.reason);
      }
      if (
        elicitation.trustLevel === "untrusted" &&
        validated.action === "accept" &&
        (elicitation.hasFreeformField ||
          elicitation.hasSecretField ||
          elicitation.sourceKind === "dialog" ||
          responseContainsFreeformInput(
            elicitation.requestedSchema,
            validated.content ?? undefined,
          ))
      ) {
        throw new OrchestratorError(
          "FORBIDDEN",
          "Freeform, secret, or dialog elicitation answers are forbidden on untrusted threads",
        );
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: elicitation.turnId,
        eventType: "ElicitationResolved",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          elicitationId: elicitation.id,
          threadId: elicitation.threadId,
          turnId: elicitation.turnId,
          action: validated.action,
          responseContent: validated.action === "accept" ? validated.content : null,
          resolvedAt: ctx.now,
        },
      });
      const pendingDec = findPendingDecisionBySourceRef(state, "question", elicitation.id);
      if (pendingDec && pendingDec.reason === "elicitation") {
        if (validated.action === "cancel") {
          emitInvalidateDecision(ctx, pendingDec, "expired", "elicitation_cancelled", events);
        } else {
          emitResolveDecisionEvent(
            ctx,
            pendingDec,
            validated.action === "decline" ? "decline" : "open_thread",
            null,
            false,
            events,
          );
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordElicitationDelivered": {
      const elicitation = state.elicitations[command.elicitationId];
      if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
      }
      if (elicitation.status === "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot mark pending elicitation ${elicitation.id} as delivered`,
        );
      }
      if (elicitation.deliveryStatus !== "delivered") {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: elicitation.turnId,
          eventType: "ElicitationDelivered",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            elicitationId: elicitation.id,
            threadId: elicitation.threadId,
            turnId: elicitation.turnId,
          },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordElicitationDeliveryFailed": {
      const elicitation = state.elicitations[command.elicitationId];
      if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
      }
      if (elicitation.status === "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot mark pending elicitation ${elicitation.id} as delivery failed`,
        );
      }
      const nextDeliveryStatus = command.deliveryStatus ?? "failed";
      if (elicitation.deliveryStatus !== nextDeliveryStatus) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: elicitation.turnId,
          eventType: "ElicitationDeliveryFailed",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            elicitationId: elicitation.id,
            threadId: elicitation.threadId,
            turnId: elicitation.turnId,
            deliveryStatus: nextDeliveryStatus,
          },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CancelElicitation": {
      const elicitation = state.elicitations[command.elicitationId];
      if (!elicitation || state.threads[elicitation.threadId]?.projectId !== command.projectId) {
        throw new OrchestratorError("NOT_FOUND", `Elicitation ${command.elicitationId} not found`);
      }
      if (elicitation.status !== "pending") {
        return finalizeDecision(state, events, outboxEffects);
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: elicitation.turnId,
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
        emitInvalidateDecision(
          ctx,
          pendingDec,
          "expired",
          command.reason ?? "elicitation_cancelled",
          events,
        );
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
      closeRunningToolCallsForTurn(state, ctx, command.projectId, turn.id, "cancelled", events);

      const inflightById = new Map<string, string>();
      for (const entry of command.inflightMessages ?? []) {
        inflightById.set(entry.messageId, entry.text);
      }

      // Promote any streaming messages on this turn to MessageInterrupted
      const stateIndex = getStateIndex(state);
      const streamingMsgIds = stateIndex.streamingMessagesByTurn.get(turn.id);
      if (streamingMsgIds) {
        for (const msgId of orderedCandidateIds(state.messages, streamingMsgIds)) {
          const msg = state.messages[msgId];
          if (msg && msg.turnId === turn.id && msg.status === "streaming") {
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

      // On explicit CancelTurn or live runtime InterruptTurn (non-recovery), cancel pending permissions
      // and elicitations belonging to this turn immediately.
      // (On daemon restart InterruptTurn with reason === "daemon_restarted", Step 5 expires them explicitly.)
      const isRecoveryRestartInterrupt =
        command.type === "InterruptTurn" && command.reason === "daemon_restarted";
      if (!isRecoveryRestartInterrupt) {
        const pendingPermIds = stateIndex.pendingPermissionsByTurn.get(turn.id);
        if (pendingPermIds) {
          for (const permId of orderedCandidateIds(state.permissions, pendingPermIds)) {
            const permission = state.permissions[permId];
            if (permission && permission.turnId === turn.id && permission.status === "pending") {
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
              const pendingPermDec = findPendingDecisionBySourceRef(
                state,
                "permission",
                permission.id,
              );
              if (pendingPermDec) {
                emitInvalidateDecision(
                  ctx,
                  pendingPermDec,
                  "expired",
                  "permission_cancelled",
                  events,
                );
              }
            }
          }
        }
        cancelPendingElicitationsForTurn(
          state,
          ctx,
          command.projectId,
          turn.id,
          command.type === "CancelTurn" ? "turn_cancelled" : "turn_interrupted",
          events,
        );
      }

      const isExplicitCancel = command.type === "CancelTurn";
      const preservePendingHandover =
        command.type === "InterruptTurn" && command.preservePendingHandover === true;
      const reason = isExplicitCancel ? (command.reason ?? "cancelled_by_user") : command.reason;

      const currentThreadStatus = state.threads[turn.threadId]?.status;
      const nextThreadStatus: ThreadStatus =
        currentThreadStatus === "archived" ? "archived" : "idle";
      const progress =
        turn.backgroundSources && reason !== "interrupted_by_user_message"
          ? {
              madeProgress: recordBackgroundProgress(
                state,
                ctx,
                events,
                turn,
                command.projectId,
                "interrupted",
              ),
            }
          : {};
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
          ...progress,
          turnId: turn.id,
          threadId: turn.threadId,
          reason,
          endedAt: ctx.now,
          ...(isExplicitCancel ? { clearPendingHandover: true } : {}),
        },
      });
      if (nextThreadStatus !== "archived") {
        const preTrailingCount = events.length;
        const postInterruptState = applyEventsToState(state, events);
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
          const interruptedThread = state.threads[turn.threadId];
          if (
            interruptedThread?.planId &&
            interruptedThread.planNodeId &&
            reason !== "superseded_by_reverification"
          ) {
            const pNode = findPlanNode(
              state,
              interruptedThread.planId,
              interruptedThread.planNodeId,
            );
            if (pNode && (pNode.status === "running" || pNode.status === "verifying")) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: pNode.repoId,
                aggregateKind: "plan",
                aggregateId: interruptedThread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: interruptedThread.planId,
                  node: { ...pNode, status: "blocked" },
                  planStatus: "blocked",
                },
              });
              if (
                findPendingDecisionsByThreadAndKind(state, interruptedThread.id, "repair_exhausted")
                  .length === 0
              ) {
                emitUpsertDecisionEvent(
                  ctx,
                  buildRepairExhaustedDecision(
                    state,
                    ctx,
                    interruptedThread,
                    null,
                    "turn_interrupted",
                    turn.trustLevel,
                  ),
                  events,
                );
              }
            }
          }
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
        const afterCancelState = applyEventsToState(
          postInterruptState,
          events.slice(preTrailingCount),
        );
        return {
          events,
          outboxEffects,
          nextState: launchReadyPlansForProject(
            afterCancelState,
            ctx,
            command.projectId,
            events,
            outboxEffects,
          ),
        };
      }
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        turn.threadId,
        nextThreadStatus,
        events,
        turn.id,
      );
      const nextCancelState = launchReadyPlansForProject(
        applyEventsToState(state, events),
        ctx,
        command.projectId,
        events,
        outboxEffects,
      );
      return { events, outboxEffects, nextState: nextCancelState };
    }

    case "RecordTurnUsage": {
      const { turnId, threadId, projectId, reportedTokens } = command;
      const turn = state.turns[turnId];
      if (
        !turn ||
        turn.threadId !== threadId ||
        state.threads[threadId]?.projectId !== projectId ||
        !Number.isSafeInteger(reportedTokens) ||
        reportedTokens < 0
      )
        throw new OrchestratorError("INVALID_STATE", "Invalid turn usage");
      if (turn.reportedTokens === undefined)
        events.push({
          eventType: "TurnUsageRecorded",
          eventId: ctx.nextId(),
          eventVersion: 1,
          aggregateKind: "turn",
          aggregateId: turnId,
          projectId,
          repoId: null,
          createdAt: ctx.now,
          commandId: ctx.commandId,
          payload: { turnId, threadId, attention: { reportedTokens } },
        });
      return finalizeDecision(state, events, outboxEffects);
    }
    case "DeclareTurnDisposition":
    case "RecordBackgroundTurnFeedback": {
      const { projectId, threadId, turnId } = command;
      const thread = state.threads[threadId],
        turn = state.turns[turnId];
      if (
        !thread ||
        thread.projectId !== projectId ||
        turn?.threadId !== threadId ||
        thread.role !== "coordinator" ||
        turn.triggerKind === "user"
      )
        throw new OrchestratorError("INVALID_STATE", "Requires a background Coordinator turn");
      const declaring = command.type === "DeclareTurnDisposition";
      if (declaring ? !isTurnActive(turn.status) : turn.disposition !== "silent")
        throw new OrchestratorError("INVALID_STATE", "Invalid background turn status");
      if (!declaring && turn.feedbackRecorded)
        return finalizeDecision(state, events, outboxEffects);
      events.push({
        eventId: ctx.nextId(),
        projectId,
        repoId: null,
        aggregateKind: "turn",
        aggregateId: turnId,
        eventType: declaring ? "TurnDispositionDeclared" : "BackgroundTurnFeedbackRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId,
          turnId,
          attention: declaring
            ? {
                declaredDisposition: command.outcome,
                dispositionHeadline: command.headline ?? null,
                dispositionReason: command.reasonCode ?? null,
              }
            : {
                feedbackRecorded: true,
                feedbackAfterDecisionId: lastFeedbackChoice(state, projectId)?.id ?? null,
              },
        },
      });
      if (!declaring) {
        const after = lastFeedbackChoice(state, projectId)?.id;
        const recent = Object.values(state.turns)
          .filter(
            (t) => t.triggerKind !== "user" && state.threads[t.threadId]?.projectId === projectId,
          )
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, 50);
        if (
          recent.some((t) => t.id === turnId) &&
          recent.filter(
            (t) => t.feedbackRecorded && (t.feedbackAfterDecisionId ?? undefined) === after,
          ).length === 1
        )
          backgroundQuestion(
            state,
            ctx,
            events,
            projectId,
            "background-feedback",
            "最近の確認で通知の希望が2件ありました。このプロジェクトの静かな確認を briefing に切り替えますか？",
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
      closeRunningToolCallsForTurn(state, ctx, command.projectId, turn.id, "cancelled", events);
      cancelPendingElicitationsForTurn(
        state,
        ctx,
        command.projectId,
        turn.id,
        "turn_completed",
        events,
      );
      const thread = state.threads[turn.threadId];
      if (
        thread?.role === "coordinator" ||
        (thread?.role === "worker" && thread.status === "blocked")
      )
        escalateDeliveredBlocks(state, ctx, events, thread, turn.id);
      const madeProgress = recordBackgroundProgress(
        state,
        ctx,
        events,
        turn,
        command.projectId,
        "completed",
        command.checkpointChanged ??
          (!!command.endCheckpointRef && command.endCheckpointRef !== turn.startCheckpointRef),
      );
      const resolvedRepoId = turnRepositoryId(state, command);
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: resolvedRepoId,
        aggregateKind: "turn",
        aggregateId: turn.id,
        eventType: "TurnCompleted",
        eventVersion: 2,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          ...(turn.backgroundSources ? { madeProgress } : {}),
          ...(command.reportedTokens !== undefined
            ? { reportedTokens: command.reportedTokens }
            : {}),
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
      const repoSpec = getRepoVerificationSpec(state, thread?.repoId ?? resolvedRepoId);
      const shouldVerify =
        !handedOver &&
        thread?.role === "worker" &&
        !thread.readOnly &&
        repoSpec !== undefined &&
        (thread.pendingVerificationTurnId === turn.id ||
          (thread.status !== "needs_input" &&
            thread.status !== "blocked" &&
            turn.triggerKind !== "finish_nudge"));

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
        if (shouldVerify && thread && repoSpec) {
          const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
          if (!command.endCheckpointRef) {
            const unresolvedConflicts = command.unresolvedMergeConflicts ?? [];
            const hasUnresolvedConflicts = unresolvedConflicts.length > 0;
            const haltReason = hasUnresolvedConflicts
              ? "merge_conflict_unresolved"
              : "checkpoint_unavailable";
            const haltDec = buildRepairExhaustedDecision(
              state,
              ctx,
              thread,
              null,
              haltReason,
              turn.trustLevel,
            );
            const enrichedHaltDec = hasUnresolvedConflicts
              ? {
                  ...haltDec,
                  evidence: {
                    summary: `Unresolved merge conflict markers in: ${unresolvedConflicts.join(", ")}`,
                  },
                }
              : haltDec;
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: repoSpec.repoId,
              aggregateKind: "verification",
              aggregateId: thread.id,
              eventType: "RepairLoopHalted",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                threadId: thread.id,
                verificationRunId: null,
                reason: haltReason,
                attemptsUsed: resolveThreadEvidenceFields(thread).repairAttemptsSinceUser,
                decisionId: enrichedHaltDec.id,
              },
            });
            emitUpsertDecisionEvent(ctx, enrichedHaltDec, events);
            if (planNode && thread.planId) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNode.repoId,
                aggregateKind: "plan",
                aggregateId: thread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: thread.planId,
                  node: { ...planNode, status: "blocked" },
                  planStatus: "blocked",
                },
              });
            }
          } else {
            const requestedScope: VerificationRequestedScope =
              planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
            const planVerificationExtras = resolvePlanVerificationPayloadExtras(
              state,
              thread,
              planNode,
            );
            const runId = ctx.nextId();
            const run = buildQueuedVerificationRun({
              id: runId,
              projectId: command.projectId,
              repoId: repoSpec.repoId,
              threadId: thread.id,
              turnId: turn.id,
              checkpointRef: command.endCheckpointRef,
              specHash: repoSpec.specHash,
              requestedScope,
              baseTarget: "local",
              ...(planVerificationExtras.proofMode !== undefined
                ? { proofMode: planVerificationExtras.proofMode }
                : {}),
              ...(planVerificationExtras.reproCommandIds !== undefined
                ? { reproCommandIds: planVerificationExtras.reproCommandIds }
                : {}),
              startedAt: ctx.now,
            });
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: repoSpec.repoId,
              aggregateKind: "verification",
              aggregateId: runId,
              eventType: "VerificationQueued",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { run },
            });
            outboxEffects.push({
              id: ctx.nextId(),
              projectId: command.projectId,
              effectType: "RUN_VERIFICATION",
              idempotencyClass: "at-most-once",
              payload: {
                runId,
                repoId: repoSpec.repoId,
                threadId: thread.id,
                turnId: turn.id,
                checkpointRef: command.endCheckpointRef,
                specHash: repoSpec.specHash,
                requestedScope,
                baseTarget: "local",
                ...planVerificationExtras,
              },
            });
            if (planNode && thread.planId) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNode.repoId,
                aggregateKind: "plan",
                aggregateId: thread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: thread.planId,
                  node: { ...planNode, status: "verifying" },
                },
              });
            }
          }
        } else {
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
      }
      if (thread?.role === "coordinator" && isAutonomousTrigger(turn.triggerKind)) {
        const project = state.projects[command.projectId];
        const limit = project?.maxAutonomousTurns ?? DEFAULT_MAX_AUTONOMOUS_TURNS;
        const consecutive = state.autonomousTurnsSinceUserByProject[command.projectId] ?? 0;
        if (
          isAutonomousTurnLimitEnabled(limit) &&
          consecutive >= limit &&
          !state.autonomousPausedByProject[command.projectId]
        ) {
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
      const afterCompleteState = launchReadyPlansForProject(
        applyEventsToState(state, events),
        ctx,
        command.projectId,
        events,
        outboxEffects,
      );
      return { events, outboxEffects, nextState: afterCompleteState };
    }

    case "FailTurn": {
      const turn = state.turns[command.turnId];
      if (!turn || turn.threadId !== command.threadId) {
        throw new OrchestratorError("NOT_FOUND", `Turn ${command.turnId} not found`);
      }
      assertTurnTransition(turn, "failed");
      closeRunningToolCallsForTurn(state, ctx, command.projectId, turn.id, "failed", events);
      const failInflightById = new Map<string, string>();
      for (const entry of command.inflightMessages ?? []) {
        failInflightById.set(entry.messageId, entry.text);
      }
      const failStateIndex = getStateIndex(state);
      const failStreamingMsgIds = failStateIndex.streamingMessagesByTurn.get(turn.id);
      if (failStreamingMsgIds) {
        for (const msgId of orderedCandidateIds(state.messages, failStreamingMsgIds)) {
          const msg = state.messages[msgId];
          if (msg && msg.turnId === turn.id && msg.status === "streaming") {
            const promotedText = failInflightById.get(msg.id) ?? msg.text;
            failInflightById.delete(msg.id);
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
      }
      const pendingFailPermIds = failStateIndex.pendingPermissionsByTurn.get(turn.id);
      if (pendingFailPermIds) {
        for (const permId of orderedCandidateIds(state.permissions, pendingFailPermIds)) {
          const permission = state.permissions[permId];
          if (permission && permission.turnId === turn.id && permission.status === "pending") {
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
            const pendingPermDec = findPendingDecisionBySourceRef(
              state,
              "permission",
              permission.id,
            );
            if (pendingPermDec) {
              emitInvalidateDecision(
                ctx,
                pendingPermDec,
                "expired",
                "permission_cancelled",
                events,
              );
            }
          }
        }
      }
      cancelPendingElicitationsForTurn(
        state,
        ctx,
        command.projectId,
        turn.id,
        "turn_failed",
        events,
      );
      const currentThreadStatus = state.threads[turn.threadId]?.status;
      const nextThreadStatus: ThreadStatus =
        currentThreadStatus === "archived" ? "archived" : "failed";
      const progress = turn.backgroundSources
        ? {
            madeProgress: recordBackgroundProgress(
              state,
              ctx,
              events,
              turn,
              command.projectId,
              "failed",
              command.checkpointChanged === true,
            ),
          }
        : {};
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
          ...progress,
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
          const failedThread = state.threads[turn.threadId];
          if (failedThread?.planId && failedThread.planNodeId) {
            const pNode = findPlanNode(state, failedThread.planId, failedThread.planNodeId);
            if (pNode && (pNode.status === "running" || pNode.status === "verifying")) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: pNode.repoId,
                aggregateKind: "plan",
                aggregateId: failedThread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: failedThread.planId,
                  node: { ...pNode, status: "blocked" },
                  planStatus: "blocked",
                },
              });
              emitUpsertDecisionEvent(
                ctx,
                buildRepairExhaustedDecision(
                  state,
                  ctx,
                  failedThread,
                  null,
                  "turn_failed",
                  turn.trustLevel,
                ),
                events,
              );
            }
          }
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
      const afterFailState = launchReadyPlansForProject(
        applyEventsToState(state, events),
        ctx,
        command.projectId,
        events,
        outboxEffects,
      );
      return { events, outboxEffects, nextState: afterFailState };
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
      const expiredElicitationIds = new Set<string>();
      for (const elicitationId of command.elicitationIds ?? []) {
        const elicitation = state.elicitations[elicitationId];
        if (elicitation?.status !== "pending") {
          continue;
        }
        expiredElicitationIds.add(elicitation.id);
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "turn",
          aggregateId: elicitation.turnId,
          eventType: "ElicitationExpired",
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
      }
      for (const elicitationId of command.unconfirmedElicitationIds ?? []) {
        const elicitation = state.elicitations[elicitationId];
        if (
          elicitation &&
          (elicitation.status === "accepted" ||
            elicitation.status === "declined" ||
            (elicitation.status === "cancelled" && elicitation.responseAction === "cancel")) &&
          elicitation.deliveryStatus === "pending"
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: null,
            aggregateKind: "turn",
            aggregateId: elicitation.turnId,
            eventType: "ElicitationDeliveryFailed",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              elicitationId: elicitation.id,
              threadId: elicitation.threadId,
              turnId: elicitation.turnId,
              deliveryStatus: "unconfirmed",
            },
          });
        }
      }
      const expireReason = command.reason ?? "daemon_restart";
      const invalidatedDecisionIds = new Set<string>();
      for (const decisionId of command.decisionIds ?? []) {
        const dec = state.decisions[decisionId];
        if (
          dec &&
          dec.status === "pending" &&
          (dec.kind === "permission" || (dec.kind === "question" && dec.reason === "elicitation"))
        ) {
          invalidatedDecisionIds.add(dec.id);
          emitInvalidateDecision(ctx, dec, "expired", expireReason, events);
        }
      }
      for (const permId of expiredIds) {
        const dec = findPendingDecisionBySourceRef(state, "permission", permId);
        if (dec && !invalidatedDecisionIds.has(dec.id)) {
          invalidatedDecisionIds.add(dec.id);
          emitInvalidateDecision(ctx, dec, "expired", expireReason, events);
        }
      }
      for (const elicitId of expiredElicitationIds) {
        const dec = findPendingDecisionBySourceRef(state, "question", elicitId);
        if (dec && dec.reason === "elicitation" && !invalidatedDecisionIds.has(dec.id)) {
          invalidatedDecisionIds.add(dec.id);
          emitInvalidateDecision(ctx, dec, "expired", expireReason, events);
        }
      }
      for (const threadId of affectedThreadIds) {
        const restoredStatus = deriveRestoredThreadStatusAfterPermission(
          state,
          threadId,
          expiredIds,
        );
        if (restoredStatus !== null) {
          events.push(makeThreadStatusEvent(ctx, command.projectId, threadId, restoredStatus));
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
      if (
        command.reviewTargetTreeHash &&
        thread.routing?.slot === "review" &&
        thread.routing.reviewOfThreadId
      ) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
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
              reviewTargetSha: command.worktree.baseCommit,
              reviewTargetTreeHash: command.reviewTargetTreeHash,
              reviewTargetTurnId: command.reviewTargetTurnId ?? null,
            },
          },
        });
      }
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
      const decResolution = command.decisionResolution;
      for (const pendingAdopt of findPendingDecisionsByThreadAndKind(
        state,
        command.pr.threadId,
        "adopt",
      )) {
        if (decResolution && pendingAdopt.id === decResolution.decisionId) {
          emitResolveDecisionEvent(
            ctx,
            pendingAdopt,
            decResolution.optionId,
            decResolution.responseNote?.trim() || null,
            decResolution.recordToDecisionsDoc === true,
            events,
          );
          continue;
        }
        const prOption = pendingAdopt.options.find(
          (opt) =>
            opt.action === "pr" ||
            opt.action === "create_pr" ||
            opt.id === "pr" ||
            opt.id === "create_pr",
        );
        emitResolveDecisionEvent(ctx, pendingAdopt, prOption?.id ?? "pr", null, false, events);
      }
      const assignedTask = findAssignedTask(state, command.projectId, command.pr.threadId);
      if (assignedTask && assignedTask.status !== "merged" && assignedTask.status !== "cancelled") {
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
            task: { ...assignedTask, status: "review", updatedAt: ctx.now },
          },
        });
      }
      emitAdoptedRoutingOutcomes(state, ctx, command.projectId, [command.pr.threadId], events);
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ProposeContextCuration":
    case "ReviewContextCuration":
    case "RevertContextCuration": {
      const { projectId } = command;
      if (!state.projects[projectId]) throw new OrchestratorError("NOT_FOUND", "Project not found");
      const shared = getSharedContext(state, projectId);
      const proposals = shared.curationProposals ?? [];
      const arch = shared.docs.architecture;
      const archVersion = arch?.version ?? 0;
      const sections = new Map((arch?.sections ?? []).map((s) => [s.sectionId, s]));
      const snapshotSections = (upserts: readonly SharedContextSection[]) =>
        upserts.map(({ sectionId }) => ({ sectionId, previous: sections.get(sectionId) ?? null }));
      const base = {
        projectId,
        repoId: null,
        aggregateKind: "context",
        aggregateId: projectId,
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
      } as const;
      const emitProposal = (proposal: SharedContextCurationProposal) => {
        events.push({
          ...base,
          eventId: ctx.nextId(),
          eventType: "SharedContextCurationProposalUpserted",
          payload: { proposal },
        });
      };
      const byId = new Map(shared.entries.map((e) => [e.id, e]));
      function requireActive(id: string) {
        const entry = byId.get(id);
        if (!entry || entry.status === "retired")
          throw new OrchestratorError(
            "VERSION_CONFLICT",
            `Entry missing or already retired: ${id}`,
          );
        return entry;
      }
      if (command.type === "ProposeContextCuration") {
        const { proposalId, summary, sectionUpserts, entryRetirements, proposerThreadId } = command;
        if (proposals.some((p) => p.id === proposalId))
          throw new OrchestratorError("ALREADY_EXISTS", "Curation proposal ID already exists");
        if (
          command.expectedArchVersion !== undefined &&
          command.expectedArchVersion !== archVersion
        )
          throw new OrchestratorError("VERSION_CONFLICT", "Architecture version conflict", {
            currentVersion: archVersion,
            currentDoc: arch ?? { projectId, docName: "architecture", version: 0, sections: [] },
          });
        if (
          !summary.trim() ||
          !(sectionUpserts.length + entryRetirements.length) ||
          new Set(sectionUpserts.map((s) => s.sectionId)).size !== sectionUpserts.length ||
          new Set(entryRetirements.map((r) => r.entryId)).size !== entryRetirements.length ||
          sectionUpserts.some((s) => !s.sectionId.trim() || !s.heading.trim() || !s.body.trim()) ||
          entryRetirements.some(
            (r) => !["absorbed", "superseded", "implemented", "obsolete"].includes(r.reason),
          )
        )
          throw new OrchestratorError("INVALID_STATE", "Invalid or duplicate curation operations");
        for (const r of entryRetirements) requireActive(r.entryId);
        for (const prior of proposals) {
          if (prior.status === "pending")
            emitProposal({ ...prior, status: "rejected", resolvedAt: ctx.now });
        }
        emitProposal({
          id: proposalId,
          projectId,
          proposerThreadId,
          baseVersion: shared.overallVersion,
          expectedArchVersion: archVersion,
          expectedSections: snapshotSections(sectionUpserts),
          summary,
          sectionUpserts,
          entryRetirements,
          status: "pending",
          createdAt: ctx.now,
        });
        return finalizeDecision(state, events, outboxEffects);
      }
      const overallVersion = shared.overallVersion + 1;
      let proposal: SharedContextCurationProposal;
      let record: SharedContextCurationRecord;
      let entries: SharedContextEntry[];
      if (command.type === "ReviewContextCuration") {
        const pending = proposals.find(
          (p) => p.id === command.proposalId && p.status === "pending",
        );
        if (!pending)
          throw new OrchestratorError("VERSION_CONFLICT", "Curation is no longer pending");
        if (command.decision === "reject") {
          emitProposal({ ...pending, status: "rejected", resolvedAt: ctx.now });
          return finalizeDecision(state, events, outboxEffects);
        }
        const conflict =
          pending.expectedSections?.some(({ sectionId, previous }) => {
            const current = sections.get(sectionId);
            return previous === null
              ? current !== undefined
              : !current ||
                  current.heading !== previous.heading ||
                  current.body !== previous.body ||
                  current.curationId !== previous.curationId;
          }) ??
          (pending.sectionUpserts.length > 0 && pending.expectedArchVersion !== archVersion);
        if (conflict)
          throw new OrchestratorError("VERSION_CONFLICT", "Architecture changed since proposal");
        const id = ctx.nextId();
        proposal = { ...pending, status: "accepted", resolvedAt: ctx.now, appliedCurationId: id };
        const previousEntries = pending.entryRetirements.map((r) => requireActive(r.entryId));
        record = {
          id,
          proposalId: pending.id,
          createdAt: ctx.now,
          overallVersion,
          summary: pending.summary,
          revertedAtVersion: null,
          inverseOps: {
            previousSections: snapshotSections(pending.sectionUpserts),
            previousEntries,
          },
        };
        for (const s of pending.sectionUpserts) sections.set(s.sectionId, { ...s, curationId: id });
        entries = pending.entryRetirements.map((r) => ({
          ...requireActive(r.entryId),
          status: "retired",
          retiredReason: r.reason,
          absorbedInto: r.absorbedInto ?? null,
          retiredAtVersion: overallVersion,
        }));
      } else {
        const latest = shared.latestAppliedCuration;
        const applied = proposals.find((p) => p.appliedCurationId === command.curationId);
        if (
          !applied ||
          !latest ||
          latest.id !== command.curationId ||
          latest.revertedAtVersion !== null
        )
          throw new OrchestratorError("VERSION_CONFLICT", "Curation is no longer reversible");
        proposal = applied;
        record = { ...latest, revertedAtVersion: overallVersion };
        for (const s of applied.sectionUpserts) {
          const current = sections.get(s.sectionId);
          if (
            current?.curationId !== latest.id ||
            current.heading !== s.heading ||
            current.body !== s.body
          )
            throw new OrchestratorError(
              "VERSION_CONFLICT",
              `Architecture section changed since curation: ${s.sectionId}`,
            );
        }
        for (const { sectionId, previous } of latest.inverseOps.previousSections) {
          if (previous) sections.set(sectionId, previous);
          else sections.delete(sectionId);
        }
        entries = latest.inverseOps.previousEntries.map((e) => {
          if (byId.get(e.id)?.retiredAtVersion !== latest.overallVersion)
            throw new OrchestratorError("VERSION_CONFLICT", "Retirement changed since curation");
          return {
            ...e,
            status: "active",
            retiredReason: null,
            absorbedInto: null,
            retiredAtVersion: null,
          };
        });
      }
      const architecture: SharedContextDoc | null = proposal.sectionUpserts.length
        ? {
            projectId,
            docName: "architecture",
            version: archVersion + 1,
            sections: [...sections.values()],
            updatedAt: ctx.now,
          }
        : null;
      const payload = { proposal, record, architecture, entries, overallVersion };
      const eventId = ctx.nextId();
      events.push(
        command.type === "ReviewContextCuration"
          ? { ...base, eventId, eventType: "SharedContextCurated", payload }
          : { ...base, eventId, eventType: "SharedContextCurationReverted", payload },
      );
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
      const proposalTrust =
        command.trustLevel === "untrusted"
          ? "untrusted"
          : resolveThreadTrustLevel(state, command.workerThreadId);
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
      emitUpsertDecisionEvent(
        ctx,
        {
          id: `decision:ctx:${proposal.id}`,
          projectId: command.projectId,
          threadId: command.workerThreadId,
          kind: "context_proposal",
          status: "pending",
          trustLevel: proposalTrust,
          sourceRefId: proposal.id,
          riskLevel: "low",
          reason: "shared_context_proposal",
          question: `Accept context proposal "${proposal.title}" into ${proposal.targetDoc}?`,
          options: [
            { id: "accept", label: "Accept", riskLevel: "low", action: "accept" },
            { id: "reject", label: "Reject", riskLevel: "low", action: "reject" },
          ],
          recommendedOptionId: "accept",
          evidence: { summary: proposal.body.slice(0, 200) },
          blockingScope: buildBlockingScope(state, command.projectId, []),
          defaultOnIdle: "hold_blocked_continue_others",
          chosenOptionId: null,
          responseNote: null,
          createdAt: ctx.now,
          resolvedAt: null,
        },
        events,
      );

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
          trustLevel: proposalTrust,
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
      const pendingCtxDec = findPendingDecisionBySourceRef(state, "context_proposal", proposal.id);
      if (command.decision === "accept" && (command.reviewerRole ?? "user") !== "user") {
        // 提案時の信頼度と、その後の Worker の履歴の両方を確認する。
        if (
          pendingCtxDec?.trustLevel === "untrusted" ||
          resolveThreadTrustLevel(state, proposal.workerThreadId) === "untrusted"
        ) {
          throw new OrchestratorError(
            "FORBIDDEN",
            "Proposals from untrusted workers require human acceptance in the UI",
          );
        }
        if (proposal.targetDoc === "architecture") {
          throw new OrchestratorError(
            "FORBIDDEN",
            "Architecture proposals require human acceptance in the UI",
          );
        }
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
      if (pendingCtxDec) {
        emitResolveDecisionEvent(
          ctx,
          pendingCtxDec,
          command.decision === "accept" ? "accept" : "reject",
          null,
          false,
          events,
        );
      }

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
      const consecutive = state.autonomousTurnsSinceUserByProject[project.id] ?? 0;
      if (
        !isAutonomousTurnLimitEnabled(project.maxAutonomousTurns) ||
        consecutive < project.maxAutonomousTurns ||
        state.autonomousPausedByProject[project.id]
      ) {
        return finalizeDecision(state, events, outboxEffects);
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
          consecutiveTurns: consecutive,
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
        if (
          effectiveRouting.reviewTargetSha &&
          (!targetThread ||
            ["running", "queued", "awaiting_permission"].includes(targetThread.status) ||
            getOrchestratorStateIndex(state).activeTurnIdsByThread.get(targetThread.id)?.size)
        )
          throw new OrchestratorError("INVALID_STATE", "Review target is no longer idle");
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
      const backgroundParentId =
        coordTurn?.triggerKind === "subscription" ? coordTurn.id : undefined;
      if (backgroundParentId && hasActiveBackgroundChild(state, command.projectId))
        throw new OrchestratorError(
          "INVALID_STATE",
          "Only one background Worker can run at a time",
        );
      const effectiveTrustLevel =
        command.trustLevel === "untrusted" || coordTurn?.trustLevel === "untrusted"
          ? "untrusted"
          : "trusted";

      const runningCount = countRunningWorkers(state, command.projectId);
      const repo = selectRepository(state, command.projectId, command.repoId);
      const readOnly =
        command.readOnly === true ||
        effectiveRouting?.slot === "review" ||
        effectiveRouting?.slot === "explore";
      const ids = command.additionalWriteRepoIds ?? [];
      if (
        !Array.isArray(ids) ||
        (readOnly && ids.length > 0) ||
        ids.some(
          (id) =>
            typeof id !== "string" ||
            state.repositories[id]?.projectId !== command.projectId ||
            state.repositories[id]?.kind !== "folder",
        )
      )
        throw new OrchestratorError(
          "INVALID_INPUT",
          "Additional write targets must be attached local folders for a writable Worker",
        );
      const additionalWriteRepoIds = [...new Set(ids)].filter((id) => id !== repo?.id).sort();
      const folderBusy = !readOnly && !!repo && hasActiveWriterOnFolder(state, repo.id);
      const isAtCapacity = runningCount >= project.maxConcurrentWorkers || folderBusy;
      if (backgroundParentId && isAtCapacity)
        throw new OrchestratorError("INVALID_STATE", "Background Worker capacity exhausted");
      // 承認待ち同士で相互に待ち続けないよう、信頼されていない重複要求には明示的に応答する。
      if (effectiveTrustLevel === "untrusted" && folderBusy)
        throw new OrchestratorError(
          "THREAD_BUSY",
          "Another worker is currently editing this local folder. Wait for it to finish before starting another edit turn.",
        );
      const workerStatus: ThreadStatus =
        effectiveTrustLevel === "untrusted"
          ? "awaiting_permission"
          : isAtCapacity
            ? "queued"
            : "running";

      const workerThread: Thread = {
        id: command.workerThreadId,
        ...(additionalWriteRepoIds.length ? { additionalWriteRepoIds } : {}),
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
        ...(repo && repo.kind !== "folder" ? { requiresWorktree: true } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(repo?.kind !== "folder" && command.requiresDetachedWorktree
          ? { requiresDetachedWorktree: true }
          : {}),
        ...(effectiveRouting ? { routing: effectiveRouting } : {}),
        remindAt: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: null,
        conflictThreadIds: [],
        repairAttemptsSinceUser: 0,
        pendingVerificationTurnId: null,
        planId: null,
        planNodeId: null,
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
          escalationReason: { code: "untrusted_turn" },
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
        emitUpsertDecisionEvent(
          ctx,
          buildPermissionDecisionFromAcp(state, ctx, command.projectId, permission),
          events,
        );
      } else {
        if (repo && repo.kind !== "folder") {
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
              ...(effectiveRouting?.reviewTargetSha
                ? { fromCommit: effectiveRouting.reviewTargetSha }
                : {}),
            },
          });
        }

        if (!isAtCapacity) {
          const initialTurn: Turn = {
            id: command.initialTurnId,
            ...(backgroundParentId ? { backgroundParentId } : {}),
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
            ...executionRouteOf(workerThread),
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
      const nextState: OrchestratorState = {
        ...decided.nextState,
        spawnDedupKeys: recordSpawnDedupKeyBounded(decided.nextState, dedupKey, {
          workerThreadId: workerThread.id,
          taskId: task.id,
          status: workerStatus,
          permissionId,
        }),
      };
      const decidedIdx = stateIndexCache.get(decided.nextState);
      if (decidedIdx) {
        stateIndexCache.set(nextState, decidedIdx);
      }
      return {
        ...decided,
        nextState,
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
      const activeTurn = findActiveTurnForThread(state, worker.id);
      const effectiveTurnId = command.turnId ?? activeTurn?.id ?? null;
      const repoSpec = getRepoVerificationSpec(state, worker.repoId);
      const deferForVerification =
        command.status === "done" && !worker.readOnly && repoSpec !== undefined;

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
            turnId: effectiveTurnId,
            status: command.status,
            summary: command.summary,
            nextSteps: command.nextSteps ?? null,
            revision: nextRevision,
          },
        },
        makeThreadStatusEvent(ctx, command.projectId, worker.id, nextThreadStatus),
      );

      // Transition assigned task to "review" when worker reports done (unless VerificationSpec defers adoption)
      const assignedTask = findAssignedTask(state, command.projectId, worker.id);
      if (
        !deferForVerification &&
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

      if (command.status === "needs_input") {
        const questionText = (command.nextSteps?.trim() || command.summary).slice(0, 240);
        emitWorkerQuestion(
          state,
          ctx,
          events,
          worker,
          resolveThreadTrustLevel(state, worker.id, effectiveTurnId),
          command.summary,
          questionText,
        );
      }

      // Enqueue pointer notification into Coordinator's durable inbox (defer when VerificationSpec active)
      const coord = findPrimaryCoordinatorThread(state, command.projectId);
      if (coord && !deferForVerification) {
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
        const scopeLabel = worker.repoId ?? "unverifiable: non-git workspace";
        const inboxItem: CoordinatorInboxItem = {
          id: command.inboxItemId ?? ctx.nextId(),
          projectId: command.projectId,
          threadId: coord.id,
          kind: inboxKind,
          refId: worker.id,
          refRev: nextRevision,
          wakes: !isBtw,
          trustLevel: resolveThreadTrustLevel(state, worker.id, effectiveTurnId),
          status: "pending",
          deliveredTurnId: null,
          createdSeq: 0,
          summary: `[${command.status}] ${worker.title} (${scopeLabel}): ${command.summary}`,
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
      if (!deferForVerification) {
        maybeEmitArenaReadyEvent(
          state,
          ctx,
          command.projectId,
          worker.id,
          nextThreadStatus,
          events,
        );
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

    case "StartTriage": {
      const { projectId, turnId, threadId, itemIds } = command;
      const project = state.projects[projectId],
        coord = state.threads[threadId];
      const id = `triage:${projectId}`;
      if (
        !project ||
        coord?.role !== "coordinator" ||
        coord.projectId !== projectId ||
        !itemIds.length ||
        itemIds.length > 8 ||
        new Set(itemIds).size !== itemIds.length ||
        (state.threads[id] !== undefined &&
          (state.threads[id]?.projectId !== projectId ||
            state.threads[id]?.role !== "chat" ||
            !state.threads[id]?.readOnly ||
            !isHidden(state.threads[id]))) ||
        state.turns[turnId] ||
        findActiveTurnForThread(state, threadId) ||
        (isAutonomousTurnLimitEnabled(project.maxAutonomousTurns) &&
          (state.autonomousPausedByProject[projectId] ||
            (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) >=
              project.maxAutonomousTurns))
      )
        throw new OrchestratorError("INVALID_STATE", "Triage unavailable");
      const backgroundSources = itemIds.map((key) => {
        const item = state.inboxItems[key],
          subscriptionId = item?.subscriptionId;
        const sub = subscriptionId ? state.subscriptions[subscriptionId] : undefined;
        if (
          !item ||
          !sub?.enabled ||
          sub.projectId !== projectId ||
          item.threadId !== threadId ||
          item.status !== "pending" ||
          item.trustLevel !== "untrusted" ||
          item.kind !== "subscription" ||
          backgroundDelay(state, projectId, item.causeKey ?? item.refId, ctx.now) > 0
        )
          throw new OrchestratorError("INVALID_STATE", "Ineligible triage source");
        return { subscriptionId: sub.id, causeKey: item.causeKey ?? item.refId };
      });
      const base = {
        projectId,
        repoId: null,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        eventVersion: 1,
      };
      if (!state.threads[id]) {
        const thread: Thread = {
          ...newConversation(
            { id, role: "chat", preferredEngine: "claude", projectId, title: "Triage" },
            ctx.now,
          ),
          readOnly: true,
          origin: "spawned",
          status: "archived",
          library: { status: "archived", changedAt: ctx.now, version: 1 },
        };
        events.push({
          ...base,
          eventId: ctx.nextId(),
          aggregateKind: "thread",
          aggregateId: id,
          eventType: "ThreadCreated",
          payload: { thread },
        });
      }
      const turn: Turn = {
        id: turnId,
        threadId: id,
        trustLevel: "untrusted",
        triggerKind: "subscription",
        status: "requested",
        backgroundSources,
        engineSessionId: null,
        preambleBlobSha256: null,
        startCheckpointRef: null,
        endCheckpointRef: null,
        errorKind: null,
        errorDetail: null,
        startedAt: ctx.now,
        endedAt: null,
      };
      const meta = { ...base, aggregateKind: "turn" as const, aggregateId: turnId };
      events.push(
        { ...meta, eventId: ctx.nextId(), eventType: "TurnRequested", payload: { turn } },
        {
          ...meta,
          eventId: ctx.nextId(),
          eventType: "TurnDispatched",
          payload: {
            turnId,
            threadId: id,
            engineSessionId: null,
            startCheckpointRef: null,
            preambleBlobSha256: null,
          },
        },
      );
      events.push(
        ...decideCommand(
          state,
          { type: "DeliverInboxBatch", projectId, threadId, itemIds, turnId },
          ctx,
        ).events,
      );
      return finalizeDecision(state, events, []);
    }
    case "FinishTriage":
      return finishTriage(
        state,
        ctx,
        command.projectId,
        command.turnId,
        command.output,
        false,
        command.reportedTokens,
        command.unavailable,
      );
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
      const deliveredIds = getStateIndex(state).deliveredInboxByTurn.get(command.deliveredTurnId);
      if (deliveredIds) {
        for (const id of deliveredIds) {
          const item = state.inboxItems[id];
          if (
            item &&
            item.threadId === command.threadId &&
            item.status === "delivered" &&
            item.deliveredTurnId === command.deliveredTurnId &&
            (!filterSet || filterSet.has(item.id))
          ) {
            requeueIds.push(item.id);
          }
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
      const isAtCapacity =
        runningCount >= project.maxConcurrentWorkers ||
        (!readOnly && !!repo && hasActiveWriterOnFolder(state, repo.id));
      const workerStatus: ThreadStatus = isAtCapacity ? "queued" : "running";
      if (fromThread && (!repo || repo.kind === "folder"))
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
        ...(repo && repo.kind !== "folder" && (!readOnly || fromCommit !== undefined)
          ? { requiresWorktree: true }
          : {}),
        ...(repo?.kind !== "folder" && readOnly && fromCommit !== undefined && command.fromThreadId
          ? { requiresDetachedWorktree: true }
          : {}),
        remindAt: null,
        remindNote: null,
        finishSummary: null,
        finishNextSteps: null,
        latestCheckpointSummary: null,
        latestCheckpointRef: fromCommit ?? null,
        conflictThreadIds: [],
        repairAttemptsSinceUser: 0,
        pendingVerificationTurnId: null,
        planId: null,
        planNodeId: null,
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

      if (!readOnly && repo && repo.kind !== "folder") {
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
      } else if (readOnly && fromCommit !== undefined && repo && repo.kind !== "folder") {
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
          ...executionRouteOf(workerThread),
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
      if (command.fromSeq !== undefined && !fromCommit && repo && repo.kind !== "folder") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot fork thread ${command.sourceThreadId} from sequence ${command.fromSeq}: no checkpoint or base commit found at or before seq ${command.fromSeq}`,
        );
      }
      const engine = command.engine ?? sourceThread.preferredEngine;
      const title = command.title?.trim() || `Fork: ${sourceThread.title}`;

      const forkedThread: Thread = {
        ...(repo && repo.kind !== "folder" ? { requiresWorktree: true } : {}),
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
        repairAttemptsSinceUser: 0,
        pendingVerificationTurnId: null,
        planId: null,
        planNodeId: null,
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

      if (repo && repo.kind !== "folder") {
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
        if (
          getStateIndex(state)
            .arenaIdByProjectDedupKey.get(command.projectId)
            ?.has(command.dedupKey)
        ) {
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

      const repo = selectArenaRepository(
        state,
        command.projectId,
        command.repoId,
        sourceThread.repoId,
      );
      if (repo && !command.baseCommit.trim() && !command.baseBranch?.trim())
        throw new OrchestratorError(
          "INVALID_STATE",
          "Git Compare requires a base commit or branch",
        );
      if (!repo && (command.baseCommit !== "" || command.baseRemoteRef || command.baseBranch))
        throw new OrchestratorError(
          "INVALID_STATE",
          "Workspace Compare cannot use a Git checkpoint",
        );
      const arena: ArenaGroup = {
        id: command.arenaGroupId,
        repoId: repo?.id ?? null,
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
          repoId: repo?.id ?? null,
          requiresWorktree: !!repo,
          projectId: command.projectId,
          role: "worker",
          origin: "arena",
          permissionMode:
            !isUntrusted && isPermissionMode(command.permissionMode)
              ? command.permissionMode
              : null,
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
          repairAttemptsSinceUser: 0,
          pendingVerificationTurnId: null,
          planId: null,
          planNodeId: null,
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
            ...executionRouteOf(workerThread),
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
          inputSummary: `Approve untrusted Arena "${command.title}" (${command.engines.join(", ")}, ${repo?.rootPath ?? "isolated workspace"}): ${arenaPromptExcerpt}`,
          status: "pending",
          createdAt: ctx.now,
          resolvedAt: null,
          trustLevel: "untrusted",
          origin: "mcp_fork_arena",
          ...(arenaSubscriptionId ? { subscriptionId: arenaSubscriptionId } : {}),
          escalationReason: { code: "untrusted_turn" },
        };
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: repo?.id ?? null,
          aggregateKind: "turn",
          aggregateId: sourceTurnId,
          eventType: "PermissionRequested",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { permission },
        });
        emitUpsertDecisionEvent(
          ctx,
          buildPermissionDecisionFromAcp(state, ctx, command.projectId, permission),
          events,
        );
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

      if (
        arena.repoId === null &&
        (arena.baseCommit !== "" ||
          winnerThread?.repoId !== null ||
          winnerThread.status !== "completed" ||
          winnerThread.origin !== "arena" ||
          winnerThread.projectId !== arena.projectId ||
          winnerThread.arenaGroupId !== arena.id ||
          winnerThread.requiresWorktree ||
          state.worktrees[winnerThread.id] ||
          command.strategy === "pr" ||
          (command.type === "FinalizeArenaAdoption" &&
            (command.adoptedCommit !== undefined ||
              command.mergedIntoBranch !== undefined ||
              command.prUrl !== undefined)))
      )
        throw new OrchestratorError(
          "INVALID_STATE",
          "Select a completed isolated workspace result",
        );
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
          strategy: arena.repoId === null ? "workspace" : strategy,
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
      const pendingArenaAdopt = findPendingDecisionBySourceRef(state, "adopt", arena.id);
      if (pendingArenaAdopt) {
        emitResolveDecisionEvent(
          ctx,
          pendingArenaAdopt,
          `adopt:${command.winnerThreadId}`,
          null,
          false,
          events,
        );
      }

      // Mark winner thread completed and update its task
      if (winnerThread && winnerThread.status !== "completed") {
        events.push(makeThreadStatusEvent(ctx, command.projectId, winnerThread.id, "completed"));
      }
      const winnerTask = findAssignedTask(state, command.projectId, command.winnerThreadId);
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
        const loserTask = findAssignedTask(state, command.projectId, loserId);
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

      emitAdoptedRoutingOutcomes(state, ctx, command.projectId, [command.winnerThreadId], events);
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
      const pendingArenaAdopt = findPendingDecisionBySourceRef(state, "adopt", arena.id);
      if (pendingArenaAdopt) {
        emitResolveDecisionEvent(ctx, pendingArenaAdopt, "discard", null, false, events);
      }

      for (const workerId of arena.workerThreadIds) {
        const workerThread = state.threads[workerId];
        if (workerThread && workerThread.status !== "archived") {
          events.push(makeThreadStatusEvent(ctx, command.projectId, workerId, "archived"));
        }
        const task = findAssignedTask(state, command.projectId, workerId);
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
      if (thread.role === "chat" || isHidden(thread) || thread.status === "archived")
        throw new OrchestratorError("FORBIDDEN", "Invalid reminder target");
      if (
        thread.role === "worker" &&
        (thread.status === "running" ||
          thread.status === "awaiting_permission" ||
          thread.status === "queued" ||
          findActiveTurnForThread(state, thread.id) !== undefined)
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
          scheduledBy: command.scheduledBy ?? "user",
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
          scheduledBy: thread.scheduledBy ?? "user",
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
          scheduledBy: thread.scheduledBy ?? "user",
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
        ...(command.limitKind !== undefined ? { limitKind: command.limitKind } : {}),
        ...(command.providerResetsAt !== undefined
          ? { providerResetsAt: command.providerResetsAt }
          : {}),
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
      emitUpsertDecisionEvent(
        ctx,
        {
          id: `decision:failover:${suggestion.id}`,
          projectId: command.projectId,
          threadId: thread.id,
          kind: "failover",
          status: "pending",
          trustLevel: handoverTrustLevel,
          sourceRefId: suggestion.id,
          riskLevel: "low",
          reason: "quota_exceeded",
          question: suggestedEngine
            ? `Switch "${thread.title}" from ${command.engine} to ${suggestedEngine}?`
            : `All engines rate-limited for "${thread.title}". Dismiss or retry later?`,
          options: suggestedEngine
            ? [
                {
                  id: "accept",
                  label: `Continue with ${suggestedEngine}`,
                  riskLevel: "low",
                  action: "accept",
                },
                { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
              ]
            : [{ id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" }],
          recommendedOptionId: suggestedEngine ? "accept" : null,
          evidence: { summary: reason },
          blockingScope: buildBlockingScope(state, command.projectId, [thread.id]),
          defaultOnIdle: "hold_blocked_continue_others",
          chosenOptionId: null,
          responseNote: null,
          createdAt: ctx.now,
          resolvedAt: null,
        },
        events,
      );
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
              limitKind: null,
              providerResetsAt: null,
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
        const skippedThreads =
          command.skipThreadIds && command.skipThreadIds.length > 0
            ? new Set(command.skipThreadIds)
            : null;
        for (const pendingThreadId in evalState.pendingHandoverByThread) {
          const pending = evalState.pendingHandoverByThread[pendingThreadId];
          if (!pending || pending.targetEngine !== command.engine) {
            continue;
          }
          if (skippedThreads?.has(pendingThreadId)) {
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
            }
            evalState = applyEventsToState(evalState, handoverEvents);
          }
        }
        return { events, outboxEffects, nextState: evalState };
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
      assertFolderWriterAvailable(state, thread);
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
      const pendingFailoverDec = findPendingDecisionBySourceRef(state, "failover", resolved.id);
      if (pendingFailoverDec) {
        emitResolveDecisionEvent(ctx, pendingFailoverDec, "accept", null, false, events);
      }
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
      const pendingFailoverDec = findPendingDecisionBySourceRef(state, "failover", resolved.id);
      if (pendingFailoverDec) {
        emitResolveDecisionEvent(ctx, pendingFailoverDec, "dismiss", null, false, events);
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "UpdateProjectSettings": {
      if (command.permissionMode !== undefined && !isPermissionMode(command.permissionMode)) {
        throw new OrchestratorError("INVALID_INPUT", "Invalid permissionMode");
      }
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
        !isValidAutonomousTurnLimit(command.maxAutonomousTurns)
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
      if (
        command.maxRepairAttempts !== undefined &&
        command.maxRepairAttempts !== 1 &&
        command.maxRepairAttempts !== 2 &&
        command.maxRepairAttempts !== 3
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid maxRepairAttempts: ${String(command.maxRepairAttempts)}`,
        );
      }

      let nextSlotProfileOverrides = project.slotProfileOverrides;
      let nextSlotRouteOverrides = project.slotRouteOverrides;
      if (command.slotProfileOverrides !== undefined || command.slotRouteOverrides !== undefined) {
        const mergedOverrides: Partial<Record<RoutingSlot, string>> = {
          ...(project.slotProfileOverrides ?? {}),
        };
        const mergedRoutes: Partial<Record<RoutingSlot, SlotRouteOverride>> = {
          ...slotRouteOverridesFromProfiles(
            project.slotProfileOverrides,
            "recommendation",
            project.updatedAt,
          ),
          ...(project.slotRouteOverrides ?? {}),
        };
        for (const [slotKey, profileId] of Object.entries(command.slotProfileOverrides ?? {})) {
          if (!ALL_ROUTING_SLOTS.includes(slotKey as RoutingSlot)) {
            throw new OrchestratorError("INVALID_STATE", `Invalid routing slot: ${slotKey}`);
          }
          const slot = slotKey as RoutingSlot;
          if (profileId === null) {
            delete mergedOverrides[slot];
            delete mergedRoutes[slot];
          } else if (typeof profileId === "string") {
            if (!Object.hasOwn(BUILTIN_EXECUTION_PROFILES, profileId)) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Unknown execution profile: ${profileId}`,
              );
            }
            mergedOverrides[slot] = profileId;
            Object.assign(
              mergedRoutes,
              slotRouteOverridesFromProfiles({ [slot]: profileId }, "user", ctx.now),
            );
          }
        }
        for (const [slotKey, input] of Object.entries(command.slotRouteOverrides ?? {})) {
          if (!ALL_ROUTING_SLOTS.includes(slotKey as RoutingSlot)) {
            throw new OrchestratorError("INVALID_STATE", `Invalid routing slot: ${slotKey}`);
          }
          const slot = slotKey as RoutingSlot;
          delete mergedOverrides[slot];
          if (input === null) {
            delete mergedRoutes[slot];
            continue;
          }
          const parsed = parseSlotRouteOverrideInput(input);
          if (!parsed.ok) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Invalid slotRouteOverrides for ${slot}: ${parsed.error}`,
            );
          }
          const route = toSlotRouteOverride({ ...parsed.value, updatedAt: ctx.now }, ctx.now);
          mergedRoutes[slot] = route;
          const mirrored = mirroredSlotProfileId(route);
          if (mirrored) mergedOverrides[slot] = mirrored;
        }
        nextSlotProfileOverrides =
          Object.keys(mergedOverrides).length > 0 ? mergedOverrides : undefined;
        nextSlotRouteOverrides = Object.keys(mergedRoutes).length > 0 ? mergedRoutes : undefined;
      }

      const prevRepair = resolveProjectRepairSettings(project);
      const {
        slotProfileOverrides: _prevOverrides,
        slotRouteOverrides: _prevRoutes,
        ...projectBase
      } = project;
      const updatedProject: Project = {
        ...projectBase,
        ...(command.permissionMode !== undefined ? { permissionMode: command.permissionMode } : {}),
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
        ...(nextSlotProfileOverrides !== undefined
          ? { slotProfileOverrides: nextSlotProfileOverrides }
          : {}),
        ...(nextSlotRouteOverrides !== undefined
          ? { slotRouteOverrides: nextSlotRouteOverrides }
          : {}),
        autoRepairEnabled:
          command.autoRepairEnabled !== undefined
            ? command.autoRepairEnabled
            : prevRepair.autoRepairEnabled,
        maxRepairAttempts:
          command.maxRepairAttempts !== undefined
            ? command.maxRepairAttempts
            : prevRepair.maxRepairAttempts,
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
      if (command.slotProfileOverrides !== undefined || command.slotRouteOverrides !== undefined) {
        // 固定前に作った推薦を残すと、後から承認したときにユーザーの固定を上書きしてしまう。
        for (const pending of pendingRoutingRecommendations(state, project.id)) {
          const target = findRoutingRecommendationTarget(pending);
          if (target && resolveSlotPin(target.slot, updatedProject)?.source === "user") {
            emitInvalidateDecision(ctx, pending, "superseded", "superseded_by_user_pin", events);
          }
        }
      }
      const limit = updatedProject.maxAutonomousTurns;
      const consecutive = state.autonomousTurnsSinceUserByProject[project.id] ?? 0;
      const paused = state.autonomousPausedByProject[project.id] ?? false;
      const shouldPause = isAutonomousTurnLimitEnabled(limit) && consecutive >= limit;
      if (limit !== project.maxAutonomousTurns && shouldPause !== paused) {
        const transition = {
          eventId: ctx.nextId(),
          projectId: project.id,
          repoId: null,
          aggregateKind: "project",
          aggregateId: project.id,
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
        } as const;
        if (shouldPause) {
          const coord = findPrimaryCoordinatorThread(state, project.id);
          if (!coord) throw new OrchestratorError("INVALID_STATE", "Coordinator not found");
          events.push({
            ...transition,
            eventType: "AutonomousLoopPaused",
            payload: {
              threadId: coord.id,
              consecutiveTurns: consecutive,
              maxAutonomousTurns: limit,
              reason: `Reached max autonomous turns limit (${consecutive}/${limit})`,
            },
          });
        } else {
          events.push({
            ...transition,
            eventType: "AutonomousLoopResumed",
            payload: { threadId: null, consecutiveTurns: 0 },
          });
        }
      }
      let settingsState = applyEventsToState(state, events);
      if (updatedProject.maxConcurrentWorkers > project.maxConcurrentWorkers) {
        settingsState = launchReadyPlansForProject(
          settingsState,
          ctx,
          command.projectId,
          events,
          outboxEffects,
        );
      }
      return { events, outboxEffects, nextState: settingsState };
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
        if (
          permission.status === "pending" &&
          (command.decision !== "approved" || canBatchApprovePermission(permission))
        ) {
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
        const pendingPermDec = findPendingDecisionBySourceRef(state, "permission", permission.id);
        if (pendingPermDec) {
          emitResolveDecisionEvent(
            ctx,
            pendingPermDec,
            command.decision === "approved" ? "approve" : "deny",
            null,
            false,
            events,
          );
        }
      }
      for (const permission of resolvable) {
        if (resumedThreads.has(permission.threadId)) {
          continue;
        }
        const restoredStatus = deriveRestoredThreadStatusAfterPermission(
          state,
          permission.threadId,
          batchIds,
        );
        if (restoredStatus !== null) {
          resumedThreads.add(permission.threadId);
          events.push(
            makeThreadStatusEvent(ctx, command.projectId, permission.threadId, restoredStatus),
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
      assertOneShotWatchWindow(command.config, ctx.now);
      const subscription: SubscriptionRecord = {
        id: command.subscriptionId,
        projectId: command.projectId,
        name: normalizeSubscriptionName(command.name),
        source: command.config.source,
        config: command.config,
        cursorStateJson:
          getGithubPrOneShotWatch(command.config) !== null
            ? startGithubPrWatchCursor(ctx.nextId())
            : null,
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
      const nextTarget = oneShotWatchTarget(nextConfig);
      const existingTarget = oneShotWatchTarget(existing.config);
      const isOneShot = nextTarget !== null;
      if (isOneShot !== (existingTarget !== null)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "A one-shot PR watch cannot be converted to or from a recurring subscription",
        );
      }
      if (nextTarget !== existingTarget) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "A one-shot PR watch cannot be moved to another pull request",
        );
      }
      const enabled = command.enabled ?? existing.enabled;
      // Restarting a watch must not compare against the previous run's baseline. Sending a config
      // replaces the watch, even if every value happens to be the same.
      const rearmed = isOneShot && enabled && (!existing.enabled || command.config !== undefined);
      if (rearmed) {
        assertOneShotWatchWindow(nextConfig, ctx.now);
      }
      const subscription: SubscriptionRecord = {
        ...existing,
        ...(rearmed
          ? { cursorStateJson: startGithubPrWatchCursor(ctx.nextId()), lastTriggeredAt: null }
          : {}),
        name: command.name !== undefined ? normalizeSubscriptionName(command.name) : existing.name,
        config: nextConfig,
        enabled,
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
      // 一覧を取得した後の再監視、発火、別クライアントによる整理にも対応する。
      if (command.onlyStoppedPrWatch) {
        const sub = state.subscriptions[command.subscriptionId];
        if (
          !sub ||
          sub.projectId !== command.projectId ||
          sub.enabled ||
          getGithubPrOneShotWatch(sub.config) === null ||
          hasUnfinishedSubscriptionInbox(state, sub.id)
        )
          return finalizeDecision(state, events, outboxEffects);
      }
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
      if (
        command.expectedCursorStateJson !== undefined &&
        command.expectedCursorStateJson !== existing.cursorStateJson
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Subscription ${existing.id} restarted before trigger could be recorded`,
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
      // Trust is resolved from the stored config, never from the watcher payload: recurring
      // github_pr / github_ci / slack are ALWAYS untrusted; a trigger may only downgrade.
      if (command.prMerged) recordObservedMerge(state, existing, ctx, events);
      const sourceTrust = resolveSubscriptionConfigTrustLevel(existing.config);
      const trustLevel: TrustLevel =
        sourceTrust === "untrusted" || trigger.trustLevel === "untrusted" ? "untrusted" : "trusted";
      const normalizedTrigger = { ...trigger, trustLevel };
      const triggeredAt = command.triggeredAt ?? ctx.now;
      const isDuplicate =
        getSubscriptionDedupeInboxItemId(state, existing.id, trigger.dedupeKey) !== undefined;
      const subscription: SubscriptionRecord = {
        ...existing,
        // A one-shot watch ends with its trigger, so it can neither fire nor poll again.
        enabled: getGithubPrOneShotWatch(existing.config) === null,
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
        const failure =
          trigger.source === "github_ci" || trigger.causeKey?.startsWith("failure:") === true;
        const windowMs = failure ? 120000 : 90000;
        const refId = buildSubscriptionInboxRefId(
          existing.id,
          getGithubPrOneShotWatch(existing.config) || trigger.dedupeKey.endsWith(":opened")
            ? trigger.dedupeKey
            : (trigger.causeKey ?? trigger.dedupeKey),
        );
        const supersededItemIds = findCoalescableInboxIds(
          state,
          coordinator.id,
          "subscription",
          refId,
        ).filter((id) => {
          const previous = state.inboxItems[id];
          return (
            previous?.receivedAt !== undefined &&
            previous.failure === failure &&
            ctx.now - previous.receivedAt < windowMs
          );
        });
        const pendingCount =
          countPendingInboxForThread(state, coordinator.id, new Set(supersededItemIds)) + 1;
        const item: CoordinatorInboxItem = {
          id: command.inboxItemId,
          projectId: command.projectId,
          threadId: coordinator.id,
          kind: "subscription",
          subscriptionId: existing.id,
          receivedSource: receivedSubscriptionSource(
            existing.config,
            trigger.causeKey,
            trigger.dedupeKey,
          ),
          causeKey: trigger.causeKey ?? `${existing.source}:${existing.id}`,
          receivedAt: ctx.now,
          failure,
          ...(supersededItemIds.length ? { coalescedFromIds: supersededItemIds } : {}),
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
        (command.expectedConfig !== undefined &&
          !subscriptionConfigsEqual(existing.config, command.expectedConfig)) ||
        (command.expectedCursorStateJson !== undefined &&
          command.expectedCursorStateJson !== existing.cursorStateJson)
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }
      if (command.prMerged) recordObservedMerge(state, existing, ctx, events);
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

    case "UpdateRepositoryVerificationSpec": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const repo = selectGitRepository(state, command.projectId, command.repoId);
      if (!repo) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Repository not found in project ${command.projectId}`,
        );
      }
      for (const cmd of command.commands) {
        if (!cmd.id.trim() || !cmd.label.trim() || !cmd.executable.trim()) {
          throw new OrchestratorError(
            "INVALID_STATE",
            "Verification command id, label, and executable must be non-empty",
          );
        }
        if (
          cmd.timeoutMs !== undefined &&
          (!Number.isFinite(cmd.timeoutMs) ||
            cmd.timeoutMs <= 0 ||
            cmd.timeoutMs > MAX_VERIFICATION_COMMAND_TIMEOUT_MS)
        ) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Verification command ${cmd.id} timeoutMs out of range: ${cmd.timeoutMs}`,
          );
        }
      }
      const surfaceGlobs =
        command.surfaceGlobs !== undefined
          ? [...command.surfaceGlobs]
          : [...DEFAULT_VERIFICATION_SURFACE_GLOBS];
      const testGlobs =
        command.testGlobs !== undefined ? [...command.testGlobs] : [...DEFAULT_TEST_FILE_GLOBS];
      const artifactGlobs =
        command.artifactGlobs !== undefined ? [...command.artifactGlobs] : undefined;
      const specHash = computeVerificationSpecHash({
        commands: command.commands,
        surfaceGlobs,
        testGlobs,
        ...(artifactGlobs !== undefined ? { artifactGlobs } : {}),
      });
      const spec: RepositoryVerificationSpec = {
        repoId: repo.id,
        projectId: command.projectId,
        commands: command.commands,
        surfaceGlobs,
        testGlobs,
        ...(artifactGlobs !== undefined ? { artifactGlobs } : {}),
        specHash,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repo.id,
        aggregateKind: "verification",
        aggregateId: repo.id,
        eventType: "RepositoryVerificationSpecUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { spec },
      });
      const interruptedRunIds = new Set<string>();
      const interruptedRuns: VerificationRun[] = [];
      for (const decId in state.decisions) {
        const dec = state.decisions[decId];
        if (dec?.status !== "pending" || !dec.threadId) {
          continue;
        }
        const decThread = state.threads[dec.threadId];
        const run = state.verificationRuns[dec.sourceRefId];
        if (!decThread || decThread.repoId !== repo.id || !run || run.specHash === specHash) {
          continue;
        }
        if (dec.kind === "adopt") {
          emitInvalidateDecision(ctx, dec, "superseded", "verification_spec_changed", events);
        } else if (dec.kind === "permission" && run.status === "awaiting_approval") {
          emitInvalidateDecision(ctx, dec, "superseded", "verification_spec_changed", events);
          if (!interruptedRunIds.has(run.id)) {
            interruptedRunIds.add(run.id);
            interruptedRuns.push(run);
            emitVerificationInterrupted(ctx, run, "verification_spec_changed", events);
          }
        }
      }
      for (const runId in state.verificationRuns) {
        const run = state.verificationRuns[runId];
        if (
          run &&
          run.repoId === repo.id &&
          run.status === "awaiting_approval" &&
          run.specHash !== specHash &&
          !interruptedRunIds.has(run.id)
        ) {
          interruptedRunIds.add(run.id);
          interruptedRuns.push(run);
          emitVerificationInterrupted(ctx, run, "verification_spec_changed", events);
        }
      }
      if (interruptedRuns.length > 0) {
        // Order newest runs first so the latest run wins if multiple awaiting_approval runs existed.
        interruptedRuns.sort((a, b) => b.startedAt - a.startedAt);
        let postState = applyEventsToState(state, events);
        const nextRepoSpec = getRepoVerificationSpec(postState, repo.id);
        const blockedPlans = new Set<string>();
        const handledThreads = new Set<string>();
        for (const origRun of interruptedRuns) {
          if (handledThreads.has(origRun.threadId)) {
            continue;
          }
          handledThreads.add(origRun.threadId);
          const targetThread = postState.threads[origRun.threadId];
          const updatedRun = postState.verificationRuns[origRun.id] ?? {
            ...origRun,
            status: "interrupted" as const,
            errorKind: "verification_spec_changed",
            endedAt: ctx.now,
          };
          if (!targetThread) {
            continue;
          }
          const followUpEvents: DomainEvent[] = [];
          const isCurrent =
            updatedRun.checkpointRef === targetThread.latestCheckpointRef &&
            !findActiveTurnForThread(postState, targetThread.id) &&
            !hasNewerVerificationRunForThread(postState, updatedRun);
          if (isCurrent) {
            requeueOrSettleSpecChangedVerification(
              postState,
              ctx,
              command.projectId,
              targetThread,
              updatedRun,
              nextRepoSpec,
              followUpEvents,
              outboxEffects,
              blockedPlans,
            );
          } else {
            maybeEmitArenaReadyEvent(
              postState,
              ctx,
              command.projectId,
              targetThread.id,
              targetThread.status,
              followUpEvents,
            );
          }
          if (followUpEvents.length > 0) {
            events.push(...followUpEvents);
            postState = applyEventsToState(postState, followUpEvents);
          }
        }
        return { events, outboxEffects, nextState: postState };
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RunVerification": {
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      if (thread.status === "archived") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot run verification on archived thread ${thread.id}`,
        );
      }
      const activeTurn = findActiveTurnForThread(state, thread.id);
      if (activeTurn) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Cannot run verification while turn ${activeTurn.id} is active on thread ${thread.id}`,
        );
      }
      const effectiveRepoId = command.repoId !== undefined ? command.repoId : thread.repoId;
      if (!effectiveRepoId) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Thread ${thread.id} has no Git repository (unverifiable)`,
        );
      }
      const repo = selectGitRepository(state, command.projectId, effectiveRepoId);
      const repoSpec = repo ? getRepoVerificationSpec(state, repo.id) : undefined;
      if (!repo || !repoSpec) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Repository ${effectiveRepoId} has no configured verification commands`,
        );
      }

      const runId = command.runId ?? ctx.nextId();
      if (state.verificationRuns[runId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `VerificationRun ${runId} already exists`);
      }

      const ext = command as {
        readonly checkpointRef?: string;
        readonly headTreeHash?: string;
      };
      const checkpointRef =
        ext.checkpointRef ??
        thread.latestCheckpointRef ??
        `refs/anyprojects/checkpoints/${thread.id}/manual-${runId}`;
      if (
        ext.checkpointRef &&
        ext.headTreeHash &&
        ext.checkpointRef !== thread.latestCheckpointRef
      ) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: repo.id,
          aggregateKind: "thread",
          aggregateId: thread.id,
          eventType: "ManualCheckpointCaptured",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            threadId: thread.id,
            repoId: repo.id,
            checkpointRef: ext.checkpointRef,
            headTreeHash: ext.headTreeHash,
            capturedAt: ctx.now,
          },
        });
      }

      const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
      const requestedScope: VerificationRequestedScope =
        planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
      const baseTarget = command.baseTarget ?? "local";
      const baseRef = baseTarget === "local" ? `refs/heads/${repo.defaultBaseBranch}` : null;
      const planVerificationExtras = resolvePlanVerificationPayloadExtras(state, thread, planNode);
      if (planVerificationExtras.proofMode === "red_green" && command.proofMode === "standard") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot downgrade plan node ${planNode?.nodeId ?? thread.id} from required proofMode "red_green" to "standard".`,
        );
      }
      if (
        planVerificationExtras.proofMode === "red_green" &&
        planVerificationExtras.reproCommandIds &&
        planVerificationExtras.reproCommandIds.length > 0 &&
        command.reproCommandIds !== undefined
      ) {
        const planIds = new Set(planVerificationExtras.reproCommandIds);
        const providedIds = new Set(command.reproCommandIds);
        const missingRequired = planVerificationExtras.reproCommandIds.filter(
          (id) => !providedIds.has(id),
        );
        const extraIds = command.reproCommandIds.filter((id) => !planIds.has(id));
        if (missingRequired.length > 0 || extraIds.length > 0) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Manual verification must match required plan reproCommandIds [${planVerificationExtras.reproCommandIds.join(", ")}] (missing=[${missingRequired.join(", ")}], extra=[${extraIds.join(", ")}]).`,
          );
        }
      }
      const effectiveProofMode =
        planVerificationExtras.proofMode === "red_green"
          ? "red_green"
          : (command.proofMode ?? planVerificationExtras.proofMode);
      const effectiveReproCommandIds =
        command.reproCommandIds ?? planVerificationExtras.reproCommandIds;
      const run = buildQueuedVerificationRun({
        id: runId,
        projectId: command.projectId,
        repoId: repo.id,
        threadId: thread.id,
        turnId: null,
        checkpointRef,
        specHash: repoSpec.specHash,
        requestedScope,
        baseRef,
        baseTarget,
        ...(effectiveProofMode !== undefined ? { proofMode: effectiveProofMode } : {}),
        ...(effectiveReproCommandIds !== undefined
          ? { reproCommandIds: effectiveReproCommandIds }
          : {}),
        startedAt: ctx.now,
      });
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repo.id,
        aggregateKind: "verification",
        aggregateId: runId,
        eventType: "VerificationQueued",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { run },
      });
      invalidatePendingVerificationApprovals(
        state,
        ctx,
        thread.id,
        "manual_verification_requested",
        events,
      );
      maybeReopenReadyArenaForThread(state, ctx, command.projectId, thread.id, events);
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "RUN_VERIFICATION",
        idempotencyClass: "at-most-once",
        payload: {
          runId,
          repoId: repo.id,
          threadId: thread.id,
          turnId: null,
          checkpointRef,
          specHash: repoSpec.specHash,
          requestedScope,
          baseTarget,
          baseRef,
          captureManualCheckpoint: !ext.checkpointRef,
          ...(planVerificationExtras.lockUpstreamTests ? { lockUpstreamTests: true } : {}),
          ...(planVerificationExtras.lockedTestPaths
            ? { lockedTestPaths: planVerificationExtras.lockedTestPaths }
            : {}),
          ...(planVerificationExtras.contractCheckpointRef !== undefined
            ? { contractCheckpointRef: planVerificationExtras.contractCheckpointRef }
            : {}),
          ...(effectiveProofMode !== undefined ? { proofMode: effectiveProofMode } : {}),
          ...(effectiveReproCommandIds !== undefined
            ? { reproCommandIds: effectiveReproCommandIds }
            : {}),
        },
      });
      if (planNode && thread.planId) {
        const planWasBlocked = state.executionPlans[thread.planId]?.status === "blocked";
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: repo.id,
          aggregateKind: "plan",
          aggregateId: thread.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: thread.planId,
            node: { ...planNode, status: "verifying" },
            ...(planWasBlocked ? { planStatus: "running" as const } : {}),
          },
        });
        if (planWasBlocked) {
          let workingState = applyEventsToState(state, events);
          workingState = launchReadyPlanNodes(
            workingState,
            ctx,
            command.projectId,
            thread.planId,
            events,
            outboxEffects,
          );
          return { events, outboxEffects, nextState: workingState };
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ResolveDecision": {
      const decision = state.decisions[command.decisionId];
      const matchesProject =
        decision !== undefined &&
        (command.projectId === CHAT_SCOPE
          ? decision.projectId === null
          : decision.projectId === command.projectId);
      if (!decision || !matchesProject) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Decision ${command.decisionId} not found in project ${command.projectId}`,
        );
      }
      if (decision.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Decision ${decision.id} is already ${decision.status}`,
        );
      }
      const chosenOption = decision.options.find((opt) => opt.id === command.optionId);
      if (!chosenOption) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid optionId "${command.optionId}" for decision ${decision.id}`,
        );
      }

      if (decision.kind === "question" && decision.reason === "elicitation") {
        throw new OrchestratorError(
          "INVALID_STATE",
          "ELICITATION_FORM_REQUIRED: Resolve form elicitations via ResolveElicitation so the active ACP session receives the structured response.",
        );
      }

      emitResolveDecisionEvent(
        ctx,
        decision,
        command.optionId,
        command.responseNote ?? null,
        command.recordToDecisionsDoc === true,
        events,
      );

      switch (decision.kind) {
        case "permission": {
          const isDeny = chosenOption.action === "deny" || command.optionId === "deny";
          const perm = state.permissions[decision.sourceRefId];
          if (perm && perm.status === "pending") {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: perm.turnId,
              eventType: "PermissionResolved",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                permissionId: perm.id,
                threadId: perm.threadId,
                turnId: perm.turnId,
                decision: isDeny ? "denied" : "approved",
                resolvedAt: ctx.now,
              },
            });
            const restoredStatus = deriveRestoredThreadStatusAfterPermission(
              state,
              perm.threadId,
              new Set([perm.id]),
            );
            if (restoredStatus !== null) {
              events.push(
                makeThreadStatusEvent(ctx, command.projectId, perm.threadId, restoredStatus),
              );
            }
            break;
          }
          const run = state.verificationRuns[decision.sourceRefId];
          if (run && run.status === "awaiting_approval") {
            const targetThread = state.threads[run.threadId];
            const planNode = findPlanNode(state, targetThread?.planId, targetThread?.planNodeId);
            if (isDeny) {
              const rejectedRun: VerificationRun = {
                ...run,
                status: "rejected",
                adoptable: false,
                endedAt: ctx.now,
              };
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: run.repoId,
                aggregateKind: "verification",
                aggregateId: run.id,
                eventType: "VerificationRecorded",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { run: rejectedRun },
              });
              if (targetThread) {
                const haltDec = buildRepairExhaustedDecision(
                  state,
                  ctx,
                  targetThread,
                  rejectedRun,
                  "verification_rejected",
                  resolveThreadTrustLevel(state, targetThread.id, run.turnId),
                );
                events.push({
                  eventId: ctx.nextId(),
                  projectId: command.projectId,
                  repoId: run.repoId,
                  aggregateKind: "verification",
                  aggregateId: targetThread.id,
                  eventType: "RepairLoopHalted",
                  eventVersion: 1,
                  commandId: ctx.commandId,
                  createdAt: ctx.now,
                  payload: {
                    threadId: targetThread.id,
                    verificationRunId: run.id,
                    reason: "verification_rejected",
                    attemptsUsed: resolveThreadEvidenceFields(targetThread).repairAttemptsSinceUser,
                    decisionId: haltDec.id,
                  },
                });
                emitUpsertDecisionEvent(ctx, haltDec, events);
                if (planNode && targetThread.planId) {
                  events.push({
                    eventId: ctx.nextId(),
                    projectId: command.projectId,
                    repoId: planNode.repoId,
                    aggregateKind: "plan",
                    aggregateId: targetThread.planId,
                    eventType: "ExecutionPlanNodeUpdated",
                    eventVersion: 1,
                    commandId: ctx.commandId,
                    createdAt: ctx.now,
                    payload: {
                      planId: targetThread.planId,
                      node: { ...planNode, status: "blocked" },
                      planStatus: "blocked",
                    },
                  });
                }
                maybeEmitArenaReadyEvent(
                  state,
                  ctx,
                  command.projectId,
                  targetThread.id,
                  targetThread.status,
                  events,
                  undefined,
                  run.id,
                );
                maybeEnqueueDeferredWorkerFinished(
                  state,
                  ctx,
                  command.projectId,
                  targetThread,
                  rejectedRun,
                  events,
                );
              }
            } else {
              const currentSpec = getRepoVerificationSpec(state, run.repoId);
              if (!currentSpec || currentSpec.specHash !== run.specHash) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Verification spec changed since approval was requested for run ${run.id}; re-run verification instead.`,
                );
              }
              if (!run.mergedTreeHash || !run.sandboxMode) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Verification run ${run.id} is missing mergedTreeHash or sandboxMode required for approval binding.`,
                );
              }
              const requeuedRun: VerificationRun = {
                ...run,
                status: "queued",
              };
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: run.repoId,
                aggregateKind: "verification",
                aggregateId: run.id,
                eventType: "VerificationQueued",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { run: requeuedRun },
              });
              const planVerificationExtras = targetThread
                ? resolvePlanVerificationPayloadExtras(state, targetThread, planNode)
                : {};
              const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, run);
              outboxEffects.push({
                id: ctx.nextId(),
                projectId: command.projectId,
                effectType: "RUN_VERIFICATION",
                idempotencyClass: "at-most-once",
                payload: {
                  runId: run.id,
                  repoId: run.repoId,
                  threadId: run.threadId,
                  turnId: run.turnId,
                  checkpointRef: run.checkpointRef,
                  specHash: run.specHash,
                  requestedScope: run.requestedScope,
                  ...(run.baseTarget ? { baseTarget: run.baseTarget } : {}),
                  ...(run.baseRef ? { baseRef: run.baseRef } : {}),
                  captureManualCheckpoint: false,
                  approvedMergedTreeHash: run.mergedTreeHash,
                  approvedBaseSha: run.baseSha,
                  approvedSpecHash: run.specHash,
                  approvedSandboxMode: run.sandboxMode,
                  approvedRequestedScope: run.requestedScope,
                  approvedReasons: decision.reason ?? null,
                  ...planVerificationExtras,
                  ...inheritedProof,
                },
              });
            }
            break;
          }
          const trainTarget = state.integrationTrains[decision.sourceRefId];
          if (
            trainTarget &&
            (trainTarget.status === "queued" || trainTarget.status === "running")
          ) {
            const linkedRun =
              (decision.evidence?.verificationRunId
                ? state.verificationRuns[decision.evidence.verificationRunId]
                : undefined) ??
              (trainTarget.verificationRunId
                ? state.verificationRuns[trainTarget.verificationRunId]
                : undefined);
            if (isDeny) {
              if (linkedRun) {
                events.push({
                  eventId: ctx.nextId(),
                  projectId: command.projectId,
                  repoId: trainTarget.repoId,
                  aggregateKind: "verification",
                  aggregateId: linkedRun.id,
                  eventType: "VerificationRecorded",
                  eventVersion: 1,
                  commandId: ctx.commandId,
                  createdAt: ctx.now,
                  payload: {
                    run: {
                      ...linkedRun,
                      status: "rejected",
                      adoptable: false,
                      endedAt: ctx.now,
                    },
                  },
                });
              }
              const failedTrain: IntegrationTrain = {
                ...trainTarget,
                status: "failed",
                adoptable: false,
                updatedAt: ctx.now,
              };
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: trainTarget.repoId,
                aggregateKind: "verification",
                aggregateId: trainTarget.id,
                eventType: "IntegrationTrainUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { train: failedTrain },
              });
              if (trainTarget.planId && trainTarget.targetNodeId) {
                const targetNode = findPlanNode(
                  state,
                  trainTarget.planId,
                  trainTarget.targetNodeId,
                );
                if (
                  targetNode &&
                  targetNode.status !== "verified" &&
                  targetNode.status !== "cancelled"
                ) {
                  events.push({
                    eventId: ctx.nextId(),
                    projectId: command.projectId,
                    repoId: targetNode.repoId,
                    aggregateKind: "plan",
                    aggregateId: trainTarget.planId,
                    eventType: "ExecutionPlanNodeUpdated",
                    eventVersion: 1,
                    commandId: ctx.commandId,
                    createdAt: ctx.now,
                    payload: {
                      planId: trainTarget.planId,
                      node: { ...targetNode, status: "blocked" },
                      planStatus: "blocked",
                    },
                  });
                }
              }
              let trustLevel: TrustLevel = "trusted";
              for (const member of trainTarget.members) {
                if (resolveThreadTrustLevel(state, member.threadId) === "untrusted") {
                  trustLevel = "untrusted";
                  break;
                }
              }
              emitUpsertDecisionEvent(
                ctx,
                buildIntegrationTrainRepairDecision({
                  state,
                  ctx,
                  train: failedTrain,
                  reason: "verification_rejected",
                  trustLevel,
                }),
                events,
              );
            } else {
              const currentSpec = getRepoVerificationSpec(state, trainTarget.repoId);
              if (!currentSpec || currentSpec.specHash !== trainTarget.specHash) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Verification spec changed since approval was requested for integration train ${trainTarget.id}; re-run train instead.`,
                );
              }
              if (!trainTarget.combinedTreeHash || !linkedRun?.sandboxMode) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `IntegrationTrain ${trainTarget.id} is missing combinedTreeHash or sandboxMode required for approval binding.`,
                );
              }
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: trainTarget.repoId,
                aggregateKind: "verification",
                aggregateId: linkedRun.id,
                eventType: "VerificationQueued",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  run: {
                    ...linkedRun,
                    status: "queued",
                  },
                },
              });
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: trainTarget.repoId,
                aggregateKind: "verification",
                aggregateId: trainTarget.id,
                eventType: "IntegrationTrainUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  train: {
                    ...trainTarget,
                    status: "queued",
                    updatedAt: ctx.now,
                  },
                },
              });
              outboxEffects.push({
                id: ctx.nextId(),
                projectId: command.projectId,
                effectType: "RUN_INTEGRATION_TRAIN",
                idempotencyClass: "at-most-once",
                payload: {
                  trainId: trainTarget.id,
                  repoId: trainTarget.repoId,
                  threadIds: trainTarget.members.map((m) => m.threadId),
                  ...(trainTarget.planId !== null ? { planId: trainTarget.planId } : {}),
                  ...(trainTarget.targetNodeId !== null
                    ? { targetNodeId: trainTarget.targetNodeId }
                    : {}),
                  ...(trainTarget.baseTarget !== undefined
                    ? { baseTarget: trainTarget.baseTarget }
                    : {}),
                  approvedCombinedTreeHash: trainTarget.combinedTreeHash,
                  approvedBaseSha: trainTarget.baseSha,
                  approvedSpecHash: trainTarget.specHash,
                  approvedSandboxMode: linkedRun.sandboxMode,
                  approvedReasons: decision.reason ?? null,
                },
              });
            }
            break;
          }
          const wsRun = state.workspaceVerificationRuns[decision.sourceRefId];
          if (wsRun && wsRun.status === "awaiting_approval") {
            if (isDeny) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: null,
                aggregateKind: "verification",
                aggregateId: wsRun.id,
                eventType: "WorkspaceVerificationRecorded",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  run: {
                    ...wsRun,
                    status: "rejected",
                    endedAt: ctx.now,
                  },
                },
              });
            } else {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: null,
                aggregateKind: "verification",
                aggregateId: wsRun.id,
                eventType: "WorkspaceVerificationRecorded",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  run: {
                    ...wsRun,
                    status: "queued",
                  },
                },
              });
              outboxEffects.push({
                id: ctx.nextId(),
                projectId: command.projectId,
                effectType: "RUN_WORKSPACE_VERIFICATION",
                idempotencyClass: "at-most-once",
                payload: {
                  runId: wsRun.id,
                  threadId: wsRun.threadId,
                  turnId: wsRun.turnId,
                  commands: wsRun.commands,
                  approvedSandboxMode: wsRun.sandboxMode,
                  approvedManifestSha256: wsRun.manifestSha256,
                  approvedReason: decision.reason ?? null,
                },
              });
            }
          }
          break;
        }

        case "repair_exhausted": {
          const action = chosenOption.action ?? command.optionId;
          if (action === "dismiss") {
            break;
          }
          const linkedTrain = state.integrationTrains[decision.sourceRefId];
          if (linkedTrain && (action === "rerun" || action === "rerun_remote")) {
            const currentSpec = getRepoVerificationSpec(state, linkedTrain.repoId);
            if (!currentSpec || currentSpec.commands.length === 0) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Repository ${linkedTrain.repoId} has no configured verification commands to re-run integration train ${linkedTrain.id}.`,
              );
            }
            const repo = state.repositories[linkedTrain.repoId];
            const rerunBaseTarget: "local" | "remote" =
              action === "rerun_remote"
                ? "remote"
                : (linkedTrain.baseTarget ??
                  (linkedTrain.baseRef?.startsWith("refs/remotes/") ? "remote" : "local"));
            const rerunBaseRef =
              rerunBaseTarget === "remote"
                ? linkedTrain.baseRef?.startsWith("refs/remotes/")
                  ? linkedTrain.baseRef
                  : repo
                    ? `refs/remotes/origin/${repo.defaultBaseBranch}`
                    : linkedTrain.baseRef
                : repo
                  ? `refs/heads/${repo.defaultBaseBranch}`
                  : linkedTrain.baseRef;
            const trainId = ctx.nextId();
            const rerunTrain: IntegrationTrain = {
              ...linkedTrain,
              id: trainId,
              baseTarget: rerunBaseTarget,
              baseRef: rerunBaseRef,
              combinedTreeHash: null,
              verifiedCommitSha: null,
              verificationRunId: null,
              specHash: currentSpec.specHash,
              adoptable: false,
              conflictingThreadId: null,
              conflictingFiles: [],
              prUrl: null,
              adoptedCommit: null,
              status: "queued",
              createdAt: ctx.now,
              updatedAt: ctx.now,
            };
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: linkedTrain.repoId,
              aggregateKind: "verification",
              aggregateId: trainId,
              eventType: "IntegrationTrainUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { train: rerunTrain },
            });
            outboxEffects.push({
              id: ctx.nextId(),
              projectId: command.projectId,
              effectType: "RUN_INTEGRATION_TRAIN",
              idempotencyClass: "at-most-once",
              payload: {
                trainId,
                repoId: linkedTrain.repoId,
                threadIds: linkedTrain.members.map((m) => m.threadId),
                ...(linkedTrain.planId ? { planId: linkedTrain.planId } : {}),
                ...(linkedTrain.targetNodeId ? { targetNodeId: linkedTrain.targetNodeId } : {}),
                ...(rerunBaseTarget === "remote" ? { baseTarget: "remote" } : {}),
              },
            });
            if (linkedTrain.planId && linkedTrain.targetNodeId) {
              const plan = state.executionPlans[linkedTrain.planId];
              const targetNode = findPlanNode(state, linkedTrain.planId, linkedTrain.targetNodeId);
              if (
                !plan ||
                plan.status === "cancelled" ||
                plan.status === "completed" ||
                !targetNode ||
                targetNode.status === "cancelled" ||
                targetNode.status === "verified"
              ) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Cannot re-run integration train ${trainId}: plan ${linkedTrain.planId} (status=${plan?.status ?? "missing"}) or node ${linkedTrain.targetNodeId} (status=${targetNode?.status ?? "missing"}) is terminal or cancelled.`,
                );
              }
              const planWasBlocked = plan.status === "blocked";
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: targetNode.repoId,
                aggregateKind: "plan",
                aggregateId: linkedTrain.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: linkedTrain.planId,
                  node: { ...targetNode, status: "verifying" },
                  planStatus: "running",
                },
              });
              if (planWasBlocked) {
                let workingState = applyEventsToState(state, events);
                workingState = launchReadyPlanNodes(
                  workingState,
                  ctx,
                  command.projectId,
                  linkedTrain.planId,
                  events,
                  outboxEffects,
                );
                return { events, outboxEffects, nextState: workingState };
              }
            }
            break;
          }
          const targetThread = decision.threadId ? state.threads[decision.threadId] : undefined;
          if (!targetThread || targetThread.status === "archived") {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Target thread ${decision.threadId ?? "(none)"} is unavailable for repair_exhausted action "${action}".`,
            );
          }
          const planNode = findPlanNode(state, targetThread.planId, targetThread.planNodeId);
          if (action === "rerun") {
            if (targetThread.planId) {
              const targetPlan = state.executionPlans[targetThread.planId];
              if (
                !targetPlan ||
                targetPlan.status === "cancelled" ||
                targetPlan.status === "completed" ||
                planNode?.status === "cancelled" ||
                planNode?.status === "verified"
              ) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Cannot re-run verification for thread ${targetThread.id}: plan ${targetThread.planId} (status=${targetPlan?.status ?? "missing"}) or node ${planNode?.nodeId ?? "(none)"} (status=${planNode?.status ?? "missing"}) is terminal or cancelled.`,
                );
              }
            }
            const repoSpec = getRepoVerificationSpec(state, targetThread.repoId);
            if (!repoSpec) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Repository ${targetThread.repoId ?? "(none)"} has no configured verification commands.`,
              );
            }
            if (findActiveTurnForThread(state, targetThread.id)) {
              throw new OrchestratorError(
                "THREAD_BUSY",
                `Cannot re-run verification while thread ${targetThread.id} has an active turn.`,
              );
            }
            if (hasInflightVerificationForThread(state, targetThread.id)) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Thread ${targetThread.id} already has an in-flight verification run.`,
              );
            }
            const ext = command as {
              readonly checkpointRef?: string;
              readonly headTreeHash?: string;
            };
            const checkpointRef = ext.checkpointRef ?? targetThread.latestCheckpointRef;
            if (!checkpointRef) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Thread ${targetThread.id} has no checkpoint; capture a manual checkpoint before re-running verification.`,
              );
            }
            if (
              ext.checkpointRef &&
              ext.headTreeHash &&
              ext.checkpointRef !== targetThread.latestCheckpointRef
            ) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: repoSpec.repoId,
                aggregateKind: "thread",
                aggregateId: targetThread.id,
                eventType: "ManualCheckpointCaptured",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  threadId: targetThread.id,
                  repoId: repoSpec.repoId,
                  checkpointRef: ext.checkpointRef,
                  headTreeHash: ext.headTreeHash,
                  capturedAt: ctx.now,
                },
              });
            }
            const runId = ctx.nextId();
            const requestedScope: VerificationRequestedScope =
              planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
            const planVerificationExtras = resolvePlanVerificationPayloadExtras(
              state,
              targetThread,
              planNode,
            );
            const sourceRun = decision.evidence?.verificationRunId
              ? state.verificationRuns[decision.evidence.verificationRunId]
              : undefined;
            const inheritedProof = resolveInheritedProofExtras(planVerificationExtras, sourceRun);
            const run = buildQueuedVerificationRun({
              id: runId,
              projectId: command.projectId,
              repoId: repoSpec.repoId,
              threadId: targetThread.id,
              turnId: null,
              checkpointRef,
              specHash: repoSpec.specHash,
              requestedScope,
              baseTarget: "local",
              ...(inheritedProof.proofMode !== undefined
                ? { proofMode: inheritedProof.proofMode }
                : {}),
              ...(inheritedProof.reproCommandIds !== undefined
                ? { reproCommandIds: inheritedProof.reproCommandIds }
                : {}),
              startedAt: ctx.now,
            });
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: repoSpec.repoId,
              aggregateKind: "verification",
              aggregateId: runId,
              eventType: "VerificationQueued",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { run },
            });
            outboxEffects.push({
              id: ctx.nextId(),
              projectId: command.projectId,
              effectType: "RUN_VERIFICATION",
              idempotencyClass: "at-most-once",
              payload: {
                runId,
                repoId: repoSpec.repoId,
                threadId: targetThread.id,
                turnId: null,
                checkpointRef,
                specHash: repoSpec.specHash,
                requestedScope,
                baseTarget: "local",
                captureManualCheckpoint: !ext.checkpointRef,
                ...planVerificationExtras,
                ...inheritedProof,
              },
            });
            maybeReopenReadyArenaForThread(state, ctx, command.projectId, targetThread.id, events);
            if (planNode && targetThread.planId) {
              const planWasBlocked =
                state.executionPlans[targetThread.planId]?.status === "blocked";
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNode.repoId,
                aggregateKind: "plan",
                aggregateId: targetThread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: targetThread.planId,
                  node: { ...planNode, status: "verifying" },
                  planStatus: "running",
                },
              });
              if (planWasBlocked) {
                let workingState = applyEventsToState(state, events);
                workingState = launchReadyPlanNodes(
                  workingState,
                  ctx,
                  command.projectId,
                  targetThread.planId,
                  events,
                  outboxEffects,
                );
                return { events, outboxEffects, nextState: workingState };
              }
            }
          } else if (action === "steer" || action === "sync_and_repair") {
            const trimmedNote = command.responseNote?.trim() ?? "";
            if (action === "steer" && trimmedNote.length === 0) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Steering worker ${targetThread.id} requires a non-empty responseNote.`,
              );
            }
            if (action === "sync_and_repair" && command.gitActionCompleted !== true) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `sync_and_repair for decision ${decision.id} requires base merge preparation to succeed first.`,
              );
            }
            assertFolderWriterAvailable(state, targetThread);
            if (findActiveTurnForThread(state, targetThread.id)) {
              throw new OrchestratorError(
                "THREAD_BUSY",
                `Cannot steer thread ${targetThread.id} while an active turn is running.`,
              );
            }
            invalidatePendingVerificationApprovals(
              state,
              ctx,
              targetThread.id,
              "decision_steer_started",
              events,
            );
            invalidateAffectedIntegrationTrainsForThread(
              state,
              ctx,
              targetThread.id,
              "decision_steer_started",
              events,
            );
            const promptText =
              trimmedNote.length > 0
                ? trimmedNote
                : "Merge base branch changes, resolve any conflict markers cleanly, and call finish when ready.";
            const turnId = ctx.nextId();
            const msgId = ctx.nextId();
            const ordinal = getNextOrdinal(state, targetThread.id);
            const turn: Turn = {
              id: turnId,
              threadId: targetThread.id,
              engineSessionId: null,
              triggerKind: "user",
              trustLevel: resolveThreadTrustLevel(state, targetThread.id),
              status: "requested",
              ordinal: getNextTurnOrdinal(state, targetThread.id),
              preambleBlobSha256: null,
              startCheckpointRef: null,
              endCheckpointRef: null,
              errorKind: null,
              errorDetail: null,
              ...executionRouteOf(targetThread),
              startedAt: ctx.now,
              endedAt: null,
            };
            const userMessage: MessageItem = {
              kind: "message",
              id: msgId,
              threadId: targetThread.id,
              turnId,
              role: "user",
              status: "complete",
              text: promptText,
              ordinal,
              createdAt: ctx.now,
            };
            events.push(
              {
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: null,
                aggregateKind: "turn",
                aggregateId: turnId,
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
                aggregateId: turnId,
                eventType: "MessageStarted",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { item: userMessage, ordinal },
              },
              makeThreadStatusEvent(ctx, command.projectId, targetThread.id, "running"),
            );
            maybeReopenReadyArenaForThread(state, ctx, command.projectId, targetThread.id, events);
            outboxEffects.push({
              id: ctx.nextId(),
              projectId: command.projectId,
              effectType: "START_TURN",
              idempotencyClass: "at-most-once",
              payload: {
                threadId: targetThread.id,
                turnId,
                userMessageId: msgId,
                text: promptText,
              },
            });
            if (planNode && targetThread.planId) {
              const planWasBlocked =
                state.executionPlans[targetThread.planId]?.status === "blocked";
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNode.repoId,
                aggregateKind: "plan",
                aggregateId: targetThread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: targetThread.planId,
                  node: { ...planNode, status: "running" },
                  planStatus: "running",
                },
              });
              if (planWasBlocked) {
                let workingState = applyEventsToState(state, events);
                workingState = launchReadyPlanNodes(
                  workingState,
                  ctx,
                  command.projectId,
                  targetThread.planId,
                  events,
                  outboxEffects,
                );
                return { events, outboxEffects, nextState: workingState };
              }
            }
          } else if (action === "escalate") {
            const coord = findPrimaryCoordinatorThread(state, command.projectId);
            if (!coord) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `No Coordinator thread available in project ${command.projectId} to escalate decision ${decision.id}.`,
              );
            }
            const supersededItemIds = findCoalescableInboxIds(
              state,
              coord.id,
              "worker_failed",
              targetThread.id,
            );
            const supersededSet = new Set(supersededItemIds);
            const pendingCount = countPendingInboxForThread(state, coord.id, supersededSet) + 1;
            const noteSuffix = command.responseNote?.trim()
              ? ` — Human note: ${command.responseNote.trim()}`
              : "";
            const inboxItem: CoordinatorInboxItem = {
              id: ctx.nextId(),
              projectId: command.projectId,
              threadId: coord.id,
              kind: "worker_failed",
              refId: targetThread.id,
              refRev: targetThread.revision,
              wakes: true,
              trustLevel: resolveThreadTrustLevel(state, targetThread.id),
              status: "pending",
              deliveredTurnId: null,
              createdSeq: 0,
              summary: `[escalated] ${targetThread.title}: ${decision.question}${noteSuffix}`,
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
          } else {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Unsupported repair_exhausted action "${action}" on decision ${decision.id}.`,
            );
          }
          break;
        }

        case "question": {
          if (decision.reason === "untrusted_briefing" || decision.reason === "untrusted_triage") {
            if (command.optionId === "act") {
              const coord = findPrimaryCoordinatorThread(state, command.projectId);
              if (!coord) throw new OrchestratorError("NOT_FOUND", "Coordinator missing");
              const refs = decision.evidence?.sources?.map(
                ({ subscriptionId, sourceKind, refId }) => ({
                  subscriptionId: isChatId(subscriptionId) ? subscriptionId : null,
                  sourceKind,
                  refId,
                }),
              );
              const item: CoordinatorInboxItem = {
                id: ctx.nextId(),
                projectId: command.projectId,
                threadId: coord.id,
                kind: "user_message",
                refId: decision.id,
                refRev: 1,
                wakes: true,
                trustLevel: "trusted",
                status: "pending",
                deliveredTurnId: null,
                createdSeq: 0,
                summary: JSON.stringify({
                  decisionId: decision.id,
                  refs,
                  responseNote: command.responseNote,
                }),
              };
              events.push({
                eventId: ctx.nextId(),
                aggregateKind: "thread",
                aggregateId: coord.id,
                eventType: "InboxItemEnqueued",
                eventVersion: 1,
                commandId: ctx.commandId,
                projectId: command.projectId,
                repoId: null,
                createdAt: ctx.now,
                payload: {
                  item,
                  supersededItemIds: [],
                  pendingCount: countPendingInboxForThread(state, coord.id) + 1,
                },
              });
            }
            break;
          }
          if (decision.reason === "goal_proposal" || decision.reason === "subscription_proposal") {
            if (command.optionId === "approve") {
              const change = decision.evidence?.proposedChange;
              if (
                !change ||
                change.projectId !== command.projectId ||
                !(
                  [
                    "CreateSubscription",
                    "UpdateSubscription",
                    "DeleteSubscription",
                    "UpdateGoalDocument",
                  ] as string[]
                ).includes(change.type)
              )
                throw new OrchestratorError("INVALID_STATE", "Invalid proposal");
              if (change.type === "UpdateSubscription" || change.type === "DeleteSubscription") {
                const current = state.subscriptions[change.subscriptionId];
                if (
                  !current ||
                  subscriptionSnapshot(current) !== decision.evidence?.expectedSubscription
                )
                  throw new OrchestratorError(
                    "VERSION_CONFLICT",
                    "Subscription changed. Request a new proposal.",
                  );
              }
              const approved = decideCommand(state, change, ctx);
              events.push(...approved.events);
              outboxEffects.push(...approved.outboxEffects);
            }
            break;
          }
          if (command.recordToDecisionsDoc === true && decision.projectId !== null) {
            const shared = getSharedContext(state, decision.projectId);
            const overallVersion = shared.overallVersion + 1;
            const docVersion = (shared.docs.decisions?.version ?? 0) + 1;
            const entryBody = command.responseNote?.trim()
              ? `${chosenOption.label}\n\n${command.responseNote.trim()}`
              : chosenOption.label;
            const entry: SharedContextEntry = {
              id: ctx.nextId(),
              projectId: decision.projectId,
              docName: "decisions",
              authorRole: "user",
              sourceThreadId: decision.threadId,
              title: decision.question,
              body: entryBody,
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
          }
          const isDismiss = chosenOption.action === "dismiss" || command.optionId === "dismiss";
          const isMarkDone =
            chosenOption.action === "mark_done" || command.optionId === "mark_done";
          if (isMarkDone) {
            const targetId = decision.threadId;
            const target = targetId ? state.threads[targetId] : undefined;
            if (target && target.role === "worker" && target.status !== "archived") {
              const summary =
                command.responseNote?.trim() || target.finishSummary || "Marked completed by user";
              const activeTurn = findActiveTurnForThread(state, target.id);
              const latestTurn = findLatestTurnForThread(state, target.id);
              const postDec = applyEventsToState(state, events);
              const subRes = decide(
                postDec,
                {
                  type: "RecordWorkerFinished",
                  projectId: command.projectId,
                  workerThreadId: target.id,
                  turnId: activeTurn ? activeTurn.id : null,
                  status: "done",
                  summary,
                  nextSteps: null,
                },
                ctx,
              );
              events.push(...subRes.events);
              outboxEffects.push(...subRes.outboxEffects);
              let nextState = subRes.nextState;

              // When VerificationSpec defers task update & Coordinator notification and no turn is active,
              // queue verification immediately so completion proceeds through the verification gate.
              const repoSpec = getRepoVerificationSpec(nextState, target.repoId);
              const updatedTarget = nextState.threads[target.id];
              if (
                repoSpec !== undefined &&
                updatedTarget &&
                !updatedTarget.readOnly &&
                !activeTurn &&
                !hasInflightVerificationForThread(nextState, target.id)
              ) {
                const checkpointRef =
                  updatedTarget.latestCheckpointRef ?? latestTurn?.endCheckpointRef ?? null;
                const planNode =
                  updatedTarget.planId && updatedTarget.planNodeId
                    ? findPlanNode(nextState, updatedTarget.planId, updatedTarget.planNodeId)
                    : undefined;
                const requestedScope: VerificationRequestedScope =
                  planNode?.stage === "contract" ? "contract_partial" : "full_adoptable";
                const planVerificationExtras = resolvePlanVerificationPayloadExtras(
                  nextState,
                  updatedTarget,
                  planNode,
                );
                const runId = ctx.nextId();
                const run = buildQueuedVerificationRun({
                  id: runId,
                  projectId: command.projectId,
                  repoId: repoSpec.repoId,
                  threadId: updatedTarget.id,
                  turnId: latestTurn?.id ?? null,
                  checkpointRef: checkpointRef ?? `refs/anyprojects/manual/${updatedTarget.id}`,
                  specHash: repoSpec.specHash,
                  requestedScope,
                  baseTarget: "local",
                  ...(planVerificationExtras.proofMode !== undefined
                    ? { proofMode: planVerificationExtras.proofMode }
                    : {}),
                  ...(planVerificationExtras.reproCommandIds !== undefined
                    ? { reproCommandIds: planVerificationExtras.reproCommandIds }
                    : {}),
                  startedAt: ctx.now,
                });
                const verifyEvents: DomainEvent[] = [
                  {
                    eventId: ctx.nextId(),
                    projectId: command.projectId,
                    repoId: repoSpec.repoId,
                    aggregateKind: "verification",
                    aggregateId: runId,
                    eventType: "VerificationQueued",
                    eventVersion: 1,
                    commandId: ctx.commandId,
                    createdAt: ctx.now,
                    payload: { run },
                  },
                ];
                events.push(...verifyEvents);
                outboxEffects.push({
                  id: ctx.nextId(),
                  projectId: command.projectId,
                  effectType: "RUN_VERIFICATION",
                  idempotencyClass: "at-most-once",
                  payload: {
                    runId,
                    repoId: repoSpec.repoId,
                    threadId: updatedTarget.id,
                    turnId: latestTurn?.id ?? null,
                    checkpointRef: run.checkpointRef,
                    specHash: repoSpec.specHash,
                    requestedScope,
                    baseTarget: "local",
                    ...(checkpointRef === null ? { captureManualCheckpoint: true } : {}),
                    ...planVerificationExtras,
                  },
                });
                nextState = applyEventsToState(nextState, verifyEvents);
              }

              return { events, outboxEffects, nextState };
            }
            return finalizeDecision(state, events, outboxEffects);
          }
          if (
            decision.reason === "needs_input" &&
            (chosenOption.action === "reply" || command.optionId === "reply") &&
            !command.responseNote?.trim()
          ) {
            throw new OrchestratorError(
              "INVALID_STATE",
              "Response note is required when replying to a worker question",
            );
          }
          const isApplyRouting =
            decision.reason === "routing_recommendation" && isApplyRoutingOption(chosenOption);
          if (isApplyRouting && decision.projectId !== null) {
            const targetOverride = extractRoutingRecommendationOverride(decision, chosenOption);
            if (!targetOverride) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Unable to extract routing override target from routing_recommendation decision ${decision.id}.`,
              );
            }
            const hostProject = state.projects[decision.projectId];
            // 通常は固定した時点で推薦を無効にする。それより前から残る推薦もここで止める。
            if (
              hostProject &&
              resolveSlotPin(targetOverride.slot, hostProject)?.source === "user"
            ) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Slot ${targetOverride.slot} is pinned by the user; dismiss this recommendation or change the pin in Project Settings.`,
              );
            }
            // 世代が変わった時点で推薦を無効にする。それより前から残る推薦もここで止める。
            if (
              hostProject &&
              isStaleRoutingRecommendation(
                decision,
                targetOverride,
                hostProject.id,
                Object.values(state.routingOutcomes),
              )
            ) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `The model behind this ${targetOverride.slot} recommendation has changed; dismiss it and wait for a new recommendation.`,
              );
            }
            if (hostProject) {
              const postDec = applyEventsToState(state, events);
              const subRes = decide(
                postDec,
                {
                  type: "UpdateProjectSettings",
                  projectId: hostProject.id,
                  slotRouteOverrides:
                    slotRouteOverridesFromProfiles(
                      { [targetOverride.slot]: targetOverride.profileId },
                      "recommendation",
                      ctx.now,
                    ) ?? {},
                },
                ctx,
              );
              events.push(...subRes.events);
              outboxEffects.push(...subRes.outboxEffects);
              return { events, outboxEffects, nextState: subRes.nextState };
            }
          }
          if (decision.reason === ROUTING_UPDATE_PROPOSAL_DECISION_REASON) {
            if (isDismiss) return finalizeDecision(state, events, outboxEffects);
            const parsed = parseRoutingUpdatePatch(decision.evidence?.routingPatch);
            if (!parsed.ok || decision.projectId === null) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Decision ${decision.id} has no valid routing patch${parsed.ok ? "" : `: ${parsed.error}`}`,
              );
            }
            const hostProject = state.projects[decision.projectId];
            if (!hostProject) {
              throw new OrchestratorError("NOT_FOUND", `Project ${decision.projectId} not found`);
            }
            const applied = decide(
              applyEventsToState(state, events),
              {
                type: "UpdateProjectSettings",
                projectId: decision.projectId,
                slotRouteOverrides: routingUpdateToOverridesPatch(parsed.value, hostProject),
              },
              ctx,
            );
            return {
              events: [...events, ...applied.events],
              outboxEffects: [...outboxEffects, ...applied.outboxEffects],
              nextState: applied.nextState,
            };
          }
          if (!isDismiss) {
            const resolutionText = buildDecisionAnswerPromptText({
              decision,
              chosenOptionId: command.optionId,
              responseNote: command.responseNote ?? null,
              recordedToDecisionsDoc: command.recordToDecisionsDoc === true,
            });
            let workingState = applyEventsToState(state, events);
            const restoredPlanIds = new Set<string>();
            const restoredNodeKeys = new Set<string>();
            for (const tid of decision.blockingScope.blockedThreadIds) {
              const target = workingState.threads[tid];
              if (
                !target ||
                target.projectId !== command.projectId ||
                target.status === "archived" ||
                findActiveTurnForThread(workingState, tid)
              ) {
                continue;
              }
              assertFolderWriterAvailable(workingState, target);
              const turnId = ctx.nextId();
              const msgId = ctx.nextId();
              const ordinal = getNextOrdinal(workingState, tid);
              const turn: Turn = {
                id: turnId,
                threadId: tid,
                engineSessionId: null,
                triggerKind: "user",
                trustLevel: resolveThreadTrustLevel(workingState, tid),
                status: "requested",
                ordinal: getNextTurnOrdinal(workingState, tid),
                preambleBlobSha256: null,
                startCheckpointRef: null,
                endCheckpointRef: null,
                errorKind: null,
                errorDetail: null,
                ...executionRouteOf(target),
                startedAt: ctx.now,
                endedAt: null,
              };
              const userMessage: MessageItem = {
                kind: "message",
                id: msgId,
                threadId: tid,
                turnId,
                role: "user",
                status: "complete",
                text: resolutionText,
                ordinal,
                createdAt: ctx.now,
              };
              const turnEvents: DomainEvent[] = [
                {
                  eventId: ctx.nextId(),
                  projectId: command.projectId,
                  repoId: null,
                  aggregateKind: "turn",
                  aggregateId: turnId,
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
                  aggregateId: turnId,
                  eventType: "MessageStarted",
                  eventVersion: 1,
                  commandId: ctx.commandId,
                  createdAt: ctx.now,
                  payload: { item: userMessage, ordinal },
                },
                makeThreadStatusEvent(ctx, command.projectId, tid, "running"),
              ];
              const targetNode = findPlanNode(workingState, target.planId, target.planNodeId);
              if (
                targetNode &&
                target.planId &&
                (targetNode.status === "blocked" ||
                  workingState.executionPlans[target.planId]?.status === "blocked")
              ) {
                const planWasBlocked =
                  workingState.executionPlans[target.planId]?.status === "blocked" &&
                  !restoredPlanIds.has(target.planId);
                restoredPlanIds.add(target.planId);
                restoredNodeKeys.add(`${target.planId}:${targetNode.nodeId}`);
                turnEvents.push({
                  eventId: ctx.nextId(),
                  projectId: command.projectId,
                  repoId: targetNode.repoId,
                  aggregateKind: "plan",
                  aggregateId: target.planId,
                  eventType: "ExecutionPlanNodeUpdated",
                  eventVersion: 1,
                  commandId: ctx.commandId,
                  createdAt: ctx.now,
                  payload: {
                    planId: target.planId,
                    node: { ...targetNode, status: "running" },
                    ...(planWasBlocked ? { planStatus: "running" as const } : {}),
                  },
                });
              }
              maybeReopenReadyArenaForThread(workingState, ctx, command.projectId, tid, turnEvents);
              events.push(...turnEvents);
              workingState = applyEventsToState(workingState, turnEvents);
              outboxEffects.push({
                id: ctx.nextId(),
                projectId: command.projectId,
                effectType: "START_TURN",
                idempotencyClass: "at-most-once",
                payload: {
                  threadId: tid,
                  turnId,
                  userMessageId: msgId,
                  text: resolutionText,
                },
              });
            }
            if (decision.blockingScope.blockedNodeIds.length > 0) {
              const blockedNodeIdSet = new Set(decision.blockingScope.blockedNodeIds);
              const scopedPlanIds = new Set<string>();
              const scopedNodeKeys = new Set<string>();
              for (const tid of decision.blockingScope.blockedThreadIds) {
                const blockedThread = workingState.threads[tid];
                if (blockedThread?.planId) {
                  scopedPlanIds.add(blockedThread.planId);
                  if (blockedThread.planNodeId && blockedNodeIdSet.has(blockedThread.planNodeId)) {
                    scopedNodeKeys.add(`${blockedThread.planId}:${blockedThread.planNodeId}`);
                  }
                }
              }
              if (decision.threadId) {
                const ownerThread = workingState.threads[decision.threadId];
                if (ownerThread?.planId) {
                  scopedPlanIds.add(ownerThread.planId);
                }
              }
              if (workingState.executionPlans[decision.sourceRefId]) {
                scopedPlanIds.add(decision.sourceRefId);
              }
              for (const [planId, planNodes] of Object.entries(workingState.executionPlanNodes)) {
                const plan = workingState.executionPlans[planId];
                if (!plan || plan.projectId !== command.projectId) {
                  continue;
                }
                if (scopedPlanIds.size > 0 && !scopedPlanIds.has(planId)) {
                  continue;
                }
                for (const pNode of planNodes) {
                  const key = `${planId}:${pNode.nodeId}`;
                  const matchesTarget =
                    scopedNodeKeys.size > 0
                      ? scopedNodeKeys.has(key)
                      : blockedNodeIdSet.has(pNode.nodeId);
                  if (matchesTarget && pNode.status === "blocked" && !restoredNodeKeys.has(key)) {
                    const planWasBlocked =
                      plan.status === "blocked" && !restoredPlanIds.has(planId);
                    restoredPlanIds.add(planId);
                    restoredNodeKeys.add(key);
                    const restoreEv: DomainEvent = {
                      eventId: ctx.nextId(),
                      projectId: command.projectId,
                      repoId: pNode.repoId,
                      aggregateKind: "plan",
                      aggregateId: planId,
                      eventType: "ExecutionPlanNodeUpdated",
                      eventVersion: 1,
                      commandId: ctx.commandId,
                      createdAt: ctx.now,
                      payload: {
                        planId,
                        node: { ...pNode, status: "running" },
                        ...(planWasBlocked ? { planStatus: "running" as const } : {}),
                      },
                    };
                    events.push(restoreEv);
                    workingState = applyEventsToState(workingState, [restoreEv]);
                  }
                }
              }
            }
            for (const restoredPlanId of restoredPlanIds) {
              workingState = launchReadyPlanNodes(
                workingState,
                ctx,
                command.projectId,
                restoredPlanId,
                events,
                outboxEffects,
              );
            }
            return { events, outboxEffects, nextState: workingState };
          }
          break;
        }

        case "failover": {
          const suggestion = state.failoverSuggestions[decision.sourceRefId];
          if (suggestion && suggestion.status === "pending") {
            const postDec = applyEventsToState(state, events);
            const subRes = decide(
              postDec,
              chosenOption.action === "dismiss" || command.optionId === "dismiss"
                ? {
                    type: "DismissFailover",
                    projectId: command.projectId,
                    suggestionId: suggestion.id,
                  }
                : {
                    type: "AcceptFailover",
                    projectId: command.projectId,
                    suggestionId: suggestion.id,
                  },
              ctx,
            );
            events.push(...subRes.events);
            outboxEffects.push(...subRes.outboxEffects);
            return { events, outboxEffects, nextState: subRes.nextState };
          }
          break;
        }

        case "context_proposal": {
          const shared = getSharedContext(state, command.projectId);
          const proposal = shared.proposals.find((p) => p.id === decision.sourceRefId);
          if (proposal && proposal.status === "pending") {
            const postDec = applyEventsToState(state, events);
            const subRes = decide(
              postDec,
              {
                type: "ReviewContextProposal",
                projectId: command.projectId,
                proposalId: proposal.id,
                decision:
                  chosenOption.action === "accept" || command.optionId === "accept"
                    ? "accept"
                    : "reject",
                reviewerRole: "user",
              },
              ctx,
            );
            events.push(...subRes.events);
            outboxEffects.push(...subRes.outboxEffects);
            return { events, outboxEffects, nextState: subRes.nextState };
          }
          break;
        }

        case "adopt": {
          const action = chosenOption.action ?? command.optionId;
          const targetThread = decision.threadId ? state.threads[decision.threadId] : undefined;
          const arena =
            state.arenas[decision.sourceRefId] ??
            (targetThread?.arenaGroupId && isUnsettledArenaParticipant(state, targetThread)
              ? state.arenas[targetThread.arenaGroupId]
              : undefined);
          if (arena) {
            if (action === "discard") {
              if (arena.status !== "ready") {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Arena ${arena.id} is not ready to discard (status="${arena.status}").`,
                );
              }
              const postDec = applyEventsToState(state, events);
              const subRes = decide(
                postDec,
                { type: "DiscardArena", projectId: command.projectId, arenaGroupId: arena.id },
                ctx,
              );
              events.push(...subRes.events);
              outboxEffects.push(...subRes.outboxEffects);
              return { events, outboxEffects, nextState: subRes.nextState };
            }
            if (command.optionId.startsWith("adopt:") || action === "adopt") {
              if (command.gitActionCompleted !== true) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Arena adopt decision ${decision.id} must execute through the verified Arena adoption handler (Git action not completed).`,
                );
              }
              if (arena.status !== "ready") {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Arena ${arena.id} is not ready to adopt (status="${arena.status}").`,
                );
              }
              const winnerThreadId = command.optionId.startsWith("adopt:")
                ? command.optionId.slice("adopt:".length)
                : (decision.threadId ?? "");
              const postDec = applyEventsToState(state, events);
              const subRes = decide(
                postDec,
                {
                  type: "AdoptArenaWinner",
                  projectId: command.projectId,
                  arenaGroupId: arena.id,
                  winnerThreadId,
                },
                ctx,
              );
              events.push(...subRes.events);
              outboxEffects.push(...subRes.outboxEffects);
              return { events, outboxEffects, nextState: subRes.nextState };
            }
            throw new OrchestratorError(
              "INVALID_STATE",
              `Unsupported arena adopt action "${action}" on decision ${decision.id}.`,
            );
          }

          const trainAdoptTarget = state.integrationTrains[decision.sourceRefId];
          if (trainAdoptTarget) {
            if (action === "discard") {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: trainAdoptTarget.repoId,
                aggregateKind: "verification",
                aggregateId: trainAdoptTarget.id,
                eventType: "IntegrationTrainUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  train: {
                    ...trainAdoptTarget,
                    status: "cancelled",
                    updatedAt: ctx.now,
                  },
                },
              });
              break;
            }
            if (
              action === "merge" ||
              action === "merge_local" ||
              action === "pr" ||
              action === "create_pr"
            ) {
              if (command.gitActionCompleted !== true) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `IntegrationTrain adopt decision ${decision.id} cannot resolve as "${action}" before verified Git adoption completes.`,
                );
              }
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: trainAdoptTarget.repoId,
                aggregateKind: "verification",
                aggregateId: trainAdoptTarget.id,
                eventType: "IntegrationTrainUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  train: {
                    ...trainAdoptTarget,
                    status: "adopted",
                    updatedAt: ctx.now,
                  },
                },
              });
              break;
            }
          }

          const crossRepoPlanTarget = state.executionPlans[decision.sourceRefId];
          if (crossRepoPlanTarget && decision.reason === "cross_repo_plan_verified") {
            if (action === "discard") {
              break;
            }
            if (
              action === "merge" ||
              action === "merge_local" ||
              action === "pr" ||
              action === "create_pr" ||
              action === "create_linked_prs"
            ) {
              if (command.gitActionCompleted !== true) {
                throw new OrchestratorError(
                  "INVALID_STATE",
                  `Cross-repo adopt decision ${decision.id} cannot resolve as "${action}" before verified Git adoption completes.`,
                );
              }
              const planNodes = state.executionPlanNodes[crossRepoPlanTarget.id] ?? [];
              const adoptedThreadIds = planNodes
                .filter(
                  (n) => n.status !== "cancelled" && n.stage !== "audit" && n.assignedThreadId,
                )
                .map((n) => n.assignedThreadId as string);
              if (action === "merge" || action === "merge_local") {
                emitThreadsAndTasksMerged(state, ctx, command.projectId, adoptedThreadIds, events);
              }
              emitAdoptedRoutingOutcomes(state, ctx, command.projectId, adoptedThreadIds, events);
              break;
            }
          }

          if (!decision.threadId || !targetThread) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Adopt decision ${decision.id} is missing target thread.`,
            );
          }
          if (action === "merge" || action === "merge_local") {
            if (command.gitActionCompleted !== true) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Adopt decision ${decision.id} cannot resolve as "${action}" before the verified Git merge completes.`,
              );
            }
            if (targetThread.status !== "archived" && targetThread.status !== "completed") {
              events.push(
                makeThreadStatusEvent(ctx, command.projectId, targetThread.id, "completed"),
              );
            }
            const task = findAssignedTask(state, command.projectId, decision.threadId);
            if (task && task.status !== "merged" && task.status !== "cancelled") {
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
                  task: { ...task, status: "merged", updatedAt: ctx.now },
                },
              });
            }
            emitAdoptedRoutingOutcomes(state, ctx, command.projectId, [targetThread.id], events);
          } else if (action === "pr" || action === "create_pr") {
            if (command.gitActionCompleted !== true) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Adopt decision ${decision.id} cannot resolve as "${action}" before the verified PR push completes.`,
              );
            }
          } else if (action === "steer") {
            const promptText = command.responseNote?.trim() ?? "";
            if (promptText.length === 0) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Steering worker ${targetThread.id} requires a non-empty responseNote.`,
              );
            }
            if (targetThread.status === "archived") {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Cannot steer archived thread ${targetThread.id}.`,
              );
            }
            assertFolderWriterAvailable(state, targetThread);
            if (findActiveTurnForThread(state, targetThread.id)) {
              throw new OrchestratorError(
                "THREAD_BUSY",
                `Cannot steer thread ${targetThread.id} while an active turn is running.`,
              );
            }
            invalidatePendingVerificationApprovals(
              state,
              ctx,
              targetThread.id,
              "decision_steer_started",
              events,
            );
            invalidateAffectedIntegrationTrainsForThread(
              state,
              ctx,
              targetThread.id,
              "decision_steer_started",
              events,
            );
            const turnId = ctx.nextId();
            const msgId = ctx.nextId();
            const ordinal = getNextOrdinal(state, targetThread.id);
            const turn: Turn = {
              id: turnId,
              threadId: targetThread.id,
              engineSessionId: null,
              triggerKind: "user",
              trustLevel: resolveThreadTrustLevel(state, targetThread.id),
              status: "requested",
              ordinal: getNextTurnOrdinal(state, targetThread.id),
              preambleBlobSha256: null,
              startCheckpointRef: null,
              endCheckpointRef: null,
              errorKind: null,
              errorDetail: null,
              ...executionRouteOf(targetThread),
              startedAt: ctx.now,
              endedAt: null,
            };
            const userMessage: MessageItem = {
              kind: "message",
              id: msgId,
              threadId: targetThread.id,
              turnId,
              role: "user",
              status: "complete",
              text: promptText,
              ordinal,
              createdAt: ctx.now,
            };
            events.push(
              {
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: null,
                aggregateKind: "turn",
                aggregateId: turnId,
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
                aggregateId: turnId,
                eventType: "MessageStarted",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { item: userMessage, ordinal },
              },
              makeThreadStatusEvent(ctx, command.projectId, targetThread.id, "running"),
            );
            const steerPlanNode = findPlanNode(state, targetThread.planId, targetThread.planNodeId);
            if (
              steerPlanNode &&
              targetThread.planId &&
              state.executionPlans[targetThread.planId]?.status === "completed"
            ) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: steerPlanNode.repoId,
                aggregateKind: "plan",
                aggregateId: targetThread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: targetThread.planId,
                  node: steerPlanNode,
                  planStatus: "running",
                },
              });
            }
            maybeReopenReadyArenaForThread(state, ctx, command.projectId, targetThread.id, events);
            outboxEffects.push({
              id: ctx.nextId(),
              projectId: command.projectId,
              effectType: "START_TURN",
              idempotencyClass: "at-most-once",
              payload: {
                threadId: targetThread.id,
                turnId,
                userMessageId: msgId,
                text: promptText,
              },
            });
          } else if (action === "discard") {
            const task = findAssignedTask(state, command.projectId, decision.threadId);
            if (task && task.status !== "merged" && task.status !== "cancelled") {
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
                  task: { ...task, status: "cancelled", updatedAt: ctx.now },
                },
              });
            }
          } else {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Unsupported adopt action "${action}" on decision ${decision.id}.`,
            );
          }
          break;
        }

        case "plan_approval": {
          const plan = state.executionPlans[decision.sourceRefId];
          if (!plan || plan.projectId !== command.projectId) {
            throw new OrchestratorError(
              "NOT_FOUND",
              `ExecutionPlan ${decision.sourceRefId} not found in project ${command.projectId}`,
            );
          }
          const planNodes = state.executionPlanNodes[plan.id] ?? [];
          const pendingPatch = decision.evidence?.planPatch ?? null;
          const isApprove = chosenOption.action === "approve" || command.optionId === "approve";
          if (isApprove) {
            let effectivePlan = plan;
            let effectiveNodes: readonly ExecutionPlanNode[] = planNodes;
            if (pendingPatch) {
              if (plan.revision !== pendingPatch.baseRevision) {
                throw new OrchestratorError(
                  "VERSION_CONFLICT",
                  `Plan revision changed since patch proposal on ${plan.id}: expected ${pendingPatch.baseRevision}, current is ${plan.revision}`,
                );
              }
              const patchApplied = buildValidatedPlanPatchResult({
                state,
                projectId: command.projectId,
                plan,
                existingNodes: planNodes,
                addNodes: pendingPatch.addNodes.map((n) => ({
                  nodeId: n.nodeId,
                  stage: n.stage,
                  title: n.title,
                  prompt: n.prompt,
                  ...(n.repoId !== undefined && n.repoId !== null ? { repoId: n.repoId } : {}),
                  ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
                  ...(n.scopeHints !== undefined ? { scopeHints: n.scopeHints } : {}),
                  ...(n.lockUpstreamTests !== undefined
                    ? { lockUpstreamTests: n.lockUpstreamTests }
                    : {}),
                  ...(n.requestedSlot !== undefined ? { requestedSlot: n.requestedSlot } : {}),
                  ...(n.proofMode !== undefined ? { proofMode: n.proofMode } : {}),
                  ...(n.reproCommandIds !== undefined
                    ? { reproCommandIds: n.reproCommandIds }
                    : {}),
                })),
                cancelNodeIds: pendingPatch.cancelNodeIds,
              });
              effectivePlan = {
                ...plan,
                revision: plan.revision + 1,
                permissionEnvelope: {
                  ...plan.permissionEnvelope,
                  allowedRepoIds: patchApplied.updatedAllowedRepoIds,
                  allowedVerificationSpecHashes: patchApplied.updatedSpecHashes,
                },
                updatedAt: ctx.now,
              };
              effectiveNodes = patchApplied.mergedNodes;
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: null,
                aggregateKind: "plan",
                aggregateId: plan.id,
                eventType: "ExecutionPlanPatched",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  plan: effectivePlan,
                  nodes: [...patchApplied.mergedNodes],
                  reason: pendingPatch.reason,
                },
              });
            }
            const mergedEnvelope: PermissionEnvelope = {
              ...effectivePlan.permissionEnvelope,
              extraAllowedCommands: mergeExtraAllowedCommands(
                effectivePlan.permissionEnvelope.extraAllowedCommands,
                command.extraAllowedCommands,
              ),
            };
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "plan",
              aggregateId: effectivePlan.id,
              eventType: "ExecutionPlanApproved",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                planId: effectivePlan.id,
                revision: effectivePlan.revision,
                permissionEnvelope: mergedEnvelope,
                approvedAt: ctx.now,
              },
            });
            if (pendingPatch) {
              const cancelIdSet = new Set(
                pendingPatch.cancelNodeIds.map((id) => id.trim()).filter((id) => id.length > 0),
              );
              if (cancelIdSet.size > 0) {
                for (const node of planNodes) {
                  if (!cancelIdSet.has(node.nodeId) || !node.assignedThreadId) {
                    continue;
                  }
                  for (const kind of [
                    "question",
                    "repair_exhausted",
                    "permission",
                    "adopt",
                  ] as const) {
                    for (const staleDec of findPendingDecisionsByThreadAndKind(
                      state,
                      node.assignedThreadId,
                      kind,
                    )) {
                      if (staleDec.id !== decision.id) {
                        emitInvalidateDecision(
                          ctx,
                          staleDec,
                          "superseded",
                          "plan_node_cancelled",
                          events,
                        );
                      }
                    }
                  }
                }
                for (const train of Object.values(state.integrationTrains)) {
                  if (
                    train.projectId !== command.projectId ||
                    train.planId !== effectivePlan.id ||
                    !train.targetNodeId ||
                    !cancelIdSet.has(train.targetNodeId)
                  ) {
                    continue;
                  }
                  for (const kind of ["repair_exhausted", "permission", "adopt"] as const) {
                    const staleTrainDec = findPendingDecisionBySourceRef(state, kind, train.id);
                    if (staleTrainDec && staleTrainDec.id !== decision.id) {
                      emitInvalidateDecision(
                        ctx,
                        staleTrainDec,
                        "superseded",
                        "plan_node_cancelled",
                        events,
                      );
                    }
                  }
                }
              }
              if (pendingPatch.addNodes.length > 0 || !isMultiRepoExecutionPlan(effectiveNodes)) {
                const prevCrossAdopt = findPendingDecisionBySourceRef(
                  state,
                  "adopt",
                  effectivePlan.id,
                );
                if (prevCrossAdopt && prevCrossAdopt.reason === "cross_repo_plan_verified") {
                  emitInvalidateDecision(ctx, prevCrossAdopt, "superseded", "plan_patched", events);
                }
              }
            }
            const approvedState = applyEventsToState(state, events);
            let workingState = launchReadyPlanNodes(
              approvedState,
              ctx,
              command.projectId,
              effectivePlan.id,
              events,
              outboxEffects,
            );
            if (pendingPatch) {
              const workingNodes = workingState.executionPlanNodes[effectivePlan.id] ?? [];
              if (!isMultiRepoExecutionPlan(workingNodes)) {
                const adoptEvents: DomainEvent[] = [];
                for (const node of workingNodes) {
                  if (
                    node.status !== "verified" ||
                    node.stage !== "implement" ||
                    !node.assignedThreadId ||
                    hasDownstreamAuditNode(workingState, effectivePlan.id, node.nodeId)
                  ) {
                    continue;
                  }
                  const thread = workingState.threads[node.assignedThreadId];
                  if (!thread || isUnsettledArenaParticipant(workingState, thread)) {
                    continue;
                  }
                  const verifiedRun = findLatestPassedVerificationRunForThread(
                    workingState,
                    thread,
                    node.verifiedRunId,
                    true,
                  );
                  if (
                    !verifiedRun ||
                    isThreadAdopted(workingState, command.projectId, thread, verifiedRun) ||
                    findPendingDecisionsByThreadAndKind(workingState, thread.id, "adopt").length > 0
                  ) {
                    continue;
                  }
                  emitUpsertDecisionEvent(
                    ctx,
                    buildAdoptDecisionForVerification(
                      workingState,
                      ctx,
                      thread,
                      verifiedRun,
                      resolveThreadTrustLevel(workingState, thread.id, verifiedRun.turnId),
                    ),
                    adoptEvents,
                  );
                }
                if (adoptEvents.length > 0) {
                  events.push(...adoptEvents);
                  workingState = applyEventsToState(workingState, adoptEvents);
                }
              }
              workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
                workingState,
                ctx,
                command.projectId,
                effectivePlan.id,
                events,
              );
            }
            return { events, outboxEffects, nextState: workingState };
          }

          // Reject -> for active-plan deferred patches, discard only the patch proposal;
          // for awaiting_approval plans, cancel the unapproved plan & nodes.
          const isDeferredPatchReject =
            pendingPatch !== null ||
            (decision.reason === "plan_patch" && plan.status !== "awaiting_approval");
          if (!isDeferredPatchReject) {
            let setPlanCancelled = false;
            for (const node of planNodes) {
              if (node.status !== "cancelled") {
                events.push({
                  eventId: ctx.nextId(),
                  projectId: command.projectId,
                  repoId: node.repoId,
                  aggregateKind: "plan",
                  aggregateId: plan.id,
                  eventType: "ExecutionPlanNodeUpdated",
                  eventVersion: 1,
                  commandId: ctx.commandId,
                  createdAt: ctx.now,
                  payload: {
                    planId: plan.id,
                    node: { ...node, status: "cancelled" },
                    ...(!setPlanCancelled ? { planStatus: "cancelled" as const } : {}),
                  },
                });
                setPlanCancelled = true;
              }
            }
            if (!setPlanCancelled && planNodes[0]) {
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNodes[0].repoId,
                aggregateKind: "plan",
                aggregateId: plan.id,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: plan.id,
                  node: planNodes[0],
                  planStatus: "cancelled",
                },
              });
            }
          }
          break;
        }
      }

      return finalizeDecision(state, events, outboxEffects);
    }

    case "ObserveRepositoryBase": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const repo = selectGitRepository(state, command.projectId, command.repoId);
      if (!repo) {
        throw new OrchestratorError("NOT_FOUND", `Repository ${command.repoId} not found`);
      }
      const previousBaseSha = state.repoBaseShaByRepoId[repo.id] ?? null;
      if (previousBaseSha === command.currentBaseSha) {
        return finalizeDecision(state, events, outboxEffects);
      }
      const observedAt = command.observedAt ?? ctx.now;
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repo.id,
        aggregateKind: "project",
        aggregateId: repo.id,
        eventType: "RepositoryBaseAdvanced",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: observedAt,
        payload: {
          repoId: repo.id,
          baseBranch: command.baseBranch,
          baseRef: command.baseRef,
          previousBaseSha,
          currentBaseSha: command.currentBaseSha,
          observedAt,
        },
      });

      const repoSpec = getRepoVerificationSpec(state, repo.id);
      const threadIds = Object.keys(state.threads).sort();
      for (const tid of threadIds) {
        const thread = state.threads[tid];
        if (
          !thread ||
          thread.projectId !== command.projectId ||
          thread.repoId !== repo.id ||
          thread.status === "archived" ||
          !thread.latestCheckpointRef
        ) {
          continue;
        }

        const pendingAdopt = findPendingDecisionsByThreadAndKind(state, tid, "adopt");
        const planNode = findPlanNode(state, thread.planId, thread.planNodeId);
        // Contract nodes freeze their checkpoint & locked tests once verified; never auto-reverify.
        if (planNode?.stage === "contract") {
          continue;
        }
        if (findActiveTurnForThread(state, tid) || hasInflightVerificationForThread(state, tid)) {
          continue;
        }

        let latestMatchingRun: VerificationRun | undefined;
        for (const runId in state.verificationRuns) {
          const run = state.verificationRuns[runId];
          if (
            !run ||
            run.threadId !== tid ||
            isIntegrationTrainRun(run) ||
            run.checkpointRef !== thread.latestCheckpointRef
          ) {
            continue;
          }
          if (!latestMatchingRun || run.startedAt >= latestMatchingRun.startedAt) {
            latestMatchingRun = run;
          }
        }

        if (
          latestMatchingRun?.status !== "passed" ||
          !latestMatchingRun.adoptable ||
          latestMatchingRun.baseSha === command.currentBaseSha
        ) {
          continue;
        }
        // §2.4: Only re-verify waiting, unadopted candidate threads.
        if (isThreadAdopted(state, command.projectId, thread, latestMatchingRun)) {
          continue;
        }

        for (const dec of pendingAdopt) {
          emitInvalidateDecision(ctx, dec, "superseded", "base_advanced", events);
        }

        const effectiveTrust = resolveThreadTrustLevel(state, tid, latestMatchingRun.turnId);
        const qualifiesForAutoReverify =
          repoSpec !== undefined &&
          effectiveTrust === "trusted" &&
          !latestMatchingRun.testDelta.verificationSurfaceTouched &&
          latestMatchingRun.sandboxMode === "os_sandbox";

        if (qualifiesForAutoReverify) {
          const runId = ctx.nextId();
          const planVerificationExtras = resolvePlanVerificationPayloadExtras(
            state,
            thread,
            planNode,
          );
          const inheritedProof = resolveInheritedProofExtras(
            planVerificationExtras,
            latestMatchingRun,
          );
          const newRun = buildQueuedVerificationRun({
            id: runId,
            projectId: command.projectId,
            repoId: repo.id,
            threadId: tid,
            turnId: null,
            checkpointRef: thread.latestCheckpointRef,
            specHash: repoSpec.specHash,
            requestedScope: "full_adoptable",
            baseRef: command.baseRef,
            baseTarget: "local",
            ...(inheritedProof.proofMode !== undefined
              ? { proofMode: inheritedProof.proofMode }
              : {}),
            ...(inheritedProof.reproCommandIds !== undefined
              ? { reproCommandIds: inheritedProof.reproCommandIds }
              : {}),
            startedAt: ctx.now,
          });
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: repo.id,
            aggregateKind: "verification",
            aggregateId: runId,
            eventType: "VerificationQueued",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: { run: newRun },
          });
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "RUN_VERIFICATION",
            idempotencyClass: "at-most-once",
            payload: {
              runId,
              repoId: repo.id,
              threadId: tid,
              turnId: null,
              checkpointRef: thread.latestCheckpointRef,
              specHash: repoSpec.specHash,
              requestedScope: "full_adoptable",
              baseTarget: "local",
              baseRef: command.baseRef,
              captureManualCheckpoint: false,
              ...planVerificationExtras,
              ...inheritedProof,
            },
          });
        }
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordVerificationStarted": {
      const existing = state.verificationRuns[command.runId];
      if (!existing || existing.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `VerificationRun ${command.runId} not found in project ${command.projectId}`,
        );
      }
      if (!isVerificationRunInflight(existing.status)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `VerificationRun ${existing.id} cannot start from status "${existing.status}"`,
        );
      }
      const startedAt = command.startedAt ?? ctx.now;
      if (command.manualCheckpointCaptured && command.checkpointRef) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: command.repoId,
          aggregateKind: "thread",
          aggregateId: command.threadId,
          eventType: "ManualCheckpointCaptured",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: startedAt,
          payload: {
            threadId: command.threadId,
            repoId: command.repoId,
            checkpointRef: command.checkpointRef,
            headTreeHash: command.headTreeHash,
            capturedAt: startedAt,
          },
        });
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.repoId,
        aggregateKind: "verification",
        aggregateId: existing.id,
        eventType: "VerificationStarted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: startedAt,
        payload: {
          runId: existing.id,
          threadId: command.threadId,
          repoId: command.repoId,
          baseRef: command.baseRef,
          baseSha: command.baseSha,
          headTreeHash: command.headTreeHash,
          ...(command.checkpointRef ? { checkpointRef: command.checkpointRef } : {}),
          startedAt,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequestVerificationApproval": {
      const existing = state.verificationRuns[command.runId];
      if (!existing || existing.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `VerificationRun ${command.runId} not found in project ${command.projectId}`,
        );
      }
      if (existing.status !== "queued" && existing.status !== "running") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `VerificationRun ${existing.id} cannot request approval from status "${existing.status}"`,
        );
      }
      const thread = state.threads[command.threadId];
      const trustLevel = resolveThreadTrustLevel(state, command.threadId, existing.turnId);
      const isUnsandboxed = command.sandboxMode === "human_approved_unsandboxed";
      const riskLevel = isUnsandboxed
        ? "critical"
        : trustLevel === "untrusted" || command.testDelta.verificationSurfaceTouched
          ? "high"
          : "medium";
      const recommendedOptionId =
        trustLevel === "untrusted" || isUnsandboxed || command.testDelta.verificationSurfaceTouched
          ? null
          : "approve";
      const decisionId = command.decisionId ?? ctx.nextId();

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.repoId,
        aggregateKind: "verification",
        aggregateId: existing.id,
        eventType: "VerificationApprovalRequested",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          runId: existing.id,
          threadId: command.threadId,
          repoId: command.repoId,
          mergedTreeHash: command.mergedTreeHash,
          verifiedCommitSha: command.verifiedCommitSha,
          testDelta: command.testDelta,
          sandboxMode: command.sandboxMode,
          reason: command.reason,
          decisionId,
        },
      });
      emitUpsertDecisionEvent(
        ctx,
        {
          id: decisionId,
          projectId: command.projectId,
          threadId: command.threadId,
          kind: "permission",
          status: "pending",
          trustLevel,
          sourceRefId: existing.id,
          riskLevel,
          reason: command.reason,
          question: isUnsandboxed
            ? `Approve UNSANDBOXED verification run for "${thread?.title ?? command.threadId}"?`
            : `Approve verification execution for "${thread?.title ?? command.threadId}" (${command.reason})?`,
          options: [
            {
              id: "approve",
              label: isUnsandboxed ? "Approve unsandboxed execution" : "Approve verification",
              consequenceSummary: command.reason,
              riskLevel,
              action: "approve",
            },
            {
              id: "deny",
              label: "Deny verification",
              consequenceSummary: "Reject verification and halt adoption",
              riskLevel: "low",
              action: "deny",
            },
          ],
          recommendedOptionId,
          evidence: {
            verificationRunId: existing.id,
            baseSha: command.baseSha,
            headTreeHash: command.headTreeHash,
            mergedTreeHash: command.mergedTreeHash,
            summary: command.reason,
          },
          blockingScope: buildBlockingScope(
            state,
            command.projectId,
            [command.threadId],
            thread?.planNodeId ? [thread.planNodeId] : [],
          ),
          defaultOnIdle: "hold_blocked_continue_others",
          chosenOptionId: null,
          responseNote: null,
          createdAt: ctx.now,
          resolvedAt: null,
        },
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordVerificationResult": {
      const existing = state.verificationRuns[command.runId];
      if (!existing || existing.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `VerificationRun ${command.runId} not found in project ${command.projectId}`,
        );
      }
      if (!isVerificationRunInflight(existing.status)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `VerificationRun ${existing.id} is already terminal (${existing.status})`,
        );
      }
      if (existing.threadId !== command.threadId) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `VerificationRun ${existing.id} belongs to thread ${existing.threadId}, not ${command.threadId}`,
        );
      }
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }

      const testDelta = command.testDelta ?? existing.testDelta;
      const mergedTreeHash =
        command.mergedTreeHash !== undefined ? command.mergedTreeHash : existing.mergedTreeHash;
      const adoptable =
        command.status === "passed" &&
        existing.requestedScope === "full_adoptable" &&
        mergedTreeHash !== null &&
        !testDelta.upstreamLockedTestsTouched;
      const endedAt = command.endedAt ?? ctx.now;
      const recordedRun: VerificationRun = {
        ...existing,
        baseRef: command.baseRef !== undefined ? command.baseRef : existing.baseRef,
        baseSha: command.baseSha !== undefined ? command.baseSha : existing.baseSha,
        headTreeHash:
          command.headTreeHash !== undefined ? command.headTreeHash : existing.headTreeHash,
        mergedTreeHash,
        verifiedCommitSha:
          command.verifiedCommitSha !== undefined
            ? command.verifiedCommitSha
            : existing.verifiedCommitSha,
        adoptable,
        executedCommandIds: command.executedCommandIds ?? existing.executedCommandIds,
        status: command.status,
        failureKind: command.failureKind !== undefined ? command.failureKind : existing.failureKind,
        exitCode: command.exitCode !== undefined ? command.exitCode : existing.exitCode,
        failedCommandId:
          command.failedCommandId !== undefined
            ? command.failedCommandId
            : existing.failedCommandId,
        errorKind: command.errorKind !== undefined ? command.errorKind : existing.errorKind,
        logBlobSha256:
          command.logBlobSha256 !== undefined ? command.logBlobSha256 : existing.logBlobSha256,
        logDigest: command.logDigest !== undefined ? command.logDigest : existing.logDigest,
        testDelta,
        conflictingFiles: command.conflictingFiles ?? existing.conflictingFiles,
        sandboxMode: command.sandboxMode !== undefined ? command.sandboxMode : existing.sandboxMode,
        envFingerprint:
          command.envFingerprint !== undefined ? command.envFingerprint : existing.envFingerprint,
        ...(command.redGreenProof !== undefined
          ? { redGreenProof: command.redGreenProof }
          : existing.redGreenProof !== undefined
            ? { redGreenProof: existing.redGreenProof }
            : {}),
        ...(command.harvestWarnings !== undefined
          ? { harvestWarnings: [...command.harvestWarnings] }
          : existing.harvestWarnings !== undefined
            ? { harvestWarnings: existing.harvestWarnings }
            : {}),
        endedAt,
      };

      // Always append verification result to immutable history.
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: existing.repoId,
        aggregateKind: "verification",
        aggregateId: recordedRun.id,
        eventType: "VerificationRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: endedAt,
        payload: { run: recordedRun },
      });

      if (command.mediaArtifacts && command.mediaArtifacts.length > 0) {
        emitMediaArtifactsRecorded(
          ctx,
          command.projectId,
          existing.repoId,
          thread.id,
          command.mediaArtifacts,
          endedAt,
          events,
        );
      }

      const threadEvidence = resolveThreadEvidenceFields(thread);
      const routingOutcome = buildRoutingOutcomeForRun(
        state,
        thread,
        recordedRun,
        threadEvidence.repairAttemptsSinceUser,
        endedAt,
      );
      if (routingOutcome) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: existing.repoId,
          aggregateKind: "verification",
          aggregateId: routingOutcome.id,
          eventType: "RoutingOutcomeRecorded",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: endedAt,
          payload: { outcome: routingOutcome },
        });
        // 旧世代の成績を根拠にした推薦は、承認される前に取り下げる。
        const outcomes = Object.values({
          ...state.routingOutcomes,
          [routingOutcome.id]: routingOutcome,
        });
        for (const pending of pendingRoutingRecommendations(state, command.projectId)) {
          const target = findRoutingRecommendationTarget(pending);
          if (
            target?.slot === routingOutcome.slot &&
            isStaleRoutingRecommendation(pending, target, command.projectId, outcomes)
          ) {
            emitInvalidateDecision(
              ctx,
              pending,
              "superseded",
              "superseded_by_new_model_generation",
              events,
            );
          }
        }
      }

      // §3.1 Superseded verification result guard: history-only when stale or raced.
      const hasActiveTurn = findActiveTurnForThread(state, thread.id) !== undefined;
      const runIds = Object.keys(state.verificationRuns);
      const existingOrder = runIds.indexOf(existing.id);
      const hasNewerRun = runIds.some((id, idx) => {
        const other = state.verificationRuns[id];
        if (!other || other.threadId !== thread.id || other.id === existing.id) {
          return false;
        }
        if (other.startedAt !== existing.startedAt) {
          return other.startedAt > existing.startedAt;
        }
        return existingOrder >= 0 && idx > existingOrder;
      });
      const currentRepoSpec = getRepoVerificationSpec(state, existing.repoId);
      const specChangedDuringRun =
        !currentRepoSpec || currentRepoSpec.specHash !== existing.specHash;
      if (
        recordedRun.checkpointRef !== thread.latestCheckpointRef ||
        hasActiveTurn ||
        hasNewerRun
      ) {
        maybeEmitArenaReadyEvent(
          state,
          ctx,
          command.projectId,
          thread.id,
          thread.status,
          events,
          undefined,
          recordedRun.id,
        );
        return finalizeDecision(state, events, outboxEffects);
      }
      if (specChangedDuringRun) {
        const postResultState = applyEventsToState(state, events);
        const updatedThread = postResultState.threads[thread.id] ?? thread;
        const followUpEvents: DomainEvent[] = [];
        requeueOrSettleSpecChangedVerification(
          postResultState,
          ctx,
          command.projectId,
          updatedThread,
          recordedRun,
          currentRepoSpec,
          followUpEvents,
          outboxEffects,
          new Set<string>(),
          recordedRun.id,
        );
        if (followUpEvents.length > 0) {
          events.push(...followUpEvents);
        }
        return finalizeDecision(state, events, outboxEffects);
      }

      const effectiveTrust = resolveThreadTrustLevel(state, thread.id, recordedRun.turnId);
      const planNode = findPlanNode(state, thread.planId, thread.planNodeId);

      if (recordedRun.status === "passed") {
        // Supersede any stale thread-level repair_exhausted decisions once verification passes,
        // while keeping integration-train repair_exhausted decisions intact until the train re-queues or settles.
        for (const prevHalt of findPendingDecisionsByThreadAndKind(
          state,
          thread.id,
          "repair_exhausted",
        )) {
          if (state.integrationTrains[prevHalt.sourceRefId]) {
            continue;
          }
          emitInvalidateDecision(ctx, prevHalt, "superseded", "verification_passed", events);
        }
        const alreadyAdopted = isThreadAdopted(state, command.projectId, thread, recordedRun);
        let queuedAutoReverify = false;
        if (recordedRun.adoptable) {
          const assignedTask = findAssignedTask(state, command.projectId, thread.id);
          if (
            assignedTask &&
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
                task: { ...assignedTask, status: "review", updatedAt: ctx.now },
              },
            });
          }
          for (const prevAdopt of findPendingDecisionsByThreadAndKind(state, thread.id, "adopt")) {
            emitInvalidateDecision(
              ctx,
              prevAdopt,
              "superseded",
              "superseded_by_new_verification",
              events,
            );
          }

          const observedBaseSha =
            command.currentLocalBaseSha ?? state.repoBaseShaByRepoId[recordedRun.repoId];
          const baseAdvancedWhileRunning =
            isLocalBaseRef(recordedRun.baseRef, recordedRun.baseTarget) &&
            observedBaseSha !== undefined &&
            observedBaseSha !== null &&
            recordedRun.baseSha !== null &&
            observedBaseSha !== recordedRun.baseSha;

          if (baseAdvancedWhileRunning) {
            const repoSpec = getRepoVerificationSpec(state, recordedRun.repoId);
            if (
              !alreadyAdopted &&
              repoSpec &&
              effectiveTrust === "trusted" &&
              !recordedRun.testDelta.verificationSurfaceTouched &&
              recordedRun.sandboxMode === "os_sandbox" &&
              !hasInflightVerificationForThread(state, thread.id, recordedRun.id)
            ) {
              queuedAutoReverify = true;
              const newRunId = ctx.nextId();
              const planVerificationExtras = resolvePlanVerificationPayloadExtras(
                state,
                thread,
                planNode,
              );
              const inheritedProof = resolveInheritedProofExtras(
                planVerificationExtras,
                recordedRun,
              );
              const queuedRun = buildQueuedVerificationRun({
                id: newRunId,
                projectId: command.projectId,
                repoId: recordedRun.repoId,
                threadId: thread.id,
                turnId: null,
                checkpointRef: recordedRun.checkpointRef,
                specHash: repoSpec.specHash,
                requestedScope: "full_adoptable",
                baseRef: recordedRun.baseRef,
                baseTarget: "local",
                ...(inheritedProof.proofMode !== undefined
                  ? { proofMode: inheritedProof.proofMode }
                  : {}),
                ...(inheritedProof.reproCommandIds !== undefined
                  ? { reproCommandIds: inheritedProof.reproCommandIds }
                  : {}),
                startedAt: ctx.now,
              });
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: recordedRun.repoId,
                aggregateKind: "verification",
                aggregateId: newRunId,
                eventType: "VerificationQueued",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: { run: queuedRun },
              });
              outboxEffects.push({
                id: ctx.nextId(),
                projectId: command.projectId,
                effectType: "RUN_VERIFICATION",
                idempotencyClass: "at-most-once",
                payload: {
                  runId: newRunId,
                  repoId: recordedRun.repoId,
                  threadId: thread.id,
                  turnId: null,
                  checkpointRef: recordedRun.checkpointRef,
                  specHash: repoSpec.specHash,
                  requestedScope: "full_adoptable",
                  baseTarget: "local",
                  baseRef: recordedRun.baseRef,
                  captureManualCheckpoint: false,
                  ...planVerificationExtras,
                  ...inheritedProof,
                },
              });
            }
          } else if (
            !alreadyAdopted &&
            !hasDownstreamAuditNode(state, thread.planId, thread.planNodeId) &&
            !isUnsettledArenaParticipant(state, thread) &&
            !(
              thread.planId &&
              isMultiRepoExecutionPlan(state.executionPlanNodes[thread.planId] ?? [])
            )
          ) {
            emitUpsertDecisionEvent(
              ctx,
              buildAdoptDecisionForVerification(state, ctx, thread, recordedRun, effectiveTrust),
              events,
            );
          }
          maybeEmitArenaReadyEvent(
            state,
            ctx,
            command.projectId,
            thread.id,
            thread.status,
            events,
            undefined,
            recordedRun.id,
          );
          if (!queuedAutoReverify && !alreadyAdopted) {
            maybeEnqueueDeferredWorkerFinished(
              state,
              ctx,
              command.projectId,
              thread,
              recordedRun,
              events,
            );
          }
        } else {
          maybeEmitArenaReadyEvent(
            state,
            ctx,
            command.projectId,
            thread.id,
            thread.status,
            events,
            undefined,
            recordedRun.id,
          );
          maybeEnqueueDeferredWorkerFinished(
            state,
            ctx,
            command.projectId,
            thread,
            recordedRun,
            events,
          );
        }

        if (planNode && thread.planId) {
          const plan = state.executionPlans[thread.planId];
          const planNodes = state.executionPlanNodes[thread.planId] ?? [];
          if (planNode.stage === "contract") {
            const hasLockingDownstream = planNodes.some(
              (n) => n.dependsOn.includes(planNode.nodeId) && n.lockUpstreamTests,
            );
            const requiresTests = plan?.template === "contract_separated" || hasLockingDownstream;
            const touchedTests = recordedRun.testDelta.touchedTestPaths ?? [];
            if (requiresTests && touchedTests.length === 0) {
              for (const prevHalt of findPendingDecisionsByThreadAndKind(
                state,
                thread.id,
                "repair_exhausted",
              )) {
                emitInvalidateDecision(
                  ctx,
                  prevHalt,
                  "superseded",
                  "superseded_by_new_halt",
                  events,
                );
              }
              const missingTestsDecision = buildRepairExhaustedDecision(
                state,
                ctx,
                thread,
                recordedRun,
                "contract_missing_tests",
                effectiveTrust,
              );
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: recordedRun.repoId,
                aggregateKind: "verification",
                aggregateId: thread.id,
                eventType: "RepairLoopHalted",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  threadId: thread.id,
                  verificationRunId: recordedRun.id,
                  reason: "contract_missing_tests",
                  attemptsUsed: threadEvidence.repairAttemptsSinceUser,
                  decisionId: missingTestsDecision.id,
                },
              });
              emitUpsertDecisionEvent(ctx, missingTestsDecision, events);
              events.push({
                eventId: ctx.nextId(),
                projectId: command.projectId,
                repoId: planNode.repoId,
                aggregateKind: "plan",
                aggregateId: thread.planId,
                eventType: "ExecutionPlanNodeUpdated",
                eventVersion: 1,
                commandId: ctx.commandId,
                createdAt: ctx.now,
                payload: {
                  planId: thread.planId,
                  node: { ...planNode, status: "blocked" },
                  planStatus: "blocked",
                },
              });
              return finalizeDecision(state, events, outboxEffects);
            }

            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: planNode.repoId,
              aggregateKind: "plan",
              aggregateId: thread.planId,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                planId: thread.planId,
                node: {
                  ...planNode,
                  status: "verified",
                  verifiedRunId: recordedRun.id,
                  lockedTestPaths: [...touchedTests],
                },
              },
            });
            let workingState = applyEventsToState(state, events);
            workingState = launchReadyPlanNodes(
              workingState,
              ctx,
              command.projectId,
              thread.planId,
              events,
              outboxEffects,
            );
            workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
              workingState,
              ctx,
              command.projectId,
              thread.planId,
              events,
            );
            return { events, outboxEffects, nextState: workingState };
          }

          if (recordedRun.adoptable) {
            const prevVerifiedRunId = planNode.verifiedRunId;
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: planNode.repoId,
              aggregateKind: "plan",
              aggregateId: thread.planId,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                planId: thread.planId,
                node: {
                  ...planNode,
                  status: "verified",
                  verifiedRunId: recordedRun.id,
                },
              },
            });
            let workingState = applyEventsToState(state, events);
            if (!queuedAutoReverify) {
              const currentPlan = workingState.executionPlans[thread.planId];
              const currentNodes = workingState.executionPlanNodes[thread.planId] ?? [];
              if (
                currentPlan &&
                prevVerifiedRunId !== null &&
                prevVerifiedRunId !== recordedRun.id
              ) {
                for (const auditNode of currentNodes) {
                  if (
                    auditNode.stage !== "audit" ||
                    !auditNode.dependsOn.includes(planNode.nodeId) ||
                    (auditNode.status !== "running" &&
                      auditNode.status !== "verifying" &&
                      auditNode.status !== "verified" &&
                      auditNode.status !== "blocked")
                  ) {
                    continue;
                  }
                  const supersededEvents: DomainEvent[] = [];
                  interruptSupersededPlanAuditTurn(
                    workingState,
                    ctx,
                    command.projectId,
                    auditNode.assignedThreadId,
                    supersededEvents,
                  );
                  for (const dec of Object.values(workingState.decisions)) {
                    if (
                      dec.status === "pending" &&
                      dec.kind === "adopt" &&
                      dec.projectId === command.projectId &&
                      (dec.sourceRefId === prevVerifiedRunId ||
                        dec.sourceRefId === thread.planId ||
                        dec.threadId === thread.id)
                    ) {
                      emitInvalidateDecision(
                        ctx,
                        dec,
                        "superseded",
                        "superseded_by_reverification",
                        supersededEvents,
                      );
                    }
                  }
                  if (supersededEvents.length > 0) {
                    events.push(...supersededEvents);
                    workingState = applyEventsToState(workingState, supersededEvents);
                  }
                  if (auditNode.dependsOn.length === 1) {
                    const projectForCap = workingState.projects[command.projectId];
                    if (
                      projectForCap &&
                      countRunningWorkers(workingState, command.projectId) >=
                        projectForCap.maxConcurrentWorkers
                    ) {
                      const hasOtherBlocked = currentNodes.some(
                        (n) => n.nodeId !== auditNode.nodeId && n.status === "blocked",
                      );
                      const readyEv: DomainEvent = {
                        eventId: ctx.nextId(),
                        projectId: command.projectId,
                        repoId: auditNode.repoId,
                        aggregateKind: "plan",
                        aggregateId: currentPlan.id,
                        eventType: "ExecutionPlanNodeUpdated",
                        eventVersion: 1,
                        commandId: ctx.commandId,
                        createdAt: ctx.now,
                        payload: {
                          planId: currentPlan.id,
                          node: {
                            ...auditNode,
                            status: "ready",
                            assignedThreadId: null,
                            verifiedRunId: null,
                          },
                          ...((currentPlan.status === "completed" ||
                            currentPlan.status === "blocked") &&
                          !hasOtherBlocked
                            ? { planStatus: "running" as const }
                            : {}),
                        },
                      };
                      events.push(readyEv);
                      workingState = applyEventsToState(workingState, [readyEv]);
                    } else {
                      workingState = spawnPlanNodeWorker(
                        workingState,
                        ctx,
                        command.projectId,
                        currentPlan,
                        auditNode,
                        events,
                        outboxEffects,
                        {
                          fromCommitOverride:
                            recordedRun.verifiedCommitSha ?? recordedRun.checkpointRef,
                        },
                      );
                    }
                  } else {
                    for (const oldTrain of Object.values(workingState.integrationTrains)) {
                      if (
                        oldTrain.planId === currentPlan.id &&
                        oldTrain.targetNodeId === auditNode.nodeId
                      ) {
                        for (const decKind of ["adopt", "repair_exhausted"] as const) {
                          const oldDec = findPendingDecisionBySourceRef(
                            workingState,
                            decKind,
                            oldTrain.id,
                          );
                          if (oldDec) {
                            const invEvents: DomainEvent[] = [];
                            emitInvalidateDecision(
                              ctx,
                              oldDec,
                              "superseded",
                              "superseded_by_reverification",
                              invEvents,
                            );
                            events.push(...invEvents);
                            workingState = applyEventsToState(workingState, invEvents);
                          }
                        }
                      }
                    }
                    const latestNodes = workingState.executionPlanNodes[currentPlan.id] ?? [];
                    const nodeById = new Map(latestNodes.map((n) => [n.nodeId, n]));
                    const allParentsReady = auditNode.dependsOn.every((depId) => {
                      const parent = nodeById.get(depId);
                      return (
                        parent?.status === "verified" &&
                        (!parent.assignedThreadId ||
                          !hasInflightVerificationForThread(workingState, parent.assignedThreadId))
                      );
                    });
                    if (allParentsReady) {
                      const refreshedPlan =
                        workingState.executionPlans[currentPlan.id] ?? currentPlan;
                      const latestAuditNode = nodeById.get(auditNode.nodeId) ?? auditNode;
                      workingState = queueIntegrationTrainForPlanAuditNode(
                        workingState,
                        ctx,
                        command.projectId,
                        refreshedPlan,
                        latestAuditNode,
                        events,
                        outboxEffects,
                      );
                    } else {
                      const refreshedPlan =
                        workingState.executionPlans[currentPlan.id] ?? currentPlan;
                      const hasOtherBlocked = latestNodes.some(
                        (n) => n.nodeId !== auditNode.nodeId && n.status === "blocked",
                      );
                      const resetEv: DomainEvent = {
                        eventId: ctx.nextId(),
                        projectId: command.projectId,
                        repoId: auditNode.repoId,
                        aggregateKind: "plan",
                        aggregateId: currentPlan.id,
                        eventType: "ExecutionPlanNodeUpdated",
                        eventVersion: 1,
                        commandId: ctx.commandId,
                        createdAt: ctx.now,
                        payload: {
                          planId: currentPlan.id,
                          node: {
                            ...auditNode,
                            status: "pending",
                            assignedThreadId: null,
                            verifiedRunId: null,
                          },
                          ...((refreshedPlan.status === "completed" ||
                            refreshedPlan.status === "blocked") &&
                          !hasOtherBlocked
                            ? { planStatus: "running" as const }
                            : {}),
                        },
                      };
                      events.push(resetEv);
                      workingState = applyEventsToState(workingState, [resetEv]);
                    }
                  }
                }
              }
              workingState = launchReadyPlanNodes(
                workingState,
                ctx,
                command.projectId,
                thread.planId,
                events,
                outboxEffects,
              );
              workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
                workingState,
                ctx,
                command.projectId,
                thread.planId,
                events,
              );
            }
            return { events, outboxEffects, nextState: workingState };
          }
        }
        return finalizeDecision(state, events, outboxEffects);
      }

      if (recordedRun.status === "failed") {
        const latestTurn = findLatestTurnForThread(state, thread.id);
        const runTurn = recordedRun.turnId ? state.turns[recordedRun.turnId] : undefined;
        const hasAvailabilityError =
          (runTurn?.errorKind !== null &&
            runTurn?.errorKind !== undefined &&
            isAvailabilityErrorKind(runTurn.errorKind)) ||
          (latestTurn?.errorKind !== null &&
            latestTurn?.errorKind !== undefined &&
            isAvailabilityErrorKind(latestTurn.errorKind));

        const haltReason = evaluateRepairHaltReason({
          state,
          project,
          thread,
          run: recordedRun,
          trustLevel: effectiveTrust,
          engineCanDispatch: canDispatchEngine(
            state.engineCircuits,
            thread.preferredEngine,
            ctx.now,
          ),
          hasAvailabilityError,
        });

        if (haltReason === null) {
          const limit = effectiveMaxRepairAttempts(state, project, thread);
          const attempt = threadEvidence.repairAttemptsSinceUser + 1;
          const repairTurnId = ctx.nextId();
          const repairMsgId = ctx.nextId();
          const ordinal = getNextOrdinal(state, thread.id);
          const repairPrompt =
            `[Verification Repair Attempt ${attempt}/${limit}] ` +
            `Verification run ${recordedRun.id} failed ` +
            `(command=${recordedRun.failedCommandId ?? "unknown"}, exitCode=${recordedRun.exitCode ?? "unknown"}). ` +
            `Fix the failing verification check and call finish({ status: "done", summary }) when ready.`;

          const repairTurn: Turn = {
            id: repairTurnId,
            threadId: thread.id,
            engineSessionId: null,
            triggerKind: "verification_repair",
            trustLevel: "trusted",
            status: "requested",
            ordinal: getNextTurnOrdinal(state, thread.id),
            preambleBlobSha256: null,
            startCheckpointRef: null,
            endCheckpointRef: null,
            errorKind: null,
            errorDetail: null,
            ...executionRouteOf(thread),
            startedAt: ctx.now,
            endedAt: null,
          };
          const repairMessage: MessageItem = {
            kind: "message",
            id: repairMsgId,
            threadId: thread.id,
            turnId: repairTurnId,
            role: "user",
            status: "complete",
            text: repairPrompt,
            ordinal,
            createdAt: ctx.now,
          };

          events.push(
            {
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: recordedRun.repoId,
              aggregateKind: "verification",
              aggregateId: recordedRun.id,
              eventType: "RepairTurnScheduled",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                threadId: thread.id,
                turnId: repairTurnId,
                verificationRunId: recordedRun.id,
                attempt,
                maxAttempts: limit,
                logDigest: recordedRun.logDigest,
              },
            },
            {
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: repairTurnId,
              eventType: "TurnRequested",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { turn: repairTurn, userMessage: repairMessage },
            },
            {
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: null,
              aggregateKind: "turn",
              aggregateId: repairTurnId,
              eventType: "MessageStarted",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: { item: repairMessage, ordinal },
            },
            makeThreadStatusEvent(ctx, command.projectId, thread.id, "running"),
          );
          outboxEffects.push({
            id: ctx.nextId(),
            projectId: command.projectId,
            effectType: "START_TURN",
            idempotencyClass: "at-most-once",
            payload: {
              threadId: thread.id,
              turnId: repairTurnId,
              userMessageId: repairMsgId,
              text: repairPrompt,
            },
          });
          if (planNode && thread.planId) {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: planNode.repoId,
              aggregateKind: "plan",
              aggregateId: thread.planId,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                planId: thread.planId,
                node: { ...planNode, status: "running" },
              },
            });
          }
          return finalizeDecision(state, events, outboxEffects);
        }

        // Halt repair loop and emit human repair_exhausted decision
        for (const prevHalt of findPendingDecisionsByThreadAndKind(
          state,
          thread.id,
          "repair_exhausted",
        )) {
          emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
        }
        const haltDecision = buildRepairExhaustedDecision(
          state,
          ctx,
          thread,
          recordedRun,
          haltReason,
          effectiveTrust,
        );
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: recordedRun.repoId,
          aggregateKind: "verification",
          aggregateId: thread.id,
          eventType: "RepairLoopHalted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            threadId: thread.id,
            verificationRunId: recordedRun.id,
            reason: haltReason,
            attemptsUsed: threadEvidence.repairAttemptsSinceUser,
            decisionId: haltDecision.id,
          },
        });
        emitUpsertDecisionEvent(ctx, haltDecision, events);
        if (planNode && thread.planId) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: planNode.repoId,
            aggregateKind: "plan",
            aggregateId: thread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              planId: thread.planId,
              node: { ...planNode, status: "blocked" },
              planStatus: "blocked",
            },
          });
        }
        maybeEmitArenaReadyEvent(
          state,
          ctx,
          command.projectId,
          thread.id,
          thread.status,
          events,
          undefined,
          recordedRun.id,
        );
        maybeEnqueueDeferredWorkerFinished(
          state,
          ctx,
          command.projectId,
          thread,
          recordedRun,
          events,
        );
        return finalizeDecision(state, events, outboxEffects);
      }

      // unmergeable | rejected | error -> always halt without auto-repair
      const terminalReason =
        recordedRun.errorKind === "merge_conflict_unresolved"
          ? "merge_conflict_unresolved"
          : recordedRun.status === "unmergeable"
            ? "merge_conflict"
            : recordedRun.status === "rejected"
              ? "verification_rejected"
              : "infrastructure_error";
      for (const prevHalt of findPendingDecisionsByThreadAndKind(
        state,
        thread.id,
        "repair_exhausted",
      )) {
        emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
      }
      const terminalDecision = buildRepairExhaustedDecision(
        state,
        ctx,
        thread,
        recordedRun,
        terminalReason,
        effectiveTrust,
      );
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: recordedRun.repoId,
        aggregateKind: "verification",
        aggregateId: thread.id,
        eventType: "RepairLoopHalted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          threadId: thread.id,
          verificationRunId: recordedRun.id,
          reason: terminalReason,
          attemptsUsed: threadEvidence.repairAttemptsSinceUser,
          decisionId: terminalDecision.id,
        },
      });
      emitUpsertDecisionEvent(ctx, terminalDecision, events);
      if (planNode && thread.planId) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: planNode.repoId,
          aggregateKind: "plan",
          aggregateId: thread.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: thread.planId,
            node: { ...planNode, status: "blocked" },
            planStatus: "blocked",
          },
        });
      }
      maybeEmitArenaReadyEvent(
        state,
        ctx,
        command.projectId,
        thread.id,
        thread.status,
        events,
        undefined,
        recordedRun.id,
      );
      maybeEnqueueDeferredWorkerFinished(
        state,
        ctx,
        command.projectId,
        thread,
        recordedRun,
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "InterruptInflightVerifications": {
      const endedAt = command.endedAt ?? ctx.now;
      const blockedPlans = new Set<string>();
      const interruptedThreadIds = new Set<string>();
      for (const runId of command.runIds) {
        const run = state.verificationRuns[runId];
        if (!run || run.projectId !== command.projectId || !isVerificationRunInflight(run.status)) {
          continue;
        }
        interruptedThreadIds.add(run.threadId);
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: run.repoId,
          aggregateKind: "verification",
          aggregateId: run.id,
          eventType: "VerificationInterrupted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: endedAt,
          payload: {
            runId: run.id,
            threadId: run.threadId,
            repoId: run.repoId,
            reason: command.reason,
            endedAt,
          },
        });
        if (command.reason !== "daemon_restarted") {
          const pendingApproval = findPendingDecisionBySourceRef(state, "permission", run.id);
          if (pendingApproval) {
            emitInvalidateDecision(ctx, pendingApproval, "expired", command.reason, events);
          }
        }
        const targetThread = state.threads[run.threadId];
        const planNode = findPlanNode(state, targetThread?.planId, targetThread?.planNodeId);
        if (
          targetThread?.planId &&
          planNode &&
          (planNode.status === "running" || planNode.status === "verifying")
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: planNode.repoId,
            aggregateKind: "plan",
            aggregateId: targetThread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: endedAt,
            payload: {
              planId: targetThread.planId,
              node: { ...planNode, status: "blocked" },
              ...(blockedPlans.has(targetThread.planId) ? {} : { planStatus: "blocked" as const }),
            },
          });
          blockedPlans.add(targetThread.planId);
          if (
            findPendingDecisionsByThreadAndKind(state, targetThread.id, "repair_exhausted")
              .length === 0
          ) {
            emitUpsertDecisionEvent(
              ctx,
              buildRepairExhaustedDecision(
                state,
                ctx,
                targetThread,
                run,
                command.reason,
                resolveThreadTrustLevel(state, targetThread.id, run.turnId),
              ),
              events,
            );
          }
        }
      }
      if (interruptedThreadIds.size > 0) {
        let postState = applyEventsToState(state, events);
        for (const tid of interruptedThreadIds) {
          const t = postState.threads[tid];
          if (!t) continue;
          const arenaEvents: DomainEvent[] = [];
          maybeEmitArenaReadyEvent(postState, ctx, command.projectId, tid, t.status, arenaEvents);
          if (arenaEvents.length > 0) {
            events.push(...arenaEvents);
            postState = applyEventsToState(postState, arenaEvents);
          }
        }
      }
      for (const trainId of command.trainIds ?? []) {
        const train = state.integrationTrains[trainId];
        if (
          !train ||
          train.projectId !== command.projectId ||
          (train.status !== "queued" && train.status !== "running")
        ) {
          continue;
        }
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: train.repoId,
          aggregateKind: "verification",
          aggregateId: train.id,
          eventType: "IntegrationTrainUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: endedAt,
          payload: {
            train: {
              ...train,
              status: "interrupted",
              updatedAt: endedAt,
            },
          },
        });
        if (train.planId && train.targetNodeId) {
          const plan = state.executionPlans[train.planId];
          const planNode = findPlanNode(state, train.planId, train.targetNodeId);
          if (planNode && (planNode.status === "running" || planNode.status === "verifying")) {
            const shouldBlockPlan = plan?.status === "running" && !blockedPlans.has(train.planId);
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: planNode.repoId,
              aggregateKind: "plan",
              aggregateId: train.planId,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: endedAt,
              payload: {
                planId: train.planId,
                node: { ...planNode, status: "blocked" },
                ...(shouldBlockPlan ? { planStatus: "blocked" as const } : {}),
              },
            });
            blockedPlans.add(train.planId);
          }
          if (!findPendingDecisionBySourceRef(state, "repair_exhausted", train.id)) {
            let trustLevel: TrustLevel = "trusted";
            for (const member of train.members) {
              if (resolveThreadTrustLevel(state, member.threadId) === "untrusted") {
                trustLevel = "untrusted";
                break;
              }
            }
            emitUpsertDecisionEvent(
              ctx,
              buildIntegrationTrainRepairDecision({
                state,
                ctx,
                train: { ...train, status: "interrupted", updatedAt: endedAt },
                reason: command.reason,
                trustLevel,
              }),
              events,
            );
          }
        }
      }
      for (const workspaceRunId of command.workspaceRunIds ?? []) {
        const run = state.workspaceVerificationRuns[workspaceRunId];
        if (
          !run ||
          run.projectId !== command.projectId ||
          (run.status !== "queued" &&
            run.status !== "awaiting_approval" &&
            run.status !== "running")
        ) {
          continue;
        }
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "verification",
          aggregateId: run.id,
          eventType: "WorkspaceVerificationRecorded",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: endedAt,
          payload: {
            run: {
              ...run,
              status: "interrupted",
              endedAt,
            },
          },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordReviewVerdict": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const reviewerThread = state.threads[command.reviewerThreadId];
      const targetThread = state.threads[command.targetThreadId];
      if (!reviewerThread || reviewerThread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Reviewer thread ${command.reviewerThreadId} not found in project ${command.projectId}`,
        );
      }
      if (!targetThread || targetThread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Target thread ${command.targetThreadId} not found in project ${command.projectId}`,
        );
      }
      const auditNode = findPlanNode(state, reviewerThread.planId, reviewerThread.planNodeId);
      let fanInMatchingTrain: IntegrationTrain | undefined;
      if (auditNode && reviewerThread.planId && auditNode.stage === "audit") {
        if (auditNode.assignedThreadId && auditNode.assignedThreadId !== reviewerThread.id) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Audit review for plan node ${auditNode.nodeId} must come from assigned thread ${auditNode.assignedThreadId} (got ${reviewerThread.id}).`,
          );
        }
        const planNodes = state.executionPlanNodes[reviewerThread.planId] ?? [];
        if (auditNode.dependsOn.length > 1) {
          fanInMatchingTrain = Object.values(state.integrationTrains).find(
            (t) =>
              t.projectId === command.projectId &&
              t.planId === reviewerThread.planId &&
              t.targetNodeId === auditNode.nodeId &&
              t.status === "passed" &&
              t.adoptable &&
              t.combinedTreeHash === command.targetTreeHash,
          );
          if (!fanInMatchingTrain) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Fan-in audit review targetTreeHash (${command.targetTreeHash}) does not match any passed IntegrationTrain combinedTreeHash for plan node ${auditNode.nodeId}.`,
            );
          }
          const validFanInTarget =
            fanInMatchingTrain.members.some((m) => m.threadId === targetThread.id) ||
            auditNode.dependsOn.some(
              (depId) =>
                planNodes.find((n) => n.nodeId === depId)?.assignedThreadId === targetThread.id,
            );
          if (!validFanInTarget) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Fan-in audit review targetThreadId (${targetThread.id}) is not a parent member of plan node ${auditNode.nodeId}.`,
            );
          }
        } else if (auditNode.dependsOn.length === 1) {
          const parentNode = planNodes.find((n) => n.nodeId === auditNode.dependsOn[0]);
          if (parentNode) {
            if (!parentNode.assignedThreadId || parentNode.assignedThreadId !== targetThread.id) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Audit review targetThreadId (${targetThread.id}) does not match parent node ${parentNode.nodeId} assigned thread ${parentNode.assignedThreadId ?? "(none)"}.`,
              );
            }
            const parentRun = findLatestPassedVerificationRunForThread(
              state,
              targetThread,
              parentNode.verifiedRunId,
              parentNode.stage !== "contract",
            );
            if (!parentRun || parentRun.mergedTreeHash !== command.targetTreeHash) {
              throw new OrchestratorError(
                "INVALID_STATE",
                `Audit review targetTreeHash (${command.targetTreeHash}) does not match verified mergedTreeHash (${parentRun?.mergedTreeHash ?? "none"}) for plan node ${auditNode.nodeId}.`,
              );
            }
          }
        }
      }

      const targetFamilies = new Set<ModelFamily>(collectThreadFamilyHistory(targetThread));
      const independence: ReviewIndependence = targetFamilies.has(command.reviewerFamily)
        ? "degraded"
        : "independent";
      const createdAt = command.createdAt ?? ctx.now;
      const verdict: ReviewVerdict = {
        id: command.verdictId,
        projectId: command.projectId,
        repoId: command.repoId !== undefined ? command.repoId : (targetThread.repoId ?? null),
        reviewerThreadId: command.reviewerThreadId,
        targetThreadId: command.targetThreadId,
        targetTreeHash: command.targetTreeHash,
        verdict: command.verdict,
        independence,
        reviewerFamily: command.reviewerFamily,
        summary: command.summary,
        findings: command.findings,
        createdAt,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: verdict.repoId,
        aggregateKind: "verification",
        aggregateId: verdict.id,
        eventType: "ReviewVerdictRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt,
        payload: { verdict },
      });
      const lastReview = Object.values(state.routingOutcomes)
        .filter((o) => o.threadId === targetThread.id && o.source === "review")
        .sort((a, b) => (b.reviewCycle?.number ?? 0) - (a.reviewCycle?.number ?? 0))[0];
      const reviewOutcome = buildReviewOutcome(state, targetThread, verdict, lastReview);
      if (reviewOutcome) emitRoutingOutcomeUpdate(ctx, reviewOutcome, createdAt, events);
      // 検証後に届いた差し戻しも、対象 Worker の最新の実績へ反映する。
      if (verdict.verdict === "request_changes") {
        const outcome = findLatestRoutingOutcome(state, command.projectId, targetThread.id, true);
        if (outcome) {
          const reviewRejectCount = countReviewRejects(
            { ...state.reviewVerdicts, [verdict.id]: verdict },
            targetThread.id,
          );
          if (reviewRejectCount !== outcome.reviewRejectCount)
            emitRoutingOutcomeUpdate(ctx, { ...outcome, reviewRejectCount }, createdAt, events);
        }
      }

      if (auditNode && reviewerThread.planId && auditNode.stage === "audit") {
        const currentPlan = state.executionPlans[reviewerThread.planId];
        if (command.verdict === "approve") {
          if (auditNode.status !== "verified") {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: auditNode.repoId,
              aggregateKind: "plan",
              aggregateId: reviewerThread.planId,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt,
              payload: {
                planId: reviewerThread.planId,
                node: { ...auditNode, status: "verified" },
              },
            });
          }
        } else if (
          command.verdict === "request_changes" &&
          (auditNode.status === "verified" || currentPlan?.status === "completed")
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: auditNode.repoId,
            aggregateKind: "plan",
            aggregateId: reviewerThread.planId,
            eventType: "ExecutionPlanNodeUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt,
            payload: {
              planId: reviewerThread.planId,
              node: {
                ...auditNode,
                status: auditNode.status === "verified" ? "running" : auditNode.status,
              },
              ...(currentPlan?.status === "completed" ? { planStatus: "running" as const } : {}),
            },
          });
        }

        let workingState = applyEventsToState(state, events);
        const planNodes = workingState.executionPlanNodes[reviewerThread.planId] ?? [];
        const multiRepo = isMultiRepoExecutionPlan(planNodes);
        if (auditNode.dependsOn.length > 1) {
          const matchingTrain = fanInMatchingTrain;
          if (matchingTrain && !multiRepo) {
            const prevAdopt = findPendingDecisionBySourceRef(
              workingState,
              "adopt",
              matchingTrain.id,
            );
            if (prevAdopt) {
              const invEv: DomainEvent[] = [];
              emitInvalidateDecision(ctx, prevAdopt, "superseded", "audit_verdict_recorded", invEv);
              events.push(...invEv);
              workingState = applyEventsToState(workingState, invEv);
            }
            let trustLevel: TrustLevel = "trusted";
            for (const member of matchingTrain.members) {
              if (resolveThreadTrustLevel(workingState, member.threadId) === "untrusted") {
                trustLevel = "untrusted";
                break;
              }
            }
            const adoptEv: DomainEvent[] = [];
            emitUpsertDecisionEvent(
              ctx,
              buildIntegrationTrainAdoptDecision({
                state: workingState,
                ctx,
                train: matchingTrain,
                trustLevel,
                reviewVerdict: verdict,
              }),
              adoptEv,
            );
            events.push(...adoptEv);
            workingState = applyEventsToState(workingState, adoptEv);
          }
          if (multiRepo && command.verdict !== "approve") {
            const updatedPlan = workingState.executionPlans[reviewerThread.planId];
            if (updatedPlan) {
              const prevCrossAdopt = findPendingDecisionBySourceRef(
                workingState,
                "adopt",
                updatedPlan.id,
              );
              if (prevCrossAdopt) {
                const invEv: DomainEvent[] = [];
                emitInvalidateDecision(
                  ctx,
                  prevCrossAdopt,
                  "superseded",
                  "audit_verdict_recorded",
                  invEv,
                );
                events.push(...invEv);
                workingState = applyEventsToState(workingState, invEv);
              }
              let trustLevel: TrustLevel = "trusted";
              for (const n of planNodes) {
                if (
                  n.assignedThreadId &&
                  resolveThreadTrustLevel(workingState, n.assignedThreadId) === "untrusted"
                ) {
                  trustLevel = "untrusted";
                  break;
                }
              }
              const carriedCommits = collectCarriedOverCrossRepoAdoptedCommits(
                workingState,
                updatedPlan.id,
                planNodes,
              );
              const crossEv: DomainEvent[] = [];
              emitUpsertDecisionEvent(
                ctx,
                buildCrossRepoAdoptDecision({
                  state: workingState,
                  ctx,
                  plan: updatedPlan,
                  nodes: planNodes,
                  trustLevel,
                  reviewVerdict: verdict,
                  steerThreadId: targetThread.id,
                  ...(Object.keys(carriedCommits).length > 0
                    ? { adoptedCommitsByRepoId: carriedCommits }
                    : {}),
                }),
                crossEv,
              );
              events.push(...crossEv);
              workingState = applyEventsToState(workingState, crossEv);
            }
          }
          if (command.verdict === "approve") {
            workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
              workingState,
              ctx,
              command.projectId,
              reviewerThread.planId,
              events,
              verdict,
            );
          }
          return { events, outboxEffects, nextState: workingState };
        }
        if (multiRepo && command.verdict !== "approve") {
          const updatedPlan = workingState.executionPlans[reviewerThread.planId];
          if (updatedPlan) {
            const prevCrossAdopt = findPendingDecisionBySourceRef(
              workingState,
              "adopt",
              updatedPlan.id,
            );
            if (prevCrossAdopt) {
              const invEv: DomainEvent[] = [];
              emitInvalidateDecision(
                ctx,
                prevCrossAdopt,
                "superseded",
                "audit_verdict_recorded",
                invEv,
              );
              events.push(...invEv);
              workingState = applyEventsToState(workingState, invEv);
            }
            let trustLevel: TrustLevel = "trusted";
            for (const n of planNodes) {
              if (
                n.assignedThreadId &&
                resolveThreadTrustLevel(workingState, n.assignedThreadId) === "untrusted"
              ) {
                trustLevel = "untrusted";
                break;
              }
            }
            const carriedCommits = collectCarriedOverCrossRepoAdoptedCommits(
              workingState,
              updatedPlan.id,
              planNodes,
            );
            const crossEv: DomainEvent[] = [];
            emitUpsertDecisionEvent(
              ctx,
              buildCrossRepoAdoptDecision({
                state: workingState,
                ctx,
                plan: updatedPlan,
                nodes: planNodes,
                trustLevel,
                reviewVerdict: verdict,
                steerThreadId: targetThread.id,
                ...(Object.keys(carriedCommits).length > 0
                  ? { adoptedCommitsByRepoId: carriedCommits }
                  : {}),
              }),
              crossEv,
            );
            events.push(...crossEv);
            workingState = applyEventsToState(workingState, crossEv);
          }
          return { events, outboxEffects, nextState: workingState };
        }
      }

      const planIsMultiRepo =
        targetThread.planId !== null &&
        targetThread.planId !== undefined &&
        isMultiRepoExecutionPlan(state.executionPlanNodes[targetThread.planId] ?? []);
      if (
        !planIsMultiRepo &&
        hasDownstreamAuditNode(state, targetThread.planId, targetThread.planNodeId) &&
        !isUnsettledArenaParticipant(state, targetThread)
      ) {
        let latestRun: VerificationRun | undefined;
        for (const runId in state.verificationRuns) {
          const r = state.verificationRuns[runId];
          if (!r || r.threadId !== targetThread.id || isIntegrationTrainRun(r)) {
            continue;
          }
          if (
            targetThread.latestCheckpointRef &&
            r.checkpointRef !== targetThread.latestCheckpointRef
          ) {
            continue;
          }
          if (!latestRun || r.startedAt >= latestRun.startedAt) {
            latestRun = r;
          }
        }
        const currentRepoSpec = latestRun
          ? getRepoVerificationSpec(state, latestRun.repoId)
          : undefined;
        const matchingRun =
          latestRun &&
          latestRun.status === "passed" &&
          latestRun.adoptable &&
          latestRun.mergedTreeHash === command.targetTreeHash &&
          currentRepoSpec?.specHash === latestRun.specHash &&
          !isThreadAdopted(state, command.projectId, targetThread, latestRun)
            ? latestRun
            : undefined;
        if (matchingRun) {
          for (const prevAdopt of findPendingDecisionsByThreadAndKind(
            state,
            targetThread.id,
            "adopt",
          )) {
            emitInvalidateDecision(ctx, prevAdopt, "superseded", "audit_verdict_recorded", events);
          }
          emitUpsertDecisionEvent(
            ctx,
            buildAdoptDecisionForVerification(
              state,
              ctx,
              targetThread,
              matchingRun,
              resolveThreadTrustLevel(state, targetThread.id, matchingRun.turnId),
              verdict,
            ),
            events,
          );
        }
      }
      if (reviewerThread.planId && auditNode?.stage === "audit") {
        let workingState = applyEventsToState(state, events);
        workingState = maybeCompletePlanAndEmitCrossRepoAdopt(
          workingState,
          ctx,
          command.projectId,
          reviewerThread.planId,
          events,
          verdict,
        );
        return { events, outboxEffects, nextState: workingState };
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "SteerWorker": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const worker = state.threads[command.workerThreadId];
      if (!worker || worker.projectId !== command.projectId || worker.role !== "worker") {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Worker thread ${command.workerThreadId} not found in project ${command.projectId}`,
        );
      }
      assertFolderWriterAvailable(state, worker);
      if (worker.status === "archived" || worker.status === "awaiting_permission") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot steer worker ${worker.id} from status "${worker.status}"`,
        );
      }
      if (findPendingDecisionsByThreadAndKind(state, worker.id, "repair_exhausted").length > 0) {
        throw new OrchestratorError(
          "FORBIDDEN",
          `Cannot steer worker ${worker.id} while a pending repair_exhausted decision exists; human resolution is required`,
          { reason: "REPAIR_DECISION_PENDING" },
        );
      }
      const activeTurn = findActiveTurnForThread(state, worker.id);
      if (activeTurn) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Worker thread ${worker.id} already has active turn ${activeTurn.id} (${activeTurn.status})`,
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
      if (
        countRunningWorkers(state, command.projectId, worker.id) >= project.maxConcurrentWorkers
      ) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Project ${command.projectId} is already at maxConcurrentWorkers=${project.maxConcurrentWorkers}`,
        );
      }

      const coordTurn = command.coordinatorThreadId
        ? findActiveTurnForThread(state, command.coordinatorThreadId)
        : undefined;
      const backgroundParentId =
        coordTurn?.triggerKind === "subscription" ? coordTurn.id : undefined;
      if (backgroundParentId && hasActiveBackgroundChild(state, command.projectId))
        throw new OrchestratorError(
          "INVALID_STATE",
          "Only one background Worker can run at a time",
        );
      const workerTrust = resolveThreadTrustLevel(state, worker.id);
      const coordTrust: TrustLevel = coordTurn?.trustLevel ?? "trusted";
      const trustLevel: TrustLevel =
        workerTrust === "untrusted" || coordTrust === "untrusted" ? "untrusted" : "trusted";
      const ordinal = getNextOrdinal(state, worker.id);
      const turn: Turn = {
        id: command.turnId,
        threadId: worker.id,
        engineSessionId: null,
        triggerKind: "coordinator_steer",
        ...(backgroundParentId ? { backgroundParentId } : {}),
        trustLevel,
        status: "requested",
        ordinal: getNextTurnOrdinal(state, worker.id),
        preambleBlobSha256: null,
        startCheckpointRef: null,
        endCheckpointRef: null,
        errorKind: null,
        errorDetail: null,
        ...executionRouteOf(worker),
        startedAt: ctx.now,
        endedAt: null,
      };
      const userMessage: MessageItem = {
        kind: "message",
        id: command.userMessageId,
        threadId: worker.id,
        turnId: turn.id,
        role: "user",
        status: "complete",
        text: command.feedbackPrompt,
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
        makeThreadStatusEvent(ctx, command.projectId, worker.id, "running"),
      );
      invalidatePendingVerificationApprovals(state, ctx, worker.id, "worker_steered", events);
      invalidateAffectedIntegrationTrainsForThread(state, ctx, worker.id, "worker_steered", events);
      for (const kind of ["adopt", "question"] as const) {
        for (const dec of findPendingDecisionsByThreadAndKind(state, worker.id, kind)) {
          emitInvalidateDecision(ctx, dec, "superseded", "worker_steered", events);
        }
      }
      maybeReopenReadyArenaForThread(state, ctx, command.projectId, worker.id, events);
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "START_TURN",
        idempotencyClass: "at-most-once",
        payload: {
          threadId: worker.id,
          turnId: turn.id,
          userMessageId: userMessage.id,
          text: command.feedbackPrompt,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequestIntegrationTrainApproval": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const existingTrain = state.integrationTrains[command.trainId];
      if (!existingTrain || existingTrain.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `IntegrationTrain ${command.trainId} not found in project ${command.projectId}`,
        );
      }
      const effectiveSpecHash = command.specHash ?? existingTrain.specHash;
      const effectiveBaseTarget: "local" | "remote" =
        command.baseTarget ??
        existingTrain.baseTarget ??
        (command.baseRef?.startsWith("refs/remotes/") ? "remote" : "local");
      const awaitingRun: VerificationRun = {
        ...buildQueuedVerificationRun({
          id: command.runId,
          projectId: command.projectId,
          repoId: command.repoId,
          threadId: command.threadId,
          turnId: null,
          checkpointRef: `refs/anyprojects/trains/${command.projectId}/${command.trainId}`,
          specHash: effectiveSpecHash,
          requestedScope: "full_adoptable",
          baseRef: command.baseRef,
          baseTarget: effectiveBaseTarget,
          startedAt: ctx.now,
        }),
        baseSha: command.baseSha,
        headTreeHash: command.combinedTreeHash,
        mergedTreeHash: command.combinedTreeHash,
        verifiedCommitSha: command.verifiedCommitSha,
        testDelta: command.testDelta,
        sandboxMode: command.sandboxMode,
        status: "awaiting_approval",
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.repoId,
        aggregateKind: "verification",
        aggregateId: awaitingRun.id,
        eventType: "VerificationQueued",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { run: awaitingRun },
      });
      const updatedTrain: IntegrationTrain = {
        ...existingTrain,
        baseTarget: effectiveBaseTarget,
        baseRef: command.baseRef,
        baseSha: command.baseSha,
        combinedTreeHash: command.combinedTreeHash,
        verifiedCommitSha: command.verifiedCommitSha,
        verificationRunId: awaitingRun.id,
        specHash: effectiveSpecHash,
        status: "running",
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.repoId,
        aggregateKind: "verification",
        aggregateId: updatedTrain.id,
        eventType: "IntegrationTrainUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { train: updatedTrain },
      });
      const prevApproval = findPendingDecisionBySourceRef(state, "permission", updatedTrain.id);
      if (prevApproval) {
        emitInvalidateDecision(
          ctx,
          prevApproval,
          "superseded",
          "superseded_by_new_approval",
          events,
        );
      }
      let trustLevel: TrustLevel = "trusted";
      for (const member of updatedTrain.members) {
        if (resolveThreadTrustLevel(state, member.threadId) === "untrusted") {
          trustLevel = "untrusted";
          break;
        }
      }
      const decisionId = command.decisionId ?? ctx.nextId();
      emitUpsertDecisionEvent(
        ctx,
        buildIntegrationTrainPermissionDecision({
          state,
          ctx,
          decisionId,
          train: updatedTrain,
          runId: awaitingRun.id,
          baseSha: command.baseSha,
          combinedTreeHash: command.combinedTreeHash,
          sandboxMode: command.sandboxMode,
          reason: command.reason,
          trustLevel,
          verificationSurfaceTouched: command.testDelta.verificationSurfaceTouched,
        }),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordIntegrationTrain": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (command.verificationRun) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: command.verificationRun.repoId,
          aggregateKind: "verification",
          aggregateId: command.verificationRun.id,
          eventType: "VerificationRecorded",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: { run: command.verificationRun },
        });
      } else {
        const existingTrain = state.integrationTrains[command.train.id];
        const linkedRun = existingTrain?.verificationRunId
          ? state.verificationRuns[existingTrain.verificationRunId]
          : undefined;
        if (linkedRun && isVerificationRunInflight(linkedRun.status)) {
          emitVerificationInterrupted(ctx, linkedRun, "integration_train_halted", events);
        }
      }
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: command.train.repoId,
        aggregateKind: "verification",
        aggregateId: command.train.id,
        eventType: "IntegrationTrainUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { train: command.train },
      });
      if (command.mediaArtifacts && command.mediaArtifacts.length > 0) {
        const trainThreadId =
          command.verificationRun?.threadId ??
          command.train.members[0]?.threadId ??
          `train-${command.train.id}`;
        emitMediaArtifactsRecorded(
          ctx,
          command.projectId,
          command.train.repoId,
          trainThreadId,
          command.mediaArtifacts,
          command.verificationRun?.endedAt ?? command.train.updatedAt,
          events,
        );
      }
      let workingState = applyEventsToState(state, events);
      if (command.train.status === "passed" && command.train.adoptable) {
        if (command.train.planId && command.train.targetNodeId) {
          const plan = workingState.executionPlans[command.train.planId];
          const targetNode = findPlanNode(
            workingState,
            command.train.planId,
            command.train.targetNodeId,
          );
          const planNodes = workingState.executionPlanNodes[command.train.planId] ?? [];
          const nodeById = new Map(planNodes.map((n) => [n.nodeId, n]));
          const parentsReady =
            targetNode?.dependsOn.every((depId) => {
              const parent = nodeById.get(depId);
              return (
                parent?.status === "verified" &&
                (!parent.assignedThreadId ||
                  !hasInflightVerificationForThread(workingState, parent.assignedThreadId))
              );
            }) === true;
          if (
            plan &&
            plan.projectId === command.projectId &&
            plan.status === "running" &&
            targetNode &&
            targetNode.stage === "audit" &&
            targetNode.assignedThreadId === null &&
            parentsReady &&
            (targetNode.status === "pending" ||
              targetNode.status === "ready" ||
              targetNode.status === "verifying")
          ) {
            const capProject = workingState.projects[command.projectId];
            if (
              !capProject ||
              countRunningWorkers(workingState, command.projectId) < capProject.maxConcurrentWorkers
            ) {
              workingState = spawnPlanNodeWorker(
                workingState,
                ctx,
                command.projectId,
                plan,
                targetNode,
                events,
                outboxEffects,
                {
                  fromCommitOverride: command.train.verifiedCommitSha,
                  train: command.train,
                },
              );
            }
          }
        } else {
          const prevAdopt = findPendingDecisionBySourceRef(workingState, "adopt", command.train.id);
          if (prevAdopt) {
            emitInvalidateDecision(
              ctx,
              prevAdopt,
              "superseded",
              "superseded_by_new_train_result",
              events,
            );
          }
          let trustLevel: TrustLevel = "trusted";
          for (const member of command.train.members) {
            if (resolveThreadTrustLevel(workingState, member.threadId) === "untrusted") {
              trustLevel = "untrusted";
              break;
            }
          }
          emitUpsertDecisionEvent(
            ctx,
            buildIntegrationTrainAdoptDecision({
              state: workingState,
              ctx,
              train: command.train,
              trustLevel,
            }),
            events,
          );
          workingState = applyEventsToState(state, events);
        }
      } else if (
        command.train.status === "unmergeable" ||
        command.train.status === "failed" ||
        command.train.status === "error"
      ) {
        if (command.train.planId && command.train.targetNodeId) {
          const targetNode = findPlanNode(
            workingState,
            command.train.planId,
            command.train.targetNodeId,
          );
          if (targetNode && targetNode.status !== "verified" && targetNode.status !== "cancelled") {
            events.push({
              eventId: ctx.nextId(),
              projectId: command.projectId,
              repoId: targetNode.repoId,
              aggregateKind: "plan",
              aggregateId: command.train.planId,
              eventType: "ExecutionPlanNodeUpdated",
              eventVersion: 1,
              commandId: ctx.commandId,
              createdAt: ctx.now,
              payload: {
                planId: command.train.planId,
                node: { ...targetNode, status: "blocked" },
                planStatus: "blocked",
              },
            });
          }
        }
        const prevHalt = findPendingDecisionBySourceRef(
          workingState,
          "repair_exhausted",
          command.train.id,
        );
        if (prevHalt) {
          emitInvalidateDecision(ctx, prevHalt, "superseded", "superseded_by_new_halt", events);
        }
        let trustLevel: TrustLevel = "trusted";
        for (const member of command.train.members) {
          if (resolveThreadTrustLevel(workingState, member.threadId) === "untrusted") {
            trustLevel = "untrusted";
            break;
          }
        }
        const haltReason =
          command.train.status === "unmergeable"
            ? "integration_train_conflict"
            : "integration_train_failed";
        emitUpsertDecisionEvent(
          ctx,
          buildIntegrationTrainRepairDecision({
            state: workingState,
            ctx,
            train: command.train,
            reason: haltReason,
            trustLevel,
          }),
          events,
        );
        workingState = applyEventsToState(state, events);
      }
      return { events, outboxEffects, nextState: workingState };
    }

    case "FinalizeIntegrationTrainAdoption": {
      const existingTrain = state.integrationTrains[command.trainId];
      if (!existingTrain || existingTrain.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `IntegrationTrain ${command.trainId} not found in project ${command.projectId}`,
        );
      }
      const updatedTrain: IntegrationTrain = {
        ...existingTrain,
        status: "adopted",
        ...(command.adoptedCommit !== undefined ? { adoptedCommit: command.adoptedCommit } : {}),
        ...(command.prUrl !== undefined ? { prUrl: command.prUrl } : {}),
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: existingTrain.repoId,
        aggregateKind: "verification",
        aggregateId: existingTrain.id,
        eventType: "IntegrationTrainUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { train: updatedTrain },
      });
      if (command.decisionResolution) {
        const decision = state.decisions[command.decisionResolution.decisionId];
        if (decision && decision.status === "pending") {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: existingTrain.repoId,
            aggregateKind: "decision",
            aggregateId: decision.id,
            eventType: "DecisionResolved",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              decision: {
                ...decision,
                status: "resolved",
                chosenOptionId: command.decisionResolution.optionId,
                responseNote: command.decisionResolution.responseNote ?? null,
                resolvedAt: ctx.now,
              },
              optionId: command.decisionResolution.optionId,
              responseNote: command.decisionResolution.responseNote ?? null,
              recordToDecisionsDoc: command.decisionResolution.recordToDecisionsDoc ?? false,
              resolvedAt: ctx.now,
            },
          });
        }
      }
      if (command.strategy !== "pr" && !command.prUrl && command.adoptedCommit) {
        emitThreadsAndTasksMerged(
          state,
          ctx,
          command.projectId,
          existingTrain.members.map((m) => m.threadId),
          events,
        );
      }
      emitAdoptedRoutingOutcomes(
        state,
        ctx,
        command.projectId,
        existingTrain.members.map((m) => m.threadId),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordCrossRepoLinkedPrs": {
      const plan = state.executionPlans[command.planId];
      if (!plan || plan.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `ExecutionPlan ${command.planId} not found in project ${command.projectId}`,
        );
      }
      const nodes = state.executionPlanNodes[plan.id] ?? [];
      const updatedPlan: ExecutionPlan = {
        ...plan,
        linkedPrUrlsByRepoId: {
          ...(plan.linkedPrUrlsByRepoId ?? {}),
          ...command.linkedPrUrlsByRepoId,
        },
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "plan",
        aggregateId: plan.id,
        eventType: "ExecutionPlanPatched",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          plan: updatedPlan,
          nodes,
          reason: "cross_repo_linked_prs",
        },
      });
      const pendingCrossRepoAdopt = findPendingDecisionBySourceRef(state, "adopt", plan.id);
      if (pendingCrossRepoAdopt && pendingCrossRepoAdopt.reason === "cross_repo_plan_verified") {
        const prOption = pendingCrossRepoAdopt.options.find(
          (o) => o.action === "pr" || o.id === "create_linked_prs" || o.id === "pr",
        );
        emitResolveDecisionEvent(
          ctx,
          pendingCrossRepoAdopt,
          prOption?.id ?? "create_linked_prs",
          null,
          false,
          events,
        );
      }
      const adoptedThreadIds = nodes
        .filter((n) => n.status !== "cancelled" && n.stage !== "audit" && n.assignedThreadId)
        .map((n) => n.assignedThreadId as string);
      emitAdoptedRoutingOutcomes(state, ctx, command.projectId, adoptedThreadIds, events);
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordCrossRepoRepoAdopted": {
      const plan = state.executionPlans[command.planId];
      if (!plan || plan.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `ExecutionPlan ${command.planId} not found in project ${command.projectId}`,
        );
      }
      if (command.trainId) {
        const existingTrain = state.integrationTrains[command.trainId];
        if (
          existingTrain &&
          existingTrain.projectId === command.projectId &&
          existingTrain.status !== "adopted"
        ) {
          events.push({
            eventId: ctx.nextId(),
            projectId: command.projectId,
            repoId: existingTrain.repoId,
            aggregateKind: "verification",
            aggregateId: existingTrain.id,
            eventType: "IntegrationTrainUpdated",
            eventVersion: 1,
            commandId: ctx.commandId,
            createdAt: ctx.now,
            payload: {
              train: {
                ...existingTrain,
                status: "adopted",
                adoptedCommit: command.adoptedCommit,
                updatedAt: ctx.now,
              },
            },
          });
        }
      }
      emitThreadsAndTasksMerged(state, ctx, command.projectId, command.threadIds, events);
      const decision = state.decisions[command.decisionId];
      if (decision && decision.status === "pending") {
        const prevCommits = decision.evidence?.adoptedCommitsByRepoId ?? {};
        const nextCommits: Record<string, string> = {
          ...prevCommits,
          [command.repoId]: command.adoptedCommit,
        };
        const adoptedSummary = Object.entries(nextCommits)
          .map(([rId, sha]) => `${rId}@${sha.slice(0, 7)}`)
          .join(", ");
        const baseSummary = decision.evidence?.summary
          ? decision.evidence.summary.replace(/\s*\(Already adopted: [^)]+\)$/, "")
          : `Cross-repo plan "${plan.title}" verified`;
        emitUpsertDecisionEvent(
          ctx,
          {
            ...decision,
            evidence: {
              ...(decision.evidence ?? {}),
              adoptedCommitsByRepoId: nextCommits,
              summary: `${baseSummary} (Already adopted: ${adoptedSummary})`,
            },
          },
          events,
        );
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordWorkspaceVerificationResult": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const thread = state.threads[command.run.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.run.threadId} not found in project ${command.projectId}`,
        );
      }
      const recordedRun: WorkspaceVerificationRun =
        command.harvestWarnings !== undefined
          ? { ...command.run, harvestWarnings: [...command.harvestWarnings] }
          : command.run;
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "verification",
        aggregateId: recordedRun.id,
        eventType: "WorkspaceVerificationRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { run: recordedRun },
      });
      if (command.mediaArtifacts && command.mediaArtifacts.length > 0) {
        emitMediaArtifactsRecorded(
          ctx,
          command.projectId,
          null,
          thread.id,
          command.mediaArtifacts,
          recordedRun.endedAt ?? ctx.now,
          events,
        );
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "SubmitExecutionPlan": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (state.executionPlans[command.planId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `ExecutionPlan ${command.planId} already exists`,
        );
      }
      const coord = state.threads[command.coordinatorThreadId];
      if (!coord || coord.projectId !== command.projectId || coord.role !== "coordinator") {
        throw new OrchestratorError(
          "FORBIDDEN",
          `Caller thread ${command.coordinatorThreadId} is not a coordinator in project ${command.projectId}`,
        );
      }
      const title = command.title.trim();
      const goal = command.goal.trim();
      if (title.length === 0 || goal.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Execution plan title and goal must be non-empty",
        );
      }

      const primaryRepo = findPrimaryRepo(state, command.projectId);
      const validation = validateExecutionPlanSpec({
        projectId: command.projectId,
        planId: command.planId,
        ...(command.template !== undefined ? { template: command.template } : {}),
        ...(command.planVersion !== undefined ? { planVersion: command.planVersion } : {}),
        nodes: command.nodes,
        ...(command.allowedRepoIds !== undefined ? { allowedRepoIds: command.allowedRepoIds } : {}),
        repositories: state.repositories,
        verificationSpecs: state.verificationSpecs,
        primaryRepoId: primaryRepo?.id ?? null,
      });
      if (!validation.ok) {
        throw new OrchestratorError("INVALID_STATE", `${validation.code}: ${validation.message}`, {
          reason: validation.code,
        });
      }

      const permissionEnvelope: PermissionEnvelope = {
        allowedRepoIds: validation.allowedRepoIds,
        allowWorktreeMutations: true,
        allowedVerificationSpecHashes: validation.allowedVerificationSpecHashes,
        extraAllowedCommands: mergeExtraAllowedCommands([], command.extraAllowedCommands),
      };

      const plan: ExecutionPlan = {
        id: command.planId,
        projectId: command.projectId,
        coordinatorThreadId: command.coordinatorThreadId,
        title,
        goal,
        template: validation.template,
        status: "awaiting_approval",
        permissionEnvelope,
        revision: 1,
        planVersion: validation.planVersion,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };

      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "plan",
        aggregateId: plan.id,
        eventType: "ExecutionPlanSubmitted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { plan, nodes: validation.nodes },
      });

      const coordActiveTurn = findActiveTurnForThread(state, coord.id);
      const trustLevel: TrustLevel =
        command.trustLevel === "untrusted" || coordActiveTurn?.trustLevel === "untrusted"
          ? "untrusted"
          : "trusted";
      const decisionId = command.decisionId ?? ctx.nextId();
      emitUpsertDecisionEvent(
        ctx,
        buildPlanApprovalDecision({
          state,
          ctx,
          decisionId,
          plan,
          nodes: validation.nodes,
          trustLevel,
          isPatch: false,
        }),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "ProposePlanPatch": {
      const plan = state.executionPlans[command.planId];
      if (!plan || plan.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `ExecutionPlan ${command.planId} not found in project ${command.projectId}`,
        );
      }
      if (command.coordinatorThreadId !== undefined) {
        const caller = state.threads[command.coordinatorThreadId];
        if (!caller || caller.projectId !== command.projectId || caller.role !== "coordinator") {
          throw new OrchestratorError(
            "FORBIDDEN",
            `Caller thread ${command.coordinatorThreadId} is not a coordinator in project ${command.projectId}`,
          );
        }
      }
      if (plan.status === "cancelled" || plan.status === "completed") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot patch ExecutionPlan ${plan.id} in status "${plan.status}"`,
        );
      }
      if (plan.revision !== command.expectedRevision) {
        throw new OrchestratorError(
          "VERSION_CONFLICT",
          `Plan revision conflict on ${plan.id}: expected ${command.expectedRevision}, current is ${plan.revision}`,
          { currentRevision: plan.revision, expectedRevision: command.expectedRevision },
        );
      }
      const patchReason = command.reason.trim();
      if (patchReason.length === 0) {
        throw new OrchestratorError("INVALID_STATE", "Plan patch reason must be non-empty");
      }

      const existingNodes = state.executionPlanNodes[plan.id] ?? [];
      const cancelIds = (command.cancelNodeIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      const addNodes = command.addNodes ?? [];
      if (cancelIds.length === 0 && addNodes.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "ProposePlanPatch requires at least one node in addNodes or cancelNodeIds",
        );
      }

      const validatedPatch = buildValidatedPlanPatchResult({
        state,
        projectId: command.projectId,
        plan,
        existingNodes,
        addNodes,
        cancelNodeIds: cancelIds,
      });

      let decisionPlan = plan;
      let decisionNodes = existingNodes;
      let deferredPatch: ExecutionPlanPendingPatch | null = null;
      if (plan.status === "awaiting_approval") {
        decisionPlan = {
          ...plan,
          revision: plan.revision + 1,
          permissionEnvelope: {
            ...plan.permissionEnvelope,
            allowedRepoIds: validatedPatch.updatedAllowedRepoIds,
            allowedVerificationSpecHashes: validatedPatch.updatedSpecHashes,
          },
          updatedAt: ctx.now,
        };
        decisionNodes = [...validatedPatch.mergedNodes];
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: null,
          aggregateKind: "plan",
          aggregateId: plan.id,
          eventType: "ExecutionPlanPatched",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            plan: decisionPlan,
            nodes: decisionNodes,
            reason: patchReason,
          },
        });
      } else {
        deferredPatch = {
          baseRevision: plan.revision,
          reason: patchReason,
          addNodes: addNodes.map((n) => ({
            nodeId: n.nodeId.trim(),
            stage: n.stage,
            title: n.title,
            prompt: n.prompt,
            ...(n.repoId !== undefined ? { repoId: n.repoId } : {}),
            ...(n.dependsOn !== undefined ? { dependsOn: n.dependsOn } : {}),
            ...(n.scopeHints !== undefined ? { scopeHints: n.scopeHints } : {}),
            ...(n.lockUpstreamTests !== undefined
              ? { lockUpstreamTests: n.lockUpstreamTests }
              : {}),
            ...(n.requestedSlot !== undefined ? { requestedSlot: n.requestedSlot } : {}),
            ...(n.proofMode !== undefined ? { proofMode: n.proofMode } : {}),
            ...(n.reproCommandIds !== undefined ? { reproCommandIds: n.reproCommandIds } : {}),
          })),
          cancelNodeIds: cancelIds,
        };
      }

      const prevPendingApproval = findPendingDecisionBySourceRef(state, "plan_approval", plan.id);
      if (prevPendingApproval) {
        emitInvalidateDecision(
          ctx,
          prevPendingApproval,
          "superseded",
          "superseded_by_plan_patch",
          events,
        );
      }

      const coordId = command.coordinatorThreadId ?? plan.coordinatorThreadId;
      const coordActiveTurn = findActiveTurnForThread(state, coordId);
      const trustLevel: TrustLevel =
        command.trustLevel === "untrusted" || coordActiveTurn?.trustLevel === "untrusted"
          ? "untrusted"
          : "trusted";
      const decisionId = command.decisionId ?? ctx.nextId();
      emitUpsertDecisionEvent(
        ctx,
        buildPlanApprovalDecision({
          state,
          ctx,
          decisionId,
          plan: decisionPlan,
          nodes: decisionNodes,
          trustLevel,
          isPatch: true,
          patchReason,
          ...(deferredPatch ? { planPatch: deferredPatch } : {}),
        }),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "EscalateDecision": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      if (command.coordinatorThreadId !== undefined) {
        const caller = state.threads[command.coordinatorThreadId];
        if (!caller || caller.projectId !== command.projectId || caller.role !== "coordinator") {
          throw new OrchestratorError(
            "FORBIDDEN",
            `Caller thread ${command.coordinatorThreadId} is not a coordinator in project ${command.projectId}`,
          );
        }
      }
      const question = command.question.trim();
      if (question.length === 0) {
        throw new OrchestratorError("INVALID_STATE", "EscalateDecision question must be non-empty");
      }
      if (command.options.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "EscalateDecision requires at least one option",
        );
      }
      const optionIds = new Set<string>();
      for (const opt of command.options) {
        if (!opt.id.trim() || !opt.label.trim()) {
          throw new OrchestratorError(
            "INVALID_STATE",
            "Each EscalateDecision option requires non-empty id and label",
          );
        }
        if (optionIds.has(opt.id)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Duplicate option id "${opt.id}" in EscalateDecision`,
          );
        }
        optionIds.add(opt.id);
      }
      if (
        command.recommendedOptionId !== undefined &&
        command.recommendedOptionId !== null &&
        !optionIds.has(command.recommendedOptionId)
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid recommendedOptionId "${command.recommendedOptionId}"`,
        );
      }

      const blockedThreadIds: string[] = [];
      const blockedThreadSet = new Set<string>();
      const derivedNodeIds: string[] = [];
      const derivedNodeSet = new Set<string>();
      let effectiveTrust: TrustLevel = command.trustLevel ?? "trusted";
      if (command.coordinatorThreadId) {
        const coordTurn = findActiveTurnForThread(state, command.coordinatorThreadId);
        if (coordTurn?.trustLevel === "untrusted") {
          effectiveTrust = "untrusted";
        }
      }

      for (const rawTid of command.blockedThreadIds) {
        const tid = rawTid.trim();
        if (tid.length === 0 || blockedThreadSet.has(tid)) {
          continue;
        }
        const t = state.threads[tid];
        if (!t || t.projectId !== command.projectId || t.role !== "worker") {
          throw new OrchestratorError(
            "NOT_FOUND",
            `Worker thread ${tid} not found in project ${command.projectId}`,
          );
        }
        blockedThreadSet.add(tid);
        blockedThreadIds.push(tid);
        if (t.planNodeId && !derivedNodeSet.has(t.planNodeId)) {
          derivedNodeSet.add(t.planNodeId);
          derivedNodeIds.push(t.planNodeId);
        }
        if (resolveThreadTrustLevel(state, tid) === "untrusted") {
          effectiveTrust = "untrusted";
        }
      }

      if (blockedThreadIds.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "EscalateDecision requires at least one blockedThreadId",
        );
      }

      const blockedNodeIds =
        command.blockedNodeIds !== undefined
          ? Array.from(new Set(command.blockedNodeIds))
          : derivedNodeIds;

      // Supersede per-worker pending needs_input Decision(kind: "question") records
      for (const dec of Object.values(state.decisions)) {
        if (
          dec.projectId === command.projectId &&
          dec.status === "pending" &&
          dec.kind === "question" &&
          dec.reason === "needs_input" &&
          ((dec.threadId !== null && blockedThreadSet.has(dec.threadId)) ||
            dec.blockingScope.blockedThreadIds.some((tid) => blockedThreadSet.has(tid)))
        ) {
          emitInvalidateDecision(ctx, dec, "superseded", "superseded", events);
        }
      }

      const compressedDecision = buildEscalateQuestionDecision({
        state,
        ctx,
        decisionId: command.decisionId,
        projectId: command.projectId,
        sourceRefId: command.sourceRefId ?? command.coordinatorThreadId ?? command.decisionId,
        question,
        options: command.options,
        recommendedOptionId: command.recommendedOptionId ?? null,
        blockedThreadIds,
        blockedNodeIds,
        ...(command.impactSummary !== undefined ? { impactSummary: command.impactSummary } : {}),
        reason: command.reason ?? "escalated_question",
        trustLevel: effectiveTrust,
      });
      const latest = latestWorkerNotifications(state, command.projectId);
      const blockedInboxItemIds = blockedThreadIds.flatMap((id) => {
        const item = latest.get(id);
        return item && state.threads[id]?.status === "blocked" ? [item.id] : [];
      });
      emitUpsertDecisionEvent(
        ctx,
        blockedInboxItemIds.length
          ? {
              ...compressedDecision,
              evidence: { ...compressedDecision.evidence, blockedInboxItemIds },
            }
          : compressedDecision,
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RunIntegrationTrain": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const repo = selectGitRepository(state, command.projectId, command.repoId);
      if (!repo) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Integration train requires a connected Git repository",
        );
      }
      const repoSpec = getRepoVerificationSpec(state, repo.id);
      if (!repoSpec) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Repository ${repo.id} has no configured VerificationSpec commands`,
        );
      }
      const trainId = command.trainId ?? ctx.nextId();
      if (state.integrationTrains[trainId]) {
        throw new OrchestratorError("ALREADY_EXISTS", `IntegrationTrain ${trainId} already exists`);
      }

      const uniqueThreadIds = Array.from(
        new Set(command.threadIds.map((t) => t.trim()).filter((t) => t.length > 0)),
      );
      if (uniqueThreadIds.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "RunIntegrationTrain requires at least one threadId",
        );
      }

      const members: IntegrationTrainMember[] = [];
      let baseSha: string | null = state.repoBaseShaByRepoId[repo.id] ?? null;
      for (const tid of uniqueThreadIds) {
        const thread = state.threads[tid];
        if (!thread || thread.projectId !== command.projectId) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `Thread ${tid} not found in project ${command.projectId}`,
          );
        }
        if (thread.repoId !== repo.id) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Thread ${tid} does not belong to repository ${repo.id}`,
          );
        }
        let latestAdoptableRun: VerificationRun | undefined;
        for (const run of Object.values(state.verificationRuns)) {
          if (
            run.threadId === tid &&
            run.repoId === repo.id &&
            run.status === "passed" &&
            run.adoptable &&
            (!thread.latestCheckpointRef || run.checkpointRef === thread.latestCheckpointRef)
          ) {
            if (!latestAdoptableRun || run.startedAt >= latestAdoptableRun.startedAt) {
              latestAdoptableRun = run;
            }
          }
        }
        const checkpointRef =
          latestAdoptableRun?.checkpointRef ?? thread.latestCheckpointRef ?? null;
        if (!checkpointRef) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Thread ${tid} has no checkpointRef eligible for integration train`,
          );
        }
        if (!baseSha && latestAdoptableRun?.baseSha) {
          baseSha = latestAdoptableRun.baseSha;
        }
        members.push({
          threadId: tid,
          checkpointRef,
          headTreeHash: latestAdoptableRun?.headTreeHash ?? null,
          verificationRunId: latestAdoptableRun?.id ?? null,
          nodeId: thread.planNodeId ?? null,
          baseSha: latestAdoptableRun?.baseSha ?? null,
        });
      }

      let validatedTargetNode: ExecutionPlanNode | null = null;
      if (command.planId !== undefined || command.targetNodeId !== undefined) {
        if (!command.planId || !command.targetNodeId) {
          throw new OrchestratorError(
            "INVALID_STATE",
            "RunIntegrationTrain requires both planId and targetNodeId when either is provided",
          );
        }
        const plan = state.executionPlans[command.planId];
        if (!plan || plan.projectId !== command.projectId) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `ExecutionPlan ${command.planId} not found in project ${command.projectId}`,
          );
        }
        if (plan.status !== "running") {
          throw new OrchestratorError(
            "INVALID_STATE",
            `IntegrationTrain cannot target plan ${plan.id} in status "${plan.status}"`,
          );
        }
        const targetNode = findPlanNode(state, command.planId, command.targetNodeId);
        if (!targetNode) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `Target node ${command.targetNodeId} not found in plan ${command.planId}`,
          );
        }
        if (targetNode.stage !== "audit" || targetNode.repoId !== repo.id) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Target node ${targetNode.nodeId} must be an audit node in repository ${repo.id}`,
          );
        }
        if (
          (targetNode.status !== "pending" && targetNode.status !== "ready") ||
          targetNode.assignedThreadId !== null
        ) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Target audit node ${targetNode.nodeId} is not launchable (status=${targetNode.status})`,
          );
        }
        const planNodesById = new Map(
          (state.executionPlanNodes[plan.id] ?? []).map((n) => [n.nodeId, n]),
        );
        const expectedDepThreadIds = new Set<string>();
        for (const depId of targetNode.dependsOn) {
          const depNode = planNodesById.get(depId);
          if (depNode?.status !== "verified" || !depNode.assignedThreadId) {
            throw new OrchestratorError(
              "INVALID_STATE",
              `Upstream dependency node "${depId}" of ${targetNode.nodeId} is not verified`,
            );
          }
          expectedDepThreadIds.add(depNode.assignedThreadId);
        }
        const providedSet = new Set(uniqueThreadIds);
        const membersMatchDeps =
          expectedDepThreadIds.size > 0 &&
          expectedDepThreadIds.size === providedSet.size &&
          Array.from(expectedDepThreadIds).every((id) => providedSet.has(id));
        if (!membersMatchDeps) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `IntegrationTrain threadIds must match verified dependencies of audit node ${targetNode.nodeId}`,
          );
        }
        validatedTargetNode = targetNode;
      }

      const requestedBaseTarget: "local" | "remote" = command.baseTarget ?? "local";
      const train: IntegrationTrain = {
        id: trainId,
        projectId: command.projectId,
        repoId: repo.id,
        planId: command.planId ?? null,
        targetNodeId: command.targetNodeId ?? null,
        members,
        baseTarget: requestedBaseTarget,
        baseRef:
          requestedBaseTarget === "remote"
            ? `refs/remotes/origin/${repo.defaultBaseBranch}`
            : `refs/heads/${repo.defaultBaseBranch}`,
        baseSha,
        combinedTreeHash: null,
        verifiedCommitSha: null,
        verificationRunId: null,
        specHash: repoSpec.specHash,
        adoptable: false,
        conflictingThreadId: null,
        conflictingFiles: [],
        prUrl: null,
        adoptedCommit: null,
        status: "queued",
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: repo.id,
        aggregateKind: "verification",
        aggregateId: trainId,
        eventType: "IntegrationTrainUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { train },
      });
      if (command.planId && validatedTargetNode) {
        events.push({
          eventId: ctx.nextId(),
          projectId: command.projectId,
          repoId: validatedTargetNode.repoId,
          aggregateKind: "plan",
          aggregateId: command.planId,
          eventType: "ExecutionPlanNodeUpdated",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: ctx.now,
          payload: {
            planId: command.planId,
            node: { ...validatedTargetNode, status: "verifying" },
          },
        });
      }
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "RUN_INTEGRATION_TRAIN",
        idempotencyClass: "at-most-once",
        payload: {
          trainId,
          repoId: repo.id,
          threadIds: uniqueThreadIds,
          ...(command.planId !== undefined ? { planId: command.planId } : {}),
          ...(command.targetNodeId !== undefined ? { targetNodeId: command.targetNodeId } : {}),
          ...(requestedBaseTarget === "remote" ? { baseTarget: "remote" } : {}),
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RunWorkspaceVerification": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      if (thread.status === "archived") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot run workspace verification on archived thread ${thread.id}`,
        );
      }
      if (findActiveTurnForThread(state, thread.id)) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Cannot run workspace verification while thread ${thread.id} has an active turn`,
        );
      }
      if (command.commands.length === 0) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "RunWorkspaceVerification requires at least one verification command",
        );
      }
      const runId = command.runId ?? ctx.nextId();
      if (state.workspaceVerificationRuns[runId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `WorkspaceVerificationRun ${runId} already exists`,
        );
      }
      for (const existingRun of Object.values(state.workspaceVerificationRuns)) {
        if (
          existingRun.threadId === thread.id &&
          (existingRun.status === "queued" ||
            existingRun.status === "awaiting_approval" ||
            existingRun.status === "running")
        ) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Thread ${thread.id} already has an in-flight workspace verification run`,
          );
        }
      }

      const run: WorkspaceVerificationRun = {
        id: runId,
        projectId: command.projectId,
        threadId: thread.id,
        turnId: null,
        manifestSha256: "",
        fileCount: 0,
        totalBytes: 0,
        commands: command.commands,
        executedCommandIds: [],
        status: "queued",
        exitCode: null,
        failedCommandId: null,
        logBlobSha256: null,
        logDigest: null,
        sandboxMode: null,
        startedAt: ctx.now,
        endedAt: null,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "verification",
        aggregateId: runId,
        eventType: "WorkspaceVerificationRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { run },
      });
      outboxEffects.push({
        id: ctx.nextId(),
        projectId: command.projectId,
        effectType: "RUN_WORKSPACE_VERIFICATION",
        idempotencyClass: "at-most-once",
        payload: {
          runId,
          threadId: thread.id,
          turnId: null,
          commands: command.commands,
        },
      });
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RequestWorkspaceVerificationApproval": {
      if (!state.projects[command.projectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== command.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in project ${command.projectId}`,
        );
      }
      const existing = state.workspaceVerificationRuns[command.runId];
      if (existing && existing.status !== "queued" && existing.status !== "running") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `WorkspaceVerificationRun ${existing.id} cannot request approval from status "${existing.status}"`,
        );
      }
      const awaitingRun: WorkspaceVerificationRun = {
        id: command.runId,
        projectId: command.projectId,
        threadId: command.threadId,
        turnId: command.turnId ?? existing?.turnId ?? null,
        manifestSha256: command.manifestSha256,
        fileCount: command.fileCount,
        totalBytes: command.totalBytes,
        commands: command.commands,
        executedCommandIds: existing?.executedCommandIds ?? [],
        status: "awaiting_approval",
        exitCode: null,
        failedCommandId: null,
        logBlobSha256: null,
        logDigest: null,
        sandboxMode: command.sandboxMode,
        startedAt: command.startedAt ?? existing?.startedAt ?? ctx.now,
        endedAt: null,
      };
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "verification",
        aggregateId: awaitingRun.id,
        eventType: "WorkspaceVerificationRecorded",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { run: awaitingRun },
      });
      const prevApproval = findPendingDecisionBySourceRef(state, "permission", awaitingRun.id);
      if (prevApproval) {
        emitInvalidateDecision(
          ctx,
          prevApproval,
          "superseded",
          "superseded_by_new_approval",
          events,
        );
      }
      const decisionId = command.decisionId ?? ctx.nextId();
      const trustLevel = resolveThreadTrustLevel(state, command.threadId, awaitingRun.turnId);
      emitUpsertDecisionEvent(
        ctx,
        buildWorkspaceVerificationApprovalDecision({
          state,
          ctx,
          decisionId,
          run: awaitingRun,
          threadTitle: thread.title,
          commands: command.commands,
          sandboxMode: command.sandboxMode,
          reason: command.reason,
          trustLevel,
        }),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "CoordinatorRequest": {
      const { projectId, threadId, tool, args: a, decisionId } = command;
      const caller = state.threads[threadId];
      if (
        caller?.role !== "coordinator" ||
        caller.projectId !== projectId ||
        findActiveTurnForThread(state, threadId)?.trustLevel === "untrusted"
      )
        throw new OrchestratorError("FORBIDDEN", "Trusted Coordinator required");
      function check(ok: unknown): asserts ok {
        if (!ok) throw new OrchestratorError("INVALID_STATE", `Invalid ${tool} arguments`);
      }
      function field(value: unknown, max: number) {
        check(typeof value === "string" && value.trim() && value.length <= max);
        return value.trim();
      }
      if (tool === "schedule_followup") {
        const target =
          a["targetThreadId"] === undefined ? threadId : field(a["targetThreadId"], 128);
        const targetThread = state.threads[target];
        check(
          targetThread?.projectId === projectId &&
            (target === threadId ||
              (targetThread.role === "worker" &&
                (a["action"] === "cancel" ||
                  ["idle", "reminded", "completed", "blocked", "needs_input"].includes(
                    targetThread.status,
                  )))),
        );
        if (a["action"] === "cancel")
          return decideCommand(state, { type: "CancelReminder", projectId, threadId: target }, ctx);
        const delay = a["delayMinutes"];
        check(
          a["action"] === "schedule" && (delay === undefined) !== (a["remindAt"] === undefined),
        );
        check(
          delay === undefined ||
            (typeof delay === "number" && Number.isInteger(delay) && delay >= 1 && delay <= 10080),
        );
        const remindAt = delay === undefined ? a["remindAt"] : ctx.now + delay * 60000;
        check(
          typeof remindAt === "number" &&
            Number.isSafeInteger(remindAt) &&
            remindAt > ctx.now &&
            remindAt <= ctx.now + 604800000,
        );
        return decideCommand(
          state,
          {
            type: "ScheduleReminder",
            scheduledBy: "coordinator",
            projectId,
            threadId: target,
            remindAt,
            ...(a["note"] !== undefined ? { note: field(a["note"], 240) } : {}),
          },
          ctx,
        );
      }
      let expectedSubscription: string | undefined;
      let change: import("@anyprojects/contracts").ProposedChange;
      let recommendedOptionId: string | null = null;
      let preview: string;
      if (tool === "propose_goal") {
        const sections = a["sections"],
          version = a["expectedVersion"];
        check(Array.isArray(sections) && sections.length > 0 && sections.length <= 12);
        check(
          version === undefined ||
            (typeof version === "number" && Number.isSafeInteger(version) && version >= 0),
        );
        const parsed = sections.map((s: unknown) => {
          check(s && typeof s === "object" && "heading" in s && "body" in s);
          return {
            sectionId: "sectionId" in s ? field(s.sectionId, 128) : ctx.nextId(),
            heading: field(s.heading, 160),
            body: field(s.body, 4000),
          };
        });
        check(new Set(parsed.map((s) => s.sectionId)).size === parsed.length);
        change = {
          type: "UpdateGoalDocument",
          projectId,
          sections: parsed,
          expectedVersion: version ?? getSharedContext(state, projectId).docs.goal?.version ?? 0,
        };
        preview = parsed.map((s) => `${s.heading}\n${s.body}`).join("\n\n");
      } else {
        const action = a["action"];
        check(
          action === "create" || action === "update" || action === "disable" || action === "delete",
        );
        const subscriptionId = action === "create" ? ctx.nextId() : field(a["subscriptionId"], 128);
        const old = state.subscriptions[subscriptionId];
        if (old) expectedSubscription = subscriptionSnapshot(old);
        check(action === "create" || old?.projectId === projectId);
        const raw = a["config"];
        check(
          raw === undefined || (raw !== null && typeof raw === "object" && !Array.isArray(raw)),
        );
        const source = a["kind"] ?? (raw && "source" in raw ? raw.source : old?.source);
        check(
          source === "cron" ||
            source === "github_pr" ||
            source === "github_ci" ||
            source === "slack",
        );
        check(!old || source === old.source);
        if (raw !== undefined) {
          const keys = {
            cron: ["schedule", "timezone", "trustLevel", "onlyWhenChanged", "prompt"],
            github_pr: ["repo", "events", "baseBranch", "pollIntervalSeconds"],
            github_ci: ["repo", "branch", "prNumber", "workflowNames", "pollIntervalSeconds"],
            slack: ["channelId", "keywords", "mentionOnly"],
          };
          check(
            Object.keys(raw).every((k) => k === "source" || keys[source].includes(k)) &&
              (!("source" in raw) || raw.source === source),
          );
        }
        if (action === "disable" || action === "delete")
          check(
            raw === undefined &&
              a["name"] === undefined &&
              a["promptTemplate"] === undefined &&
              a["cooldownMs"] === undefined,
          );
        if (action === "update")
          check(
            raw !== undefined ||
              a["name"] !== undefined ||
              a["promptTemplate"] !== undefined ||
              a["cooldownMs"] !== undefined,
          );
        const cooldown = a["cooldownMs"];
        check(
          cooldown === undefined ||
            (typeof cooldown === "number" &&
              Number.isSafeInteger(cooldown) &&
              cooldown >= 0 &&
              cooldown <= 86400000),
        );
        const config = {
          ...old?.config,
          ...raw,
          source,
          ...(cooldown === undefined ? {} : { cooldownMs: cooldown }),
          ...(a["promptTemplate"] === undefined
            ? {}
            : {
                [source === "cron" ? "prompt" : "promptTemplate"]: field(a["promptTemplate"], 4000),
              }),
        } as SubscriptionConfig;
        if (config.source === "cron") {
          check(
            typeof config.schedule === "string" &&
              (config.trustLevel === undefined ||
                config.trustLevel === "trusted" ||
                config.trustLevel === "untrusted"),
          );
          if (action === "create" && config.onlyWhenChanged === undefined)
            Object.assign(config, { onlyWhenChanged: true });
        }
        if (config.source === "cron")
          check(config.timezone == null || typeof config.timezone === "string");
        if (config.source === "github_pr")
          check(
            Array.isArray(config.events) &&
              config.events.every((e) =>
                ["opened", "review_comment", "issue_comment"].includes(e),
              ) &&
              (config.baseBranch == null || typeof config.baseBranch === "string"),
          );
        if (config.source === "github_ci")
          check(
            (config.branch == null || typeof config.branch === "string") &&
              (config.prNumber == null ||
                (Number.isSafeInteger(config.prNumber) && config.prNumber > 0)) &&
              (config.workflowNames === undefined ||
                (Array.isArray(config.workflowNames) &&
                  config.workflowNames.every((n) => typeof n === "string"))),
          );
        if (config.source === "slack")
          check(
            typeof config.mentionOnly === "boolean" &&
              (config.keywords === undefined ||
                (Array.isArray(config.keywords) &&
                  config.keywords.every((k) => typeof k === "string"))),
          );
        if (config.source === "github_ci" || config.source === "github_pr")
          check(typeof config.repo === "string");
        if (action === "delete") change = { type: "DeleteSubscription", projectId, subscriptionId };
        else if (action === "disable")
          change = { type: "UpdateSubscription", projectId, subscriptionId, enabled: false };
        else {
          const name = field(a["name"] ?? old?.name, SUBSCRIPTION_NAME_MAX_CHARS);
          change =
            action === "create"
              ? {
                  type: "CreateSubscription",
                  projectId,
                  subscriptionId,
                  name,
                  config,
                  enabled: true,
                }
              : { type: "UpdateSubscription", projectId, subscriptionId, name, config };
        }
        if (action === "disable" || action === "delete") recommendedOptionId = "approve";
        preview = JSON.stringify({ action, subscription: old?.name, ...change });
      }
      decideCommand(state, change, ctx);
      const summary = a["summary"] === undefined ? "" : `${field(a["summary"], 240)}\n`;
      const decision = buildEscalateQuestionDecision({
        state,
        ctx,
        projectId,
        decisionId,
        sourceRefId: decisionId,
        question:
          tool === "propose_goal" ? "Replace the project goal?" : "Apply this subscription change?",
        reason: tool === "propose_goal" ? "goal_proposal" : "subscription_proposal",
        trustLevel: "trusted",
        options: [
          { id: "approve", label: "Approve", riskLevel: "low" },
          { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
        ],
        recommendedOptionId,
        blockedThreadIds: [],
        blockedNodeIds: [],
      });
      emitUpsertDecisionEvent(
        ctx,
        {
          ...decision,
          evidence: {
            summary: summary + preview,
            proposedChange: change,
            ...(expectedSubscription ? { expectedSubscription } : {}),
          },
        },
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }
    case "ProposeRoutingUpdateFromMcp": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const caller = state.threads[command.coordinatorThreadId];
      if (
        command.callerRole !== "coordinator" ||
        caller?.role !== "coordinator" ||
        caller.projectId !== project.id
      ) {
        throw new OrchestratorError(
          "FORBIDDEN",
          "Only the project coordinator can propose routing updates",
        );
      }
      if (
        command.trustLevel !== "trusted" ||
        findActiveTurnForThread(state, caller.id)?.trustLevel === "untrusted"
      ) {
        throw new OrchestratorError(
          "FORBIDDEN",
          "Routing updates cannot be proposed on untrusted turns",
        );
      }
      const parsed = parseRoutingUpdatePatch(command.patch);
      if (!parsed.ok) {
        throw new OrchestratorError("INVALID_STATE", `Invalid routing update: ${parsed.error}`);
      }
      const patch = parsed.value;
      if (isRoutingUpdateNoop(patch, project)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          "Every proposed route already matches the current configuration",
        );
      }
      if (state.decisions[command.decisionId]) {
        throw new OrchestratorError(
          "ALREADY_EXISTS",
          `Decision ${command.decisionId} already exists`,
        );
      }
      // 同じスロットの古い提案を残すと、後から承認した側が新しい設定を戻してしまう。
      const slots = new Set(patch.updates.map(({ slot }) => slot));
      for (const pending of Object.values(state.decisions)) {
        if (
          pending.projectId === project.id &&
          pending.status === "pending" &&
          pending.reason === ROUTING_UPDATE_PROPOSAL_DECISION_REASON &&
          pending.evidence?.routingPatch?.updates.some(({ slot }) => slots.has(slot))
        ) {
          emitInvalidateDecision(ctx, pending, "superseded", "superseded_by_new_proposal", events);
        }
      }
      emitUpsertDecisionEvent(
        ctx,
        buildRoutingUpdateProposalDecision(state, ctx.now, {
          decisionId: command.decisionId,
          projectId: project.id,
          coordinatorThreadId: caller.id,
          patch,
        }),
        events,
      );
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordRoutingRecommendationDecision": {
      const project = state.projects[command.projectId];
      if (!project) {
        throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
      }
      const rec = command.recommendation;
      if (rec.projectId !== command.projectId) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Recommendation projectId ${rec.projectId} does not match ${command.projectId}`,
        );
      }
      // 推薦の計算後にユーザーが固定した場合も、承認カードを出さない。
      if (resolveSlotPin(rec.slot, project)?.source === "user") {
        return finalizeDecision(state, events, outboxEffects);
      }
      // 推薦の計算後に世代が変わった場合も同じ。次の計算で新しい世代の推薦を出す。
      if (
        !isRecommendationGenerationCurrent(
          Object.values(state.routingOutcomes),
          command.projectId,
          rec,
        )
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }
      if (
        isRecommendationSuppressedByDecisions({
          existingDecisions: Object.values(state.decisions),
          projectId: command.projectId,
          slot: rec.slot,
          recommendedProfileId: rec.recommendedProfileId,
          recommendationId: rec.id,
          dismissCooldownMs: command.dismissCooldownMs,
          now: ctx.now,
        })
      ) {
        return finalizeDecision(state, events, outboxEffects);
      }
      const decision = buildRoutingRecommendationDecision(
        state,
        {
          now: ctx.now,
          commandId: ctx.commandId,
          nextId: command.decisionId ? () => command.decisionId as string : ctx.nextId,
        },
        rec,
      );
      emitUpsertDecisionEvent(ctx, decision, events);
      return finalizeDecision(state, events, outboxEffects);
    }

    case "RecordMediaArtifacts": {
      const eventProjectId = command.projectId === CHAT_SCOPE ? CHAT_SCOPE : command.projectId;
      if (eventProjectId !== CHAT_SCOPE && !state.projects[eventProjectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${eventProjectId} not found`);
      }
      const thread = state.threads[command.threadId];
      if (!thread || thread.projectId !== eventProjectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${command.threadId} not found in ${eventProjectId}`,
        );
      }
      if (command.artifacts.length > 0) {
        emitMediaArtifactsRecorded(
          ctx,
          command.projectId,
          thread.repoId ?? null,
          thread.id,
          command.artifacts,
          ctx.now,
          events,
        );
      }
      return finalizeDecision(state, events, outboxEffects);
    }

    case "EvictMediaArtifacts": {
      const eventProjectId = command.projectId === CHAT_SCOPE ? CHAT_SCOPE : command.projectId;
      if (eventProjectId !== CHAT_SCOPE && !state.projects[eventProjectId]) {
        throw new OrchestratorError("NOT_FOUND", `Project ${eventProjectId} not found`);
      }
      const payloadProjectId = eventProjectId === CHAT_SCOPE ? null : eventProjectId;
      const seen = new Set<string>();
      const evictableIds: string[] = [];
      for (const rawId of command.artifactIds) {
        const artifactId = rawId.trim();
        if (!artifactId || seen.has(artifactId)) {
          continue;
        }
        seen.add(artifactId);
        const existing = state.mediaArtifacts[artifactId];
        if (
          existing &&
          existing.projectId === payloadProjectId &&
          existing.availability !== "evicted"
        ) {
          evictableIds.push(artifactId);
        }
      }
      if (evictableIds.length > 0) {
        events.push({
          eventId: ctx.nextId(),
          projectId: eventProjectId,
          repoId: null,
          aggregateKind: "media",
          aggregateId: evictableIds[0] as string,
          eventType: "MediaArtifactsEvicted",
          eventVersion: 1,
          commandId: ctx.commandId,
          createdAt: command.evictedAt,
          payload: {
            projectId: payloadProjectId,
            artifactIds: evictableIds,
            evictedAt: command.evictedAt,
            reason: command.reason,
          },
        });
      }
      return finalizeDecision(state, events, outboxEffects);
    }
  }
}

function emitMediaArtifactsRecorded(
  ctx: DecisionContext,
  projectId: string | null,
  repoId: string | null,
  threadId: string,
  artifacts: readonly MediaArtifact[],
  createdAt: number,
  events: DomainEvent[],
): void {
  const eventProjectId = projectId === null ? CHAT_SCOPE : projectId;
  const payloadProjectId = eventProjectId === CHAT_SCOPE ? null : eventProjectId;
  const normalizedArtifacts: MediaArtifact[] = artifacts.map((artifact) => {
    if (artifact.threadId !== threadId) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `MediaArtifact ${artifact.id} threadId ${artifact.threadId} does not match ${threadId}`,
      );
    }
    return artifact.projectId === payloadProjectId
      ? artifact
      : { ...artifact, projectId: payloadProjectId };
  });
  events.push({
    eventId: ctx.nextId(),
    projectId: eventProjectId,
    repoId,
    aggregateKind: "media",
    aggregateId: threadId,
    eventType: "MediaArtifactsRecorded",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt,
    payload: {
      projectId: payloadProjectId,
      threadId,
      artifacts: normalizedArtifacts,
    },
  });
}
