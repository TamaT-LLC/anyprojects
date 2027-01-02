import type {
  ArenaGroup,
  BtwChipItem,
  Command,
  CoordinatorInboxItem,
  CoordinatorViolation,
  Decision,
  DomainEvent,
  Elicitation,
  ElicitationFormSchema,
  EngineCircuitStatus,
  EngineId,
  ExecutionPlan,
  ExecutionPlanNode,
  FailoverSuggestion,
  IntegrationTrain,
  MediaArtifact,
  MessageItem,
  OutboxEffect,
  Permission,
  PrivilegedCommandSummary,
  Project,
  ProjectRepository,
  PullRequestInfo,
  RepositoryVerificationSpec,
  ReviewVerdict,
  RoutingAvailability,
  RoutingOutcome,
  SharedContextState,
  SubscriptionRecord,
  TaskItem,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ThreadWorktreeInfo,
  ToolCallItem,
  ToolFailureAttribution,
  TrustLevel,
  Turn,
  VerificationRun,
  WorkspaceVerificationRun,
} from "@anyprojects/contracts";

export const ENGINE_PRIORITY_ORDER: readonly EngineId[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
];

export const DEFAULT_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1_000;

export interface DecisionContext {
  readonly arenaCheckpointRef?: string;
  readonly landedCheckpoints?: readonly string[];
  readonly mergedPr?: {
    readonly prUrl: string;
    readonly headOid: string;
    readonly keys: ReadonlySet<string>;
  };
  readonly checkpointPaths?: readonly string[];
  readonly checkpointDiffUnreadable?: boolean;
  readonly intakeBodies?: ReadonlyMap<string, string>;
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
  readonly checkpointPathsByRef: Readonly<
    Record<string, { readonly paths: readonly string[]; readonly unreadable?: boolean }>
  >;
  readonly groupLedger?:
    | Readonly<Record<string, { readonly confirmedTitle?: string; readonly closeGroupId?: string }>>
    | undefined;
  readonly repoGroups: Readonly<Record<string, import("@anyprojects/contracts").RepoGroup>>;
  readonly repoGroupRepositories: Readonly<
    Record<string, import("@anyprojects/contracts").RepoGroupRepository>
  >;
  readonly repoGroupContextDocs: Readonly<
    Record<string, import("@anyprojects/contracts").RepoGroupContextDoc>
  >;
  readonly repoGroupContextEntries: Readonly<
    Record<string, import("@anyprojects/contracts").RepoGroupContextEntry>
  >;
  readonly groupDispatchReceipts: Readonly<
    Record<string, import("@anyprojects/contracts").RecordedGroupDispatch>
  >;
  readonly projectIntakeReceipts: Readonly<
    Record<string, import("@anyprojects/contracts").ProjectIntakeReceipt>
  >;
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
  readonly landedCheckpoints?: Readonly<Record<string, string>> | undefined;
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

/** 子コマンドの実行は呼び出し元が選んだ経路に委ねる。 */
export type Decide = (
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
) => DecisionResult;
