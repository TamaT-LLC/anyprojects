import type {
  ArenaGroup,
  CoordinatorInboxItem,
  CoordinatorViolation,
  Decision,
  EngineCircuitStatus,
  EngineId,
  ExecutionPlan,
  ExecutionPlanNode,
  FailoverSuggestion,
  InboxItemStatus,
  IntegrationTrain,
  MediaArtifact,
  PrivilegedCommandSummary,
  PullRequestInfo,
  RepositoryVerificationSpec,
  ReviewVerdict,
  RoutingOutcome,
  SubscriptionRecord,
  TaskItem,
  ThreadConflictInfo,
  VerificationRun,
  WorkspaceVerificationRun,
} from "./contracts.js";

/** 投影の組み立て中も MainDb の公開メソッドを経由して参照する。 */
export interface ProjectionQueries {
  readConflictsMap(projectId?: string): Record<string, ThreadConflictInfo[]>;
  readPullRequestsMap(projectId?: string): Record<string, PullRequestInfo[]>;
  listTasks(projectId?: string): TaskItem[];
  readViolationsMap(projectId?: string): Record<string, CoordinatorViolation[]>;
  listArenas(projectId?: string): ArenaGroup[];
  readEngineCircuits(): Partial<Record<EngineId, EngineCircuitStatus>>;
  listFailoverSuggestions(projectId?: string): FailoverSuggestion[];
  listRepositoryVerificationSpecs(projectId?: string): RepositoryVerificationSpec[];
  listVerificationRuns(projectId?: string): VerificationRun[];
  listReviewVerdicts(projectId?: string): ReviewVerdict[];
  listDecisions(filter?: { readonly projectId: string | null }): Decision[];
  listExecutionPlans(projectId?: string): ExecutionPlan[];
  listExecutionPlanNodes(planId?: string): ExecutionPlanNode[];
  listRoutingOutcomes(projectId?: string): RoutingOutcome[];
  listIntegrationTrains(projectId?: string): IntegrationTrain[];
  listWorkspaceVerificationRuns(projectId?: string): WorkspaceVerificationRun[];
  listActivePrivilegedCommands(): PrivilegedCommandSummary[];
  readSubscriptionsMap(projectId?: string): Record<string, SubscriptionRecord>;
  readLatestSeq(projectId?: string): number;
  countPendingInboxItems(threadId: string): number;
  listMediaArtifactsForSnapshot(projectId: string): MediaArtifact[];
  listInboxItems(threadId: string, status?: InboxItemStatus): CoordinatorInboxItem[];
}
