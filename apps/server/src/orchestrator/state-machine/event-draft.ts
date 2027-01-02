import type {
  ArenaGroup,
  BtwChipItem,
  CoordinatorInboxItem,
  CoordinatorViolation,
  Decision,
  Elicitation,
  EngineCircuitStatus,
  EngineId,
  ExecutionPlan,
  ExecutionPlanNode,
  FailoverSuggestion,
  IntegrationTrain,
  MediaArtifact,
  MessageItem,
  Permission,
  Project,
  ProjectRepository,
  PullRequestInfo,
  RepositoryVerificationSpec,
  ReviewVerdict,
  RoutingOutcome,
  SharedContextState,
  SubscriptionRecord,
  TaskItem,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ThreadWorktreeInfo,
  ToolCallItem,
  Turn,
  VerificationRun,
  WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { IndexDraft, stateIndexCache } from "./state-index.js";
import type {
  OrchestratorState,
  PendingFailoverHandover,
  SubscriptionDedupeState,
} from "./types.js";

/**
 * 1 バッチで共有する編集用の状態。各領域は最初の書き込み時だけ複製する。
 * イベント間で値が差し替わるため、投影時は常にこのオブジェクトから読み取る。
 */
export class EventDraft {
  changed = false;
  checkpointPathsByRef: OrchestratorState["checkpointPathsByRef"];
  repoGroups: OrchestratorState["repoGroups"];
  repoGroupRepositories: OrchestratorState["repoGroupRepositories"];
  repoGroupContextDocs: OrchestratorState["repoGroupContextDocs"];
  repoGroupContextEntries: OrchestratorState["repoGroupContextEntries"];
  groupLedger: OrchestratorState["groupLedger"];
  groupDispatchReceipts: OrchestratorState["groupDispatchReceipts"];
  projectIntakeReceipts: OrchestratorState["projectIntakeReceipts"];
  projects: OrchestratorState["projects"];
  private projectsCloned = false;
  repositories: OrchestratorState["repositories"];
  private repositoriesCloned = false;
  detachedRepositories: OrchestratorState["detachedRepositories"];
  private detachedRepositoriesCloned = false;
  threads: OrchestratorState["threads"];
  private threadsCloned = false;
  turns: OrchestratorState["turns"];
  private turnsCloned = false;
  messages: OrchestratorState["messages"];
  private messagesCloned = false;
  toolCalls: OrchestratorState["toolCalls"];
  private toolCallsCloned = false;
  privilegedCommands: OrchestratorState["privilegedCommands"];
  permissions: OrchestratorState["permissions"];
  private permissionsCloned = false;
  elicitations: OrchestratorState["elicitations"];
  private elicitationsCloned = false;
  worktrees: OrchestratorState["worktrees"];
  private worktreesCloned = false;
  conflicts: OrchestratorState["conflicts"];
  private conflictsCloned = false;
  prs: OrchestratorState["prs"];
  private prsCloned = false;
  nextOrdinalByThread: OrchestratorState["nextOrdinalByThread"];
  private nextOrdinalCloned = false;
  workRequests: OrchestratorState["workRequests"];
  promptIntakes: OrchestratorState["promptIntakes"];
  tasks: OrchestratorState["tasks"];
  private tasksCloned = false;
  sharedContextByProject: OrchestratorState["sharedContextByProject"];
  private sharedContextCloned = false;
  inboxItems: OrchestratorState["inboxItems"];
  private inboxItemsCloned = false;
  autonomousTurnsSinceUserByProject: OrchestratorState["autonomousTurnsSinceUserByProject"];
  private autonomousTurnsCloned = false;
  autonomousPausedByProject: OrchestratorState["autonomousPausedByProject"];
  private autonomousPausedCloned = false;
  spawnDedupKeys: OrchestratorState["spawnDedupKeys"];
  violations: OrchestratorState["violations"];
  private violationsCloned = false;
  btwChips: OrchestratorState["btwChips"];
  private btwChipsCloned = false;
  arenas: OrchestratorState["arenas"];
  private arenasCloned = false;
  engineCircuits: OrchestratorState["engineCircuits"];
  private engineCircuitsCloned = false;
  failoverSuggestions: OrchestratorState["failoverSuggestions"];
  private failoverSuggestionsCloned = false;
  pendingHandoverByThread: OrchestratorState["pendingHandoverByThread"];
  private pendingHandoverCloned = false;
  subscriptions: OrchestratorState["subscriptions"];
  private subscriptionsCloned = false;
  subscriptionDedupeKeys: OrchestratorState["subscriptionDedupeKeys"];
  private subscriptionDedupeKeysCloned = false;
  verificationSpecs: OrchestratorState["verificationSpecs"];
  private verificationSpecsCloned = false;
  verificationRuns: OrchestratorState["verificationRuns"];
  private verificationRunsCloned = false;
  reviewVerdicts: OrchestratorState["reviewVerdicts"];
  private reviewVerdictsCloned = false;
  decisions: OrchestratorState["decisions"];
  private decisionsCloned = false;
  executionPlans: OrchestratorState["executionPlans"];
  private executionPlansCloned = false;
  executionPlanNodes: OrchestratorState["executionPlanNodes"];
  private executionPlanNodesCloned = false;
  routingOutcomes: OrchestratorState["routingOutcomes"];
  private routingOutcomesCloned = false;
  landedCheckpoints: OrchestratorState["landedCheckpoints"];
  repoBaseShaByRepoId: OrchestratorState["repoBaseShaByRepoId"];
  private repoBaseShaByRepoIdCloned = false;
  integrationTrains: OrchestratorState["integrationTrains"];
  private integrationTrainsCloned = false;
  workspaceVerificationRuns: OrchestratorState["workspaceVerificationRuns"];
  private workspaceVerificationRunsCloned = false;
  mediaArtifacts: OrchestratorState["mediaArtifacts"];
  private mediaArtifactsCloned = false;
  readonly idx: IndexDraft | null;
  constructor(private readonly state: OrchestratorState) {
    this.projects = state.projects;
    this.checkpointPathsByRef = state.checkpointPathsByRef;
    this.repoGroups = state.repoGroups;
    this.repoGroupRepositories = state.repoGroupRepositories;
    this.repoGroupContextDocs = state.repoGroupContextDocs;
    this.repoGroupContextEntries = state.repoGroupContextEntries;
    this.groupLedger = state.groupLedger;
    this.groupDispatchReceipts = state.groupDispatchReceipts;
    this.projectIntakeReceipts = state.projectIntakeReceipts;
    this.repositories = state.repositories;
    this.detachedRepositories = state.detachedRepositories;
    this.threads = state.threads;
    this.turns = state.turns;
    this.messages = state.messages;
    this.toolCalls = state.toolCalls;
    this.privilegedCommands = state.privilegedCommands;
    this.permissions = state.permissions;
    this.elicitations = state.elicitations;
    this.worktrees = state.worktrees;
    this.conflicts = state.conflicts;
    this.prs = state.prs;
    this.nextOrdinalByThread = state.nextOrdinalByThread;
    this.workRequests = state.workRequests;
    this.promptIntakes = state.promptIntakes;
    this.tasks = state.tasks;
    this.sharedContextByProject = state.sharedContextByProject;
    this.inboxItems = state.inboxItems;
    this.autonomousTurnsSinceUserByProject = state.autonomousTurnsSinceUserByProject;
    this.autonomousPausedByProject = state.autonomousPausedByProject;
    this.spawnDedupKeys = state.spawnDedupKeys;
    this.violations = state.violations;
    this.btwChips = state.btwChips;
    this.arenas = state.arenas;
    this.engineCircuits = state.engineCircuits;
    this.failoverSuggestions = state.failoverSuggestions;
    this.pendingHandoverByThread = state.pendingHandoverByThread;
    this.subscriptions = state.subscriptions;
    this.subscriptionDedupeKeys = state.subscriptionDedupeKeys;
    this.verificationSpecs = state.verificationSpecs;
    this.verificationRuns = state.verificationRuns;
    this.reviewVerdicts = state.reviewVerdicts;
    this.decisions = state.decisions;
    this.executionPlans = state.executionPlans;
    this.executionPlanNodes = state.executionPlanNodes;
    this.routingOutcomes = state.routingOutcomes;
    this.landedCheckpoints = state.landedCheckpoints;
    this.repoBaseShaByRepoId = state.repoBaseShaByRepoId;
    this.integrationTrains = state.integrationTrains;
    this.workspaceVerificationRuns = state.workspaceVerificationRuns;
    this.mediaArtifacts = state.mediaArtifacts;
    const prevIndex = stateIndexCache.get(state);
    this.idx = prevIndex ? new IndexDraft(prevIndex) : null;
  }

  mutProjects(): Record<string, Project> {
    if (!this.projectsCloned) {
      this.projects = { ...this.projects };
      this.projectsCloned = true;
      this.changed = true;
    }
    return this.projects as Record<string, Project>;
  }

  mutRepositories(): Record<string, ProjectRepository> {
    if (!this.repositoriesCloned) {
      this.repositories = { ...this.repositories };
      this.repositoriesCloned = true;
      this.changed = true;
    }
    return this.repositories as Record<string, ProjectRepository>;
  }

  mutDetachedRepositories(): Record<string, ProjectRepository> {
    if (!this.detachedRepositoriesCloned) {
      this.detachedRepositories = { ...this.detachedRepositories };
      this.detachedRepositoriesCloned = true;
      this.changed = true;
    }
    return this.detachedRepositories as Record<string, ProjectRepository>;
  }

  mutThreads(): Record<string, Thread> {
    if (!this.threadsCloned) {
      this.threads = { ...this.threads };
      this.threadsCloned = true;
      this.changed = true;
    }
    return this.threads as Record<string, Thread>;
  }

  mutTurns(): Record<string, Turn> {
    if (!this.turnsCloned) {
      this.turns = { ...this.turns };
      this.turnsCloned = true;
      this.changed = true;
    }
    return this.turns as Record<string, Turn>;
  }

  mutMessages(): Record<string, MessageItem> {
    if (!this.messagesCloned) {
      this.messages = { ...this.messages };
      this.messagesCloned = true;
      this.changed = true;
    }
    return this.messages as Record<string, MessageItem>;
  }

  mutToolCalls(): Record<string, ToolCallItem> {
    if (!this.toolCallsCloned) {
      this.toolCalls = { ...this.toolCalls };
      this.toolCallsCloned = true;
      this.changed = true;
    }
    return this.toolCalls as Record<string, ToolCallItem>;
  }

  mutPermissions(): Record<string, Permission> {
    if (!this.permissionsCloned) {
      this.permissions = { ...this.permissions };
      this.permissionsCloned = true;
      this.changed = true;
    }
    return this.permissions as Record<string, Permission>;
  }

  mutElicitations(): Record<string, Elicitation> {
    if (!this.elicitationsCloned) {
      this.elicitations = { ...this.elicitations };
      this.elicitationsCloned = true;
      this.changed = true;
    }
    return this.elicitations as Record<string, Elicitation>;
  }

  mutWorktrees(): Record<string, ThreadWorktreeInfo> {
    if (!this.worktreesCloned) {
      this.worktrees = { ...this.worktrees };
      this.worktreesCloned = true;
      this.changed = true;
    }
    return this.worktrees as Record<string, ThreadWorktreeInfo>;
  }

  mutConflicts(): Record<string, readonly ThreadConflictInfo[]> {
    if (!this.conflictsCloned) {
      this.conflicts = { ...this.conflicts };
      this.conflictsCloned = true;
      this.changed = true;
    }
    return this.conflicts as Record<string, readonly ThreadConflictInfo[]>;
  }

  mutPrs(): Record<string, readonly PullRequestInfo[]> {
    if (!this.prsCloned) {
      this.prs = { ...this.prs };
      this.prsCloned = true;
      this.changed = true;
    }
    return this.prs as Record<string, readonly PullRequestInfo[]>;
  }

  mutNextOrdinal(): Record<string, number> {
    if (!this.nextOrdinalCloned) {
      this.nextOrdinalByThread = { ...this.nextOrdinalByThread };
      this.nextOrdinalCloned = true;
      this.changed = true;
    }
    return this.nextOrdinalByThread as Record<string, number>;
  }

  mutTasks(): Record<string, TaskItem> {
    if (!this.tasksCloned) {
      this.tasks = { ...this.tasks };
      this.tasksCloned = true;
      this.changed = true;
    }
    return this.tasks as Record<string, TaskItem>;
  }

  mutSharedContext(): Record<string, SharedContextState> {
    if (!this.sharedContextCloned) {
      this.sharedContextByProject = { ...this.sharedContextByProject };
      this.sharedContextCloned = true;
      this.changed = true;
    }
    return this.sharedContextByProject as Record<string, SharedContextState>;
  }

  mutInboxItems(): Record<string, CoordinatorInboxItem> {
    if (!this.inboxItemsCloned) {
      this.inboxItems = { ...this.inboxItems };
      this.inboxItemsCloned = true;
      this.changed = true;
    }
    return this.inboxItems as Record<string, CoordinatorInboxItem>;
  }

  mutAutonomousTurns(): Record<string, number> {
    if (!this.autonomousTurnsCloned) {
      this.autonomousTurnsSinceUserByProject = { ...this.autonomousTurnsSinceUserByProject };
      this.autonomousTurnsCloned = true;
      this.changed = true;
    }
    return this.autonomousTurnsSinceUserByProject as Record<string, number>;
  }

  mutAutonomousPaused(): Record<string, boolean> {
    if (!this.autonomousPausedCloned) {
      this.autonomousPausedByProject = { ...this.autonomousPausedByProject };
      this.autonomousPausedCloned = true;
      this.changed = true;
    }
    return this.autonomousPausedByProject as Record<string, boolean>;
  }

  mutViolations(): Record<string, readonly CoordinatorViolation[]> {
    if (!this.violationsCloned) {
      this.violations = { ...this.violations };
      this.violationsCloned = true;
      this.changed = true;
    }
    return this.violations as Record<string, readonly CoordinatorViolation[]>;
  }

  mutBtwChips(): Record<string, BtwChipItem> {
    if (!this.btwChipsCloned) {
      this.btwChips = { ...this.btwChips };
      this.btwChipsCloned = true;
      this.changed = true;
    }
    return this.btwChips as Record<string, BtwChipItem>;
  }

  mutArenas(): Record<string, ArenaGroup> {
    if (!this.arenasCloned) {
      this.arenas = { ...this.arenas };
      this.arenasCloned = true;
      this.changed = true;
    }
    return this.arenas as Record<string, ArenaGroup>;
  }

  mutEngineCircuits(): Partial<Record<EngineId, EngineCircuitStatus>> {
    if (!this.engineCircuitsCloned) {
      this.engineCircuits = { ...this.engineCircuits };
      this.engineCircuitsCloned = true;
      this.changed = true;
    }
    return this.engineCircuits as Partial<Record<EngineId, EngineCircuitStatus>>;
  }

  mutFailoverSuggestions(): Record<string, FailoverSuggestion> {
    if (!this.failoverSuggestionsCloned) {
      this.failoverSuggestions = { ...this.failoverSuggestions };
      this.failoverSuggestionsCloned = true;
      this.changed = true;
    }
    return this.failoverSuggestions as Record<string, FailoverSuggestion>;
  }

  mutPendingHandover(): Record<string, PendingFailoverHandover> {
    if (!this.pendingHandoverCloned) {
      this.pendingHandoverByThread = { ...this.pendingHandoverByThread };
      this.pendingHandoverCloned = true;
      this.changed = true;
    }
    return this.pendingHandoverByThread as Record<string, PendingFailoverHandover>;
  }

  mutSubscriptions(): Record<string, SubscriptionRecord> {
    if (!this.subscriptionsCloned) {
      this.subscriptions = { ...this.subscriptions };
      this.subscriptionsCloned = true;
      this.changed = true;
    }
    return this.subscriptions as Record<string, SubscriptionRecord>;
  }

  mutSubscriptionDedupeKeys(): Record<string, SubscriptionDedupeState> {
    if (!this.subscriptionDedupeKeysCloned) {
      this.subscriptionDedupeKeys = { ...this.subscriptionDedupeKeys };
      this.subscriptionDedupeKeysCloned = true;
      this.changed = true;
    }
    return this.subscriptionDedupeKeys as Record<string, SubscriptionDedupeState>;
  }

  mutVerificationSpecs(): Record<string, RepositoryVerificationSpec> {
    if (!this.verificationSpecsCloned) {
      this.verificationSpecs = { ...this.verificationSpecs };
      this.verificationSpecsCloned = true;
      this.changed = true;
    }
    return this.verificationSpecs as Record<string, RepositoryVerificationSpec>;
  }

  mutVerificationRuns(): Record<string, VerificationRun> {
    if (!this.verificationRunsCloned) {
      this.verificationRuns = { ...this.verificationRuns };
      this.verificationRunsCloned = true;
      this.changed = true;
    }
    return this.verificationRuns as Record<string, VerificationRun>;
  }

  mutReviewVerdicts(): Record<string, ReviewVerdict> {
    if (!this.reviewVerdictsCloned) {
      this.reviewVerdicts = { ...this.reviewVerdicts };
      this.reviewVerdictsCloned = true;
      this.changed = true;
    }
    return this.reviewVerdicts as Record<string, ReviewVerdict>;
  }

  mutDecisions(): Record<string, Decision> {
    if (!this.decisionsCloned) {
      this.decisions = { ...this.decisions };
      this.decisionsCloned = true;
      this.changed = true;
    }
    return this.decisions as Record<string, Decision>;
  }

  mutExecutionPlans(): Record<string, ExecutionPlan> {
    if (!this.executionPlansCloned) {
      this.executionPlans = { ...this.executionPlans };
      this.executionPlansCloned = true;
      this.changed = true;
    }
    return this.executionPlans as Record<string, ExecutionPlan>;
  }

  mutExecutionPlanNodes(): Record<string, readonly ExecutionPlanNode[]> {
    if (!this.executionPlanNodesCloned) {
      this.executionPlanNodes = { ...this.executionPlanNodes };
      this.executionPlanNodesCloned = true;
      this.changed = true;
    }
    return this.executionPlanNodes as Record<string, readonly ExecutionPlanNode[]>;
  }

  mutRoutingOutcomes(): Record<string, RoutingOutcome> {
    if (!this.routingOutcomesCloned) {
      this.routingOutcomes = { ...this.routingOutcomes };
      this.routingOutcomesCloned = true;
      this.changed = true;
    }
    return this.routingOutcomes as Record<string, RoutingOutcome>;
  }

  mutRepoBaseShaByRepoId(): Record<string, string> {
    if (!this.repoBaseShaByRepoIdCloned) {
      this.repoBaseShaByRepoId = { ...this.repoBaseShaByRepoId };
      this.repoBaseShaByRepoIdCloned = true;
      this.changed = true;
    }
    return this.repoBaseShaByRepoId as Record<string, string>;
  }

  mutIntegrationTrains(): Record<string, IntegrationTrain> {
    if (!this.integrationTrainsCloned) {
      this.integrationTrains = { ...this.integrationTrains };
      this.integrationTrainsCloned = true;
      this.changed = true;
    }
    return this.integrationTrains as Record<string, IntegrationTrain>;
  }

  mutWorkspaceVerificationRuns(): Record<string, WorkspaceVerificationRun> {
    if (!this.workspaceVerificationRunsCloned) {
      this.workspaceVerificationRuns = { ...this.workspaceVerificationRuns };
      this.workspaceVerificationRunsCloned = true;
      this.changed = true;
    }
    return this.workspaceVerificationRuns as Record<string, WorkspaceVerificationRun>;
  }

  mutMediaArtifacts(): Record<string, MediaArtifact> {
    if (!this.mediaArtifactsCloned) {
      this.mediaArtifacts = { ...this.mediaArtifacts };
      this.mediaArtifactsCloned = true;
      this.changed = true;
    }
    return this.mediaArtifacts as Record<string, MediaArtifact>;
  }

  syncBtwStatus(threadId: string, status: ThreadStatus): void {
    if (this.idx) {
      const chipIds = this.idx.getBtwChipsForWorker(threadId);
      if (!chipIds || chipIds.size === 0) {
        return;
      }
      for (const chipId of chipIds) {
        const chip = this.btwChips[chipId];
        if (chip && chip.status !== status) {
          this.mutBtwChips()[chipId] = { ...chip, status };
        }
      }
      return;
    }
    for (const chipId in this.btwChips) {
      const chip = this.btwChips[chipId];
      if (chip && chip.workerThreadId === threadId && chip.status !== status) {
        this.mutBtwChips()[chipId] = { ...chip, status };
      }
    }
  }

  updateWorkerRunningIndex(
    thread: Thread,
    prevStatus: ThreadStatus,
    nextStatus: ThreadStatus,
  ): void {
    if (!this.idx || thread.role !== "worker" || prevStatus === nextStatus) {
      return;
    }
    if (prevStatus === "running") {
      this.idx.runningStatusWorkersByProject.delete(thread.projectId, thread.id);
    } else if (nextStatus === "running") {
      this.idx.runningStatusWorkersByProject.add(thread.projectId, thread.id);
    }
  }

  findCurrentPrimaryRepoId(projectId: string): string | null {
    if (this.idx) {
      return this.idx.getPrimaryRepoId(projectId) ?? null;
    }
    for (const repoId in this.repositories) {
      const repo = this.repositories[repoId];
      if (repo && repo.projectId === projectId && repo.isPrimary) {
        return repo.id;
      }
    }
    return null;
  }

  /**
   * Canonical primary coordinator selection rule shared between incremental updates and
   * full `buildStateIndex`: the first thread in `threads` enumeration order with
   * `projectId` and `role === "coordinator"`. Fast O(1) when 0 or 1 coordinator exists.
   */
  syncPrimaryCoordinator(projectId: string): void {
    if (!this.idx) {
      return;
    }
    const coordIds = this.idx.getCoordinatorIdsForProject(projectId);
    if (!coordIds || coordIds.size === 0) {
      this.idx.setCoordinator(projectId, null);
      return;
    }
    if (coordIds.size === 1) {
      for (const id of coordIds) {
        this.idx.setCoordinator(projectId, id);
        return;
      }
    }
    for (const tid in this.threads) {
      if (coordIds.has(tid)) {
        const t = this.threads[tid];
        if (t && t.projectId === projectId && t.role === "coordinator") {
          this.idx.setCoordinator(projectId, tid);
          return;
        }
      }
    }
    this.idx.setCoordinator(projectId, null);
  }

  removeThreadFromRoleIndexes(t: Thread): void {
    if (!this.idx) {
      return;
    }
    if (t.role === "worker" && t.status === "running") {
      this.idx.runningStatusWorkersByProject.delete(t.projectId, t.id);
    } else if (t.role === "coordinator") {
      this.idx.coordinatorThreadIdsByProject.delete(t.projectId, t.id);
    }
    if (t.routing?.slot === "review" && t.routing.reviewOfThreadId) {
      this.idx.reviewThreadsByTarget.delete(t.routing.reviewOfThreadId, t.id);
    }
  }

  addThreadToRoleIndexes(t: Thread): void {
    if (!this.idx) {
      return;
    }
    if (t.role === "worker" && t.status === "running") {
      this.idx.runningStatusWorkersByProject.add(t.projectId, t.id);
    } else if (t.role === "coordinator") {
      this.idx.coordinatorThreadIdsByProject.add(t.projectId, t.id);
    }
    if (t.routing?.slot === "review" && t.routing.reviewOfThreadId) {
      this.idx.reviewThreadsByTarget.add(t.routing.reviewOfThreadId, t.id);
    }
  }

  pruneHistoryForThread(threadId: string): void {
    for (const msgId in this.messages) {
      const msg = this.messages[msgId];
      if (msg && msg.threadId === threadId && msg.status !== "streaming") {
        delete this.mutMessages()[msgId];
      }
    }
    for (const tcId in this.toolCalls) {
      const tc = this.toolCalls[tcId];
      if (tc && tc.threadId === threadId && tc.status !== "running") {
        delete this.mutToolCalls()[tcId];
      }
    }
  }

  pruneHistoryForProject(projectId: string): void {
    let projectThreadIds: ReadonlySet<string> | undefined =
      this.idx?.getThreadIdsForProject(projectId);
    if (!projectThreadIds) {
      const collected = new Set<string>();
      for (const tid in this.threads) {
        if (this.threads[tid]?.projectId === projectId) {
          collected.add(tid);
        }
      }
      projectThreadIds = collected;
    }
    if (projectThreadIds.size === 0) {
      return;
    }
    for (const msgId in this.messages) {
      const msg = this.messages[msgId];
      if (msg && projectThreadIds.has(msg.threadId) && msg.status !== "streaming") {
        delete this.mutMessages()[msgId];
      }
    }
    for (const tcId in this.toolCalls) {
      const tc = this.toolCalls[tcId];
      if (tc && projectThreadIds.has(tc.threadId) && tc.status !== "running") {
        delete this.mutToolCalls()[tcId];
      }
    }
  }
  finish(): OrchestratorState {
    if (!this.changed) {
      return this.state;
    }

    const nextState: OrchestratorState = {
      projects: this.projects,
      checkpointPathsByRef: this.checkpointPathsByRef,
      repoGroups: this.repoGroups,
      repoGroupRepositories: this.repoGroupRepositories,
      repoGroupContextDocs: this.repoGroupContextDocs,
      repoGroupContextEntries: this.repoGroupContextEntries,
      groupLedger: this.groupLedger,
      groupDispatchReceipts: this.groupDispatchReceipts,
      projectIntakeReceipts: this.projectIntakeReceipts,
      repositories: this.repositories,
      detachedRepositories: this.detachedRepositories,
      threads: this.threads,
      turns: this.turns,
      messages: this.messages,
      toolCalls: this.toolCalls,
      privilegedCommands: this.privilegedCommands,
      permissions: this.permissions,
      elicitations: this.elicitations,
      worktrees: this.worktrees,
      conflicts: this.conflicts,
      prs: this.prs,
      nextOrdinalByThread: this.nextOrdinalByThread,
      tasks: this.tasks,
      workRequests: this.workRequests,
      promptIntakes: this.promptIntakes,
      sharedContextByProject: this.sharedContextByProject,
      inboxItems: this.inboxItems,
      autonomousTurnsSinceUserByProject: this.autonomousTurnsSinceUserByProject,
      autonomousPausedByProject: this.autonomousPausedByProject,
      spawnDedupKeys: this.spawnDedupKeys,
      violations: this.violations,
      btwChips: this.btwChips,
      arenas: this.arenas,
      engineCircuits: this.engineCircuits,
      failoverSuggestions: this.failoverSuggestions,
      pendingHandoverByThread: this.pendingHandoverByThread,
      subscriptions: this.subscriptions,
      subscriptionDedupeKeys: this.subscriptionDedupeKeys,
      verificationSpecs: this.verificationSpecs,
      verificationRuns: this.verificationRuns,
      reviewVerdicts: this.reviewVerdicts,
      decisions: this.decisions,
      executionPlans: this.executionPlans,
      executionPlanNodes: this.executionPlanNodes,
      routingOutcomes: this.routingOutcomes,
      ...(this.landedCheckpoints ? { landedCheckpoints: this.landedCheckpoints } : {}),
      repoBaseShaByRepoId: this.repoBaseShaByRepoId,
      integrationTrains: this.integrationTrains,
      workspaceVerificationRuns: this.workspaceVerificationRuns,
      mediaArtifacts: this.mediaArtifacts,
    };

    if (this.idx) {
      stateIndexCache.set(nextState, this.idx.finish());
    }

    return nextState;
  }
}
