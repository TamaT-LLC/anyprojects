import {
  type ArenaGroup,
  CHAT_SCOPE,
  type ClientCommandType,
  type CompanionTransportStatus,
  type CoordinatorViolation,
  canDaemonAcceptNewTurns,
  type DaemonStatusSnapshot,
  type Decision,
  type Elicitation,
  type EngineCircuitStatus,
  type EngineId,
  type EngineUsageSnapshot,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type FailoverSuggestion,
  type GroupProjection,
  type HtmlArtifactSummary,
  type IntegrationTrain,
  type IssuedDeviceToken,
  inferModelFamily,
  isCommandAllowedForAuthContext,
  isTrashExpired,
  type LibraryItem,
  LOCAL_AUTH_CONTEXT,
  type MediaArtifact,
  type MediaDeliveryMode,
  type MessageItem,
  type MobilePairingTicketQrPayload,
  type PairedDeviceRecord,
  type Permission,
  type PrivilegedCommandSummary,
  type Project,
  type ProjectIntakeCard,
  type ProjectionOp,
  type ProjectRepository,
  type ProjectThreadSummary,
  type PullRequestInfo,
  pendingInteractiveSurfaces,
  projectContextCuration,
  type RedGreenProof,
  type RemoteAuthContext,
  type RepoGroupRepository,
  type RepositoryVerificationSpec,
  type ReviewGuideResult,
  type ReviewVerdict,
  type SafeModeState,
  type ServerFrame,
  type SharedContextDoc,
  type SharedContextDocName,
  type SharedContextEntry,
  type SharedContextProposal,
  type SharedContextState,
  type SpaceArenaSummary,
  type SpaceFolderLockEntry,
  type SpaceRepositorySummary,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type SystemEvent,
  sanitizeDaemonStatus,
  type TailscaleStatus,
  type TaskItem,
  type Thread,
  type ThreadConflictInfo,
  type ThreadDiffPayload,
  type ThreadDiffScope,
  type ThreadTimelinePagination,
  type ThreadWorktreeInfo,
  type TimelineItem,
  TRASH_RETENTION_MS,
  type Turn,
  type VerificationRun,
  type WorkRequestView,
  type WorkspaceProjectionSnapshot,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { batch, createSignal } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { t as tr } from "./i18n/index.js";
import { isMobileShell } from "./mobile-bridge.js";
import { closeExplanation } from "./work-requests.js";

// 確認時刻は応答に含まれないため、受領から最大 60 秒だけ current を維持する。
export function createReviewGuideResult() {
  const [result, setResult] = createSignal<ReviewGuideResult>();
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  function invalidate() {
    globalThis.clearTimeout(timer);
    timer = undefined;
    setResult((last) => (last?.freshness === "current" ? { ...last, freshness: "unknown" } : last));
  }

  function receive(reply: ReviewGuideResult) {
    globalThis.clearTimeout(timer);
    timer = reply.freshness === "current" ? globalThis.setTimeout(invalidate, 60_000) : undefined;
    setResult(reply);
  }

  return { result, receive, invalidate };
}

export type StreamApplyResult =
  | { readonly action: "noop" }
  | { readonly action: "append"; readonly suffix: string }
  | { readonly action: "resubscribe" };

export type OnStreamResult =
  | StreamApplyResult
  | { readonly action: "buffered"; readonly suffix: string };

export type OnDeltaResult =
  | { readonly action: "applied"; readonly seq: number }
  | { readonly action: "duplicate" }
  | { readonly action: "gap_resubscribe" };

export interface PendingCommandEntry {
  readonly commandId: string;
  readonly type: string;
  readonly projectId?: string;
  readonly threadId?: string;
  readonly userMessageId?: string;
  /** Latest confirmed user message ID in `threadId` immediately prior to sending this prompt (`null` if none existed). */
  readonly anchorUserMessageId?: string | null;
}

// 切断時に必ず解放するため、ここに残るチャット操作は現在の接続で送信したもの。
export function isPendingChatCommand(entry: PendingCommandEntry): boolean {
  return (
    entry.type === "GroupCommand" ||
    entry.type === "StartChat" ||
    entry.type === "MoveChat" ||
    entry.type === "HandoffChatToCoordinator" ||
    entry.type === "ManageLibraryItem" ||
    entry.type === "TrashPastArenas" ||
    entry.type === "TrashArchivedWorkers"
  );
}

export function formatCommandFailureMessage(error: {
  readonly closeBlockers?: readonly string[];
  readonly code: string;
  readonly message: string;
}): string {
  if (
    error.code === "UNSUPPORTED_COMMAND" ||
    (error.code === "COMMAND_FAILED" &&
      error.message.includes("Cannot read properties of undefined (reading 'type')"))
  ) {
    return tr(
      "The background daemon is running an older build. Click Apply & Restart (or restart the daemon from the menu bar) and try again.",
    );
  }
  return error.closeBlockers?.length ? closeExplanation(error.closeBlockers) : error.message;
}

export interface CommandErrorNotice {
  readonly commandId: string;
  readonly code: string;
  readonly message: string;
  readonly timestamp: number;
}

export interface MutableSharedContextState extends SharedContextState {
  lastRewriteVersion?: number;
  docs: Partial<Record<SharedContextDocName, SharedContextDoc>>;
  entries: SharedContextEntry[];
  proposals: SharedContextProposal[];
  overallVersion: number;
}

export interface WorkspaceStoreState {
  epoch: string | null;
  seq: number;
  projectId: string;
  loadedProjectId: string | null;
  localProjectsPath: string | null;
  localChatsPath: string | null;
  projects: Record<string, Project>;
  repoGroups: NonNullable<GroupProjection["repoGroups"]>;
  repoGroupRepositories: Record<string, RepoGroupRepository>;
  projectIntakes: Record<string, ProjectIntakeCard>;
  groupClosedCounts: Record<string, number>;
  repositories: Record<string, ProjectRepository>;
  threads: Record<string, Thread>;
  spaceRepositorySummaries: SpaceRepositorySummary[];
  spaceArenaSummaries: SpaceArenaSummary[];
  spaceFolderLocksEpoch: string | null;
  spaceFolderLocksRevision: number;
  spaceFolderLocksByRepoId: Record<string, SpaceFolderLockEntry>;
  threadSummaries: Record<string, ProjectThreadSummary>;
  libraryItems: LibraryItem[];
  turns: Record<string, Turn>;
  latestTurnIdByThread: Record<string, string>;
  privilegedCommands: Record<string, PrivilegedCommandSummary>;
  privilegedCommandsSupported: boolean;
  permissions: Record<string, Permission>;
  elicitations: Record<string, Elicitation>;
  timeline: Record<string, string[]>;
  items: Record<string, TimelineItem>;
  timelinePagination: Record<string, ThreadTimelinePagination>;
  loadingTimelinePage: Record<string, boolean>;
  timelinePageError: Record<string, string | null>;
  omittedHistoryThreads: Record<string, boolean>;
  loadingThreadHistory: Record<string, boolean>;
  staleBodyMessagesByThread: Record<string, string[]>;
  /** 完了時の長さと本文が一致せず、全文の再取得を待つメッセージ。値は確定した長さ。 */
  incompleteBodyLengths: Record<string, number>;
  worktrees: Record<string, ThreadWorktreeInfo>;
  conflicts: Record<string, ThreadConflictInfo[]>;
  prs: Record<string, PullRequestInfo[]>;
  diffs: Record<string, ThreadDiffPayload>;
  scopedDiff: ThreadDiffPayload | null;
  /** null は待機中。要求中は error が null、失敗時はエラー文を保持する。 */
  scopedDiffStatus: { threadId: string; scope: ThreadDiffScope; error: string | null } | null;
  diffLoading: Record<string, boolean>;
  diffError: Record<string, string | null>;
  diffReceivedCount: Record<string, number>;
  tasks: Record<string, TaskItem>;
  sharedContext: MutableSharedContextState;
  inboxPendingCount: number;
  inboxPendingByThread: Record<string, number>;
  autonomousPaused: boolean;
  autonomousTurnsSinceUser: number;
  autonomousPauseReason: string | null;
  coordinatorViolations: CoordinatorViolation[];
  arenas: Record<string, ArenaGroup>;
  engineCircuits: Partial<Record<EngineId, EngineCircuitStatus>>;
  engineUsage: EngineUsageSnapshot | null;
  failoverSuggestions: Record<string, FailoverSuggestion>;
  safeMode: SafeModeState;
  selectedThreadId: string | null;
  composingChat: boolean;
  selectedArenaId: string | null;
  pendingCommands: Record<string, PendingCommandEntry>;
  lastError: CommandErrorNotice | null;
  workRequests: Record<string, WorkRequestView>;
  /** Phase 5: subscriptions of the loaded project keyed by id. */
  subscriptions: Record<string, SubscriptionRecord>;
  /** Phase 5 (daemon-wide): paired remote devices keyed by id (never includes raw tokens). */
  pairedDevices: Record<string, PairedDeviceRecord>;
  /** Phase 7: repository verification specs keyed by `repoId`. */
  verificationSpecs: Record<string, RepositoryVerificationSpec>;
  /** Phase 7: verification runs keyed by `run.id`. */
  verificationRuns: Record<string, VerificationRun>;
  /** Phase 7: structured review verdicts keyed by `verdict.id`. */
  reviewVerdicts: Record<string, ReviewVerdict>;
  /** Phase 7 / 7.5: unified human decisions keyed by `decision.id`. */
  decisions: Record<string, Decision>;
  /** Phase 7.5: static execution plans keyed by `plan.id`. */
  executionPlans: Record<string, ExecutionPlan>;
  /** Phase 7.5: execution plan nodes grouped by `planId`. */
  executionPlanNodes: Record<string, ExecutionPlanNode[]>;
  /** Phase 8: ephemeral integration trains keyed by `train.id`. */
  integrationTrains: Record<string, IntegrationTrain>;
  /** Phase 8: Non-Git workspace verification runs keyed by `run.id`. */
  workspaceVerificationRuns: Record<string, WorkspaceVerificationRun>;
  /** Phase 8: Live SHA-256 workspace manifests keyed by Non-Git thread ID. */
  liveManifestSha256ByThread: Record<string, string>;
  /** Phase 9: Media artifacts keyed by `artifact.id`. */
  mediaArtifacts: Record<string, MediaArtifact>;
  /** Phase 9: Server-determined media delivery mode for this connection. */
  mediaDeliveryMode: MediaDeliveryMode;
  tailscaleStatus: TailscaleStatus | null;
  companionStatus: CompanionTransportStatus | null;
  mcpReadiness: Record<string, import("@anyprojects/contracts").McpReadiness | undefined>;
  daemonStatus: DaemonStatusSnapshot | null;
  /** How THIS connection is authenticated (omitted in snapshot = local). */
  authContext: RemoteAuthContext;
  /**
   * One-time raw device token returned to the issuing local client. Transient in-memory UI
   * state only: never persisted, cleared by `dismissIssuedToken()`.
   */
  issuedDeviceToken: IssuedDeviceToken | null;
  /**
   * One-time mobile pairing QR ticket returned to the issuing local client.
   * Transient in-memory UI state only: auto-cleared on `DeviceTokenIssued` or `dismissPairingTicket()`.
   */
  issuedPairingTicket: MobilePairingTicketQrPayload | null;
}

export interface WorkspaceStoreCallbacks {
  readonly resubscribe: () => void;
  readonly requestBody: (mid: string) => void;
  readonly onCommandSettled?: (commandId: string, ok: boolean) => void;
}

export interface WorkspaceStoreEnv {
  readonly isForeground?: () => boolean;
  readonly isDocumentHidden?: () => boolean;
  readonly scheduleAnimationFrame?: (cb: () => void) => number;
  readonly cancelAnimationFrame?: (id: number) => void;
  readonly now?: () => number;
}

export interface OptimisticUserMessageInput {
  readonly attachments?: readonly import("@anyprojects/contracts").PromptAttachment[];
  readonly commandId: string;
  readonly projectId?: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly text: string;
}

/**
 * Idempotent UTF-16 offset stream merger (Invariant I4/I5).
 * Prevents duplicate rendering or flicker when frames overlap or arrive after completion.
 */
export function computeStreamAppend(
  current: MessageItem | undefined,
  off: number,
  chunkText: string,
): StreamApplyResult {
  if (current?.status !== "streaming") {
    return { action: "noop" };
  }
  const have = current.text.length;
  if (off > have) {
    return { action: "resubscribe" };
  }
  const suffix = chunkText.slice(have - off);
  if (suffix.length === 0) {
    return { action: "noop" };
  }
  return { action: "append", suffix };
}

function cloneRecordValues<T extends object>(
  record: Readonly<Record<string, T>>,
): Record<string, T> {
  const out: Record<string, T> = {};
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i] as string;
    const v = record[k];
    if (v !== undefined) {
      out[k] = { ...v };
    }
  }
  return out;
}

function cloneConflictList(conflicts: readonly ThreadConflictInfo[]): ThreadConflictInfo[] {
  return conflicts.map((entry) => ({
    ...entry,
    conflictingFiles: [...entry.conflictingFiles],
  }));
}

function cloneConflictsRecord(
  record: Readonly<Record<string, readonly ThreadConflictInfo[]>> | undefined,
): Record<string, ThreadConflictInfo[]> {
  const out: Record<string, ThreadConflictInfo[]> = {};
  if (!record) {
    return out;
  }
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i] as string;
    const v = record[k];
    if (v !== undefined) {
      out[k] = cloneConflictList(v);
    }
  }
  return out;
}

function clonePrsRecord(
  record: Readonly<Record<string, readonly PullRequestInfo[]>> | undefined,
): Record<string, PullRequestInfo[]> {
  const out: Record<string, PullRequestInfo[]> = {};
  if (!record) {
    return out;
  }
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i] as string;
    const v = record[k];
    if (v !== undefined) {
      out[k] = v.map((pr) => ({ ...pr }));
    }
  }
  return out;
}

function cloneThread(v: Thread): Thread {
  return {
    ...v,
    ...(v.usedFamilies !== undefined ? { usedFamilies: [...v.usedFamilies] } : {}),
    conflictThreadIds: [...v.conflictThreadIds],
    ...(v.conflictDetails !== undefined
      ? { conflictDetails: cloneConflictList(v.conflictDetails) }
      : {}),
  };
}

function cloneThreads(record: Readonly<Record<string, Thread>>): Record<string, Thread> {
  const out: Record<string, Thread> = {};
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i] as string;
    const v = record[k];
    if (v !== undefined) {
      out[k] = cloneThread(v);
    }
  }
  return out;
}

function cloneTimeline(
  record: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i] as string;
    const v = record[k];
    if (v !== undefined) {
      out[k] = [...v];
    }
  }
  return out;
}

function cloneDiffPayload(diff: ThreadDiffPayload): ThreadDiffPayload {
  return {
    ...diff,
    files: diff.files.map((file) => ({ ...file })),
  };
}

function createEmptySharedContext(): MutableSharedContextState {
  return {
    docs: {},
    entries: [],
    proposals: [],
    overallVersion: 0,
  };
}

function cloneSharedContextDoc(doc: SharedContextDoc): SharedContextDoc {
  return {
    ...doc,
    sections: doc.sections.map((section) => ({ ...section })),
  };
}

function cloneSharedContextState(ctx: SharedContextState | undefined): MutableSharedContextState {
  if (!ctx) {
    return createEmptySharedContext();
  }
  const docs: Partial<Record<SharedContextDocName, SharedContextDoc>> = {};
  for (const [key, doc] of Object.entries(ctx.docs)) {
    if (doc) {
      docs[key as SharedContextDocName] = cloneSharedContextDoc(doc);
    }
  }
  return {
    docs,
    lastRewriteVersion: ctx.lastRewriteVersion ?? 0,
    curationProposals: ctx.curationProposals ?? [],
    latestAppliedCuration: ctx.latestAppliedCuration ?? null,
    entries: ctx.entries.map((entry) => ({ ...entry })),
    proposals: ctx.proposals.map((proposal) => ({ ...proposal })),
    overallVersion: ctx.overallVersion,
  };
}

function cloneCoordinatorViolation(violation: CoordinatorViolation): CoordinatorViolation {
  return {
    ...violation,
    ...(violation.revertedFiles !== undefined
      ? { revertedFiles: [...violation.revertedFiles] }
      : {}),
  };
}

function cloneArenaGroup(arena: ArenaGroup): ArenaGroup {
  return {
    ...arena,
    engines: [...arena.engines],
    workerThreadIds: [...arena.workerThreadIds],
  };
}

function cloneArenasRecord(
  record: Readonly<Record<string, ArenaGroup>> | undefined,
): Record<string, ArenaGroup> {
  const out: Record<string, ArenaGroup> = {};
  if (!record) {
    return out;
  }
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneArenaGroup(v);
  }
  return out;
}

function cloneEngineCircuits(
  record: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>> | undefined,
): Partial<Record<EngineId, EngineCircuitStatus>> {
  const out: Partial<Record<EngineId, EngineCircuitStatus>> = {};
  if (!record) {
    return out;
  }
  for (const [k, v] of Object.entries(record)) {
    if (v) {
      out[k as EngineId] = { ...v };
    }
  }
  return out;
}

function cloneFailoverSuggestions(
  record: Readonly<Record<string, FailoverSuggestion>> | undefined,
): Record<string, FailoverSuggestion> {
  const out: Record<string, FailoverSuggestion> = {};
  if (!record) {
    return out;
  }
  for (const [k, v] of Object.entries(record)) {
    out[k] = { ...v };
  }
  return out;
}

function cloneSubscriptionConfig(config: SubscriptionConfig): SubscriptionConfig {
  switch (config.source) {
    case "github_pr":
      return {
        ...config,
        events: [...config.events],
        ...(config.oneShot ? { oneShot: { ...config.oneShot } } : {}),
      };
    case "github_ci":
      return config.workflowNames !== undefined
        ? { ...config, workflowNames: [...config.workflowNames] }
        : { ...config };
    case "slack":
      return config.keywords !== undefined
        ? { ...config, keywords: [...config.keywords] }
        : { ...config };
    case "cron":
      return { ...config };
  }
}

export function cloneSubscriptionRecord(record: SubscriptionRecord): SubscriptionRecord {
  return { ...record, config: cloneSubscriptionConfig(record.config) };
}

function cloneSubscriptionsRecord(
  record: Readonly<Record<string, SubscriptionRecord>> | undefined,
): Record<string, SubscriptionRecord> {
  const out: Record<string, SubscriptionRecord> = {};
  if (!record) {
    return out;
  }
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneSubscriptionRecord(v);
  }
  return out;
}

function cloneAuthContext(context: RemoteAuthContext | undefined): RemoteAuthContext {
  return context ? { ...context } : { ...LOCAL_AUTH_CONTEXT };
}

function cloneVerificationSpec(spec: RepositoryVerificationSpec): RepositoryVerificationSpec {
  return {
    ...spec,
    commands: spec.commands.map((cmd) => ({
      ...cmd,
      args: [...cmd.args],
      ...(cmd.stages !== undefined ? { stages: [...cmd.stages] } : {}),
      ...(cmd.envAllowlist !== undefined ? { envAllowlist: [...cmd.envAllowlist] } : {}),
    })),
    surfaceGlobs: [...spec.surfaceGlobs],
    testGlobs: [...spec.testGlobs],
    ...(spec.artifactGlobs !== undefined ? { artifactGlobs: [...spec.artifactGlobs] } : {}),
  };
}

function cloneVerificationSpecsRecord(
  record: Readonly<Record<string, RepositoryVerificationSpec>> | undefined,
): Record<string, RepositoryVerificationSpec> {
  const out: Record<string, RepositoryVerificationSpec> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneVerificationSpec(v);
  }
  return out;
}

function cloneRedGreenProof(proof: RedGreenProof): RedGreenProof {
  return {
    ...proof,
    reproCommandIds: [...proof.reproCommandIds],
    reproTestPaths: [...proof.reproTestPaths],
  };
}

function cloneVerificationRun(run: VerificationRun): VerificationRun {
  return {
    ...run,
    executedCommandIds: [...run.executedCommandIds],
    testDelta: {
      ...run.testDelta,
      touchedSurfacePaths: [...run.testDelta.touchedSurfacePaths],
      ...(run.testDelta.touchedTestPaths !== undefined
        ? { touchedTestPaths: [...run.testDelta.touchedTestPaths] }
        : {}),
    },
    conflictingFiles: [...run.conflictingFiles],
    ...(run.redGreenProof !== undefined
      ? {
          redGreenProof: run.redGreenProof === null ? null : cloneRedGreenProof(run.redGreenProof),
        }
      : {}),
    ...(run.harvestWarnings !== undefined ? { harvestWarnings: [...run.harvestWarnings] } : {}),
  };
}

function cloneVerificationRunsRecord(
  record: Readonly<Record<string, VerificationRun>> | undefined,
): Record<string, VerificationRun> {
  const out: Record<string, VerificationRun> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneVerificationRun(v);
  }
  return out;
}

function cloneReviewVerdict(verdict: ReviewVerdict): ReviewVerdict {
  return {
    ...verdict,
    findings: verdict.findings.map((finding) => ({ ...finding })),
  };
}

function cloneReviewVerdictsRecord(
  record: Readonly<Record<string, ReviewVerdict>> | undefined,
): Record<string, ReviewVerdict> {
  const out: Record<string, ReviewVerdict> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneReviewVerdict(v);
  }
  return out;
}

export function cloneDecision(decision: Decision): Decision {
  const { evidence } = decision;
  const patch = evidence?.routingPatch;
  return {
    ...decision,
    options: decision.options.map((option) => ({ ...option })),
    ...(evidence
      ? {
          evidence: {
            ...evidence,
            ...(patch
              ? {
                  routingPatch: {
                    ...patch,
                    updates: patch.updates.map(({ slot, target }) => ({
                      slot,
                      target: target && { ...target },
                    })),
                  },
                }
              : {}),
          },
        }
      : {}),
    blockingScope: {
      ...decision.blockingScope,
      blockedThreadIds: [...decision.blockingScope.blockedThreadIds],
      blockedNodeIds: [...decision.blockingScope.blockedNodeIds],
    },
  };
}

function cloneDecisionsRecord(
  record: Readonly<Record<string, Decision>> | undefined,
): Record<string, Decision> {
  const out: Record<string, Decision> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneDecision(v);
  }
  return out;
}

function cloneProject(project: Project): Project {
  const { slotProfileOverrides, slotRouteOverrides, ...rest } = project;
  return {
    ...rest,
    ...(slotProfileOverrides !== undefined
      ? { slotProfileOverrides: { ...slotProfileOverrides } }
      : {}),
    ...(slotRouteOverrides !== undefined
      ? {
          slotRouteOverrides: Object.fromEntries(
            Object.entries(slotRouteOverrides).map(([slot, route]) => [slot, { ...route }]),
          ),
        }
      : {}),
  };
}

function cloneProjectsRecord(record: Readonly<Record<string, Project>>): Record<string, Project> {
  const out: Record<string, Project> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneProject(v);
  }
  return out;
}

function cloneExecutionPlan(plan: ExecutionPlan): ExecutionPlan {
  return {
    ...plan,
    ...(plan.linkedPrUrlsByRepoId !== undefined
      ? { linkedPrUrlsByRepoId: { ...plan.linkedPrUrlsByRepoId } }
      : {}),
    permissionEnvelope: {
      ...plan.permissionEnvelope,
      allowedRepoIds: [...plan.permissionEnvelope.allowedRepoIds],
      allowedVerificationSpecHashes: { ...plan.permissionEnvelope.allowedVerificationSpecHashes },
      extraAllowedCommands: plan.permissionEnvelope.extraAllowedCommands.map((rule) => ({
        executable: rule.executable,
        argsPrefix: [...rule.argsPrefix],
      })),
    },
  };
}

function cloneExecutionPlansRecord(
  record: Readonly<Record<string, ExecutionPlan>> | undefined,
): Record<string, ExecutionPlan> {
  const out: Record<string, ExecutionPlan> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneExecutionPlan(v);
  }
  return out;
}

function cloneExecutionPlanNode(node: ExecutionPlanNode): ExecutionPlanNode {
  return {
    ...node,
    dependsOn: [...node.dependsOn],
    scopeHints: [...node.scopeHints],
    lockedTestPaths: [...node.lockedTestPaths],
    ...(node.reproCommandIds !== undefined ? { reproCommandIds: [...node.reproCommandIds] } : {}),
  };
}

function cloneExecutionPlanNodesRecord(
  record: Readonly<Record<string, readonly ExecutionPlanNode[]>> | undefined,
): Record<string, ExecutionPlanNode[]> {
  const out: Record<string, ExecutionPlanNode[]> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = v.map(cloneExecutionPlanNode);
  }
  return out;
}

function cloneIntegrationTrain(train: IntegrationTrain): IntegrationTrain {
  return {
    ...train,
    members: train.members.map((member) => ({ ...member })),
    conflictingFiles: [...train.conflictingFiles],
  };
}

function cloneIntegrationTrainsRecord(
  record: Readonly<Record<string, IntegrationTrain>> | undefined,
): Record<string, IntegrationTrain> {
  const out: Record<string, IntegrationTrain> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneIntegrationTrain(v);
  }
  return out;
}

function cloneWorkspaceVerificationRun(run: WorkspaceVerificationRun): WorkspaceVerificationRun {
  return {
    ...run,
    commands: run.commands.map((cmd) => ({
      ...cmd,
      args: [...cmd.args],
      ...(cmd.stages !== undefined ? { stages: [...cmd.stages] } : {}),
      ...(cmd.envAllowlist !== undefined ? { envAllowlist: [...cmd.envAllowlist] } : {}),
    })),
    executedCommandIds: [...run.executedCommandIds],
    ...(run.harvestWarnings !== undefined ? { harvestWarnings: [...run.harvestWarnings] } : {}),
  };
}

function cloneWorkspaceVerificationRunsRecord(
  record: Readonly<Record<string, WorkspaceVerificationRun>> | undefined,
): Record<string, WorkspaceVerificationRun> {
  const out: Record<string, WorkspaceVerificationRun> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneWorkspaceVerificationRun(v);
  }
  return out;
}

function cloneMediaArtifact(artifact: MediaArtifact): MediaArtifact {
  return {
    ...artifact,
    source: { ...artifact.source },
  };
}

function cloneMediaArtifactsRecord(
  record: Readonly<Record<string, MediaArtifact>> | undefined,
): Record<string, MediaArtifact> {
  const out: Record<string, MediaArtifact> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneMediaArtifact(v);
  }
  return out;
}

function cloneElicitation(elicitation: Elicitation): Elicitation {
  return {
    ...elicitation,
    requestedSchema: {
      ...elicitation.requestedSchema,
      properties: { ...elicitation.requestedSchema.properties },
      ...(elicitation.requestedSchema.required !== undefined
        ? {
            required: elicitation.requestedSchema.required
              ? [...elicitation.requestedSchema.required]
              : null,
          }
        : {}),
    },
    ...(elicitation.responseContent ? { responseContent: { ...elicitation.responseContent } } : {}),
  };
}

function cloneElicitationsRecord(
  record: Readonly<Record<string, Elicitation>> | undefined,
): Record<string, Elicitation> {
  const out: Record<string, Elicitation> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    out[k] = cloneElicitation(v);
  }
  return out;
}

const MAX_RETAINED_VIOLATIONS = 20;
export const MAX_CACHED_DIFFS = 8;
export const MOBILE_MAX_CACHED_DIFFS = 4;
export const MAX_HYDRATED_ARCHIVED_THREADS = 5;
export const MOBILE_MAX_HYDRATED_ARCHIVED_THREADS = 3;
export const MAX_REMEMBERED_PROJECT_THREADS = 32;

function setOwnRecordEntry<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function areLibraryItemsEqual(a: readonly LibraryItem[], b: readonly LibraryItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (!ai || !bi) return false;
    if (
      ai.projectId !== bi.projectId ||
      ai.name !== bi.name ||
      ai.target.kind !== bi.target.kind ||
      (ai.target.kind === "arena" &&
        bi.target.kind === "arena" &&
        ai.target.arenaGroupId !== bi.target.arenaGroupId) ||
      (ai.target.kind !== "arena" &&
        bi.target.kind !== "arena" &&
        ai.target.kind !== "project" &&
        bi.target.kind !== "project" &&
        ai.target.threadId !== bi.target.threadId) ||
      ai.library.status !== bi.library.status ||
      ai.library.changedAt !== bi.library.changedAt ||
      ai.library.version !== bi.library.version
    ) {
      return false;
    }
  }
  return true;
}

function pickDefaultThreadId(
  projectId: string,
  threads: Readonly<Record<string, Thread>>,
  currentSelected: string | null,
): string | null {
  if (currentSelected && threads[currentSelected]?.projectId === projectId) {
    return currentSelected;
  }
  let firstThreadId: string | null = null;
  for (const id in threads) {
    if (!Object.hasOwn(threads, id)) continue;
    const thread = threads[id];
    if (!thread || thread.projectId !== projectId) continue;
    if (thread.role === "coordinator") {
      return thread.id;
    }
    if (firstThreadId === null) {
      firstThreadId = thread.id;
    }
  }
  return firstThreadId;
}

function createInitialState(): WorkspaceStoreState {
  return {
    epoch: null,
    seq: 0,
    projectId: "",
    loadedProjectId: null,
    localProjectsPath: null,
    localChatsPath: null,
    projects: {},
    repoGroups: {},
    repoGroupRepositories: {},
    projectIntakes: {},
    groupClosedCounts: {},
    repositories: {},
    threads: {},
    threadSummaries: {},
    spaceRepositorySummaries: [],
    spaceArenaSummaries: [],
    spaceFolderLocksEpoch: null,
    spaceFolderLocksRevision: 0,
    spaceFolderLocksByRepoId: {},
    libraryItems: [],
    turns: {},
    latestTurnIdByThread: {},
    privilegedCommands: {},
    privilegedCommandsSupported: false,
    permissions: {},
    elicitations: {},
    timeline: {},
    items: {},
    timelinePagination: {},
    loadingTimelinePage: {},
    timelinePageError: {},
    omittedHistoryThreads: {},
    loadingThreadHistory: {},
    staleBodyMessagesByThread: {},
    incompleteBodyLengths: {},
    worktrees: {},
    conflicts: {},
    prs: {},
    diffs: {},
    scopedDiff: null,
    scopedDiffStatus: null,
    diffLoading: {},
    diffError: {},
    diffReceivedCount: {},
    tasks: {},
    sharedContext: createEmptySharedContext(),
    inboxPendingCount: 0,
    inboxPendingByThread: {},
    autonomousPaused: false,
    autonomousTurnsSinceUser: 0,
    autonomousPauseReason: null,
    coordinatorViolations: [],
    arenas: {},
    engineCircuits: {},
    engineUsage: null,
    failoverSuggestions: {},
    safeMode: { active: false },
    selectedThreadId: null,
    composingChat: false,
    selectedArenaId: null,
    pendingCommands: {},
    lastError: null,
    workRequests: {},
    subscriptions: {},
    pairedDevices: {},
    verificationSpecs: {},
    verificationRuns: {},
    reviewVerdicts: {},
    decisions: {},
    executionPlans: {},
    executionPlanNodes: {},
    integrationTrains: {},
    workspaceVerificationRuns: {},
    liveManifestSha256ByThread: {},
    mediaArtifacts: {},
    mediaDeliveryMode: "direct_http",
    tailscaleStatus: null,
    companionStatus: null,
    mcpReadiness: {},
    daemonStatus: null,
    authContext: { ...LOCAL_AUTH_CONTEXT },
    issuedDeviceToken: null,
    issuedPairingTicket: null,
  };
}

function cloneCompanionStatus(status: CompanionTransportStatus): CompanionTransportStatus {
  return {
    ...status,
    cloudflaredMode: { ...status.cloudflaredMode },
    activeRoutes: status.activeRoutes.map((route) => ({ ...route })),
  };
}

export function isPrivilegedTerminal(command: PrivilegedCommandSummary) {
  return (
    command.status !== "awaiting_approval" &&
    command.status !== "approved" &&
    command.status !== "started"
  );
}

export function createWorkspaceStore(
  callbacks: WorkspaceStoreCallbacks,
  env: WorkspaceStoreEnv = {},
) {
  const [state, setState] = createStore<WorkspaceStoreState>(createInitialState());

  const isDocumentHidden =
    env.isDocumentHidden ?? (() => typeof document !== "undefined" && document.hidden);

  const scheduleAnimationFrame =
    env.scheduleAnimationFrame ??
    ((cb: () => void) => {
      if (typeof globalThis.requestAnimationFrame === "function") {
        return globalThis.requestAnimationFrame(cb);
      }
      return globalThis.setTimeout(cb, 16) as unknown as number;
    });

  const cancelAnimationFrame =
    env.cancelAnimationFrame ??
    ((id: number) => {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(id);
      } else {
        globalThis.clearTimeout(id);
      }
    });

  const now = env.now ?? (() => Date.now());
  let trashExpiryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let scheduledTrashExpiryAt: number | null = null;
  let scheduledTrashFireAt: number | null = null;

  function replaceLibraryItems(items: readonly LibraryItem[]): void {
    const current = now();
    const visible: LibraryItem[] = [];
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || isTrashExpired(item.library, current)) continue;
      visible.push(item);
      if (item.library.status === "trashed") {
        const expiry = item.library.changedAt + TRASH_RETENTION_MS;
        if (expiry < nextExpiry) nextExpiry = expiry;
      }
    }
    if (!areLibraryItemsEqual(state.libraryItems, visible)) {
      setState("libraryItems", visible);
    }
    if (!Number.isFinite(nextExpiry)) {
      if (trashExpiryTimer !== undefined) {
        globalThis.clearTimeout(trashExpiryTimer);
        trashExpiryTimer = undefined;
      }
      scheduledTrashExpiryAt = null;
      scheduledTrashFireAt = null;
      return;
    }
    const delay = Math.min(nextExpiry - current, 2_147_483_647);
    if (
      trashExpiryTimer !== undefined &&
      scheduledTrashExpiryAt === nextExpiry &&
      scheduledTrashFireAt !== null &&
      current < scheduledTrashFireAt &&
      delay > 0
    ) {
      return;
    }
    globalThis.clearTimeout(trashExpiryTimer);
    scheduledTrashExpiryAt = nextExpiry;
    scheduledTrashFireAt = current + delay;
    // 30 日はタイマーの最大遅延を超える。期限までは分割し、復元可否はサーバーも検証する。
    trashExpiryTimer = globalThis.setTimeout(() => {
      trashExpiryTimer = undefined;
      scheduledTrashExpiryAt = null;
      scheduledTrashFireAt = null;
      replaceLibraryItems(state.libraryItems);
    }, delay);
    if (typeof trashExpiryTimer === "object") trashExpiryTimer.unref?.();
  }

  const [circuitNowMs, setCircuitNowMs] = createSignal<number>(now());
  const [timelineVersion, setTimelineVersion] = createSignal<number>(0);
  const bumpTimelineVersion = (): void => {
    setTimelineVersion((v) => v + 1);
  };
  let circuitCooldownTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  function clearCircuitCooldownTimer(): void {
    if (circuitCooldownTimer !== null) {
      globalThis.clearTimeout(circuitCooldownTimer);
      circuitCooldownTimer = null;
    }
  }

  let trackRunningTurns = false;
  function setTrackRunningTurns(enabled: boolean) {
    if (trackRunningTurns === enabled) return;
    trackRunningTurns = enabled;
    scheduleCircuitCooldownTick(state.engineCircuits);
  }

  let secretDeadline: number | undefined;
  function setPrivilegedDeadline(deadline?: number) {
    secretDeadline = deadline;
    scheduleCircuitCooldownTick(state.engineCircuits);
  }

  function scheduleCircuitCooldownTick(
    circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>,
    elicitations: Readonly<Record<string, Elicitation>> = state.elicitations,
  ): void {
    clearCircuitCooldownTimer();
    if (env.isForeground?.() === false) return;
    const currentMs = now();
    setCircuitNowMs(currentMs);
    let earliestRemainingMs: number | null = trackRunningTurns ? 1_000 : null;
    for (const circuit of Object.values(circuits)) {
      if (circuit?.state === "open" && circuit.cooldownUntil !== null) {
        const remainingMs = circuit.cooldownUntil - currentMs;
        if (remainingMs > 0) {
          earliestRemainingMs =
            earliestRemainingMs === null ? remainingMs : Math.min(earliestRemainingMs, remainingMs);
        }
      }
    }
    for (const elicitation of Object.values(elicitations)) {
      if (elicitation.status === "pending" && elicitation.autoResolutionAt !== null) {
        const remainingMs = elicitation.autoResolutionAt - currentMs;
        if (remainingMs > 0) {
          const nextSecondTick = Math.min(remainingMs, 1_000);
          earliestRemainingMs =
            earliestRemainingMs === null
              ? nextSecondTick
              : Math.min(earliestRemainingMs, nextSecondTick);
        }
      }
    }
    const tickDeadline = (deadline: number) => {
      const remaining = deadline - currentMs;
      if (remaining > 0)
        earliestRemainingMs = Math.min(earliestRemainingMs ?? 1000, 1000, remaining);
    };
    if (secretDeadline) tickDeadline(secretDeadline);
    for (const command of Object.values(state.privilegedCommands)) {
      if (command.status === "awaiting_approval") tickDeadline(command.approvalExpiresAt);
    }
    // 承認カードは作成時刻を基準に、次に分表示が変わるときだけ共有時計を進める。
    for (const permission of Object.values(state.permissions)) {
      if (permission.status !== "pending") continue;
      const nextMinute = 60_000 - ((currentMs - permission.createdAt) % 60_000);
      earliestRemainingMs = Math.min(earliestRemainingMs ?? nextMinute, nextMinute);
    }
    if (earliestRemainingMs !== null) {
      const delayMs = Math.min(earliestRemainingMs + 25, 2_147_483_647);
      const timer = globalThis.setTimeout(() => {
        circuitCooldownTimer = null;
        scheduleCircuitCooldownTick(state.engineCircuits, state.elicitations);
      }, delayMs);
      if (
        typeof timer === "object" &&
        timer !== null &&
        "unref" in timer &&
        typeof (timer as { unref?: () => void }).unref === "function"
      ) {
        (timer as { unref: () => void }).unref();
      }
      circuitCooldownTimer = timer;
    }
  }

  // Plain Map for hidden-tab stream coalescing (zero reactive writes while hidden)
  const hiddenStreamBuffer = new Map<string, string>();
  let scheduledRafId: number | null = null;
  // Tracks IDs of messages confirmed by server (distinguishes server-confirmed vs optimistic-only)
  const confirmedMessageIds = new Set<string>();
  const disconnectedPrompts = new Map<string, PendingCommandEntry>();
  // Plain O(1) shadow membership index per thread so timeline appends never scan SolidJS proxies
  const timelineSetsByThread = new Map<string, Set<string>>();
  // Tracks cached thread diffs in LRU order (oldest first, most-recently-used last)
  const diffAccessOrder = new Set<string>();
  // Tracks hydrated archived threads in LRU order (oldest first, most-recently-used last)
  const hydratedArchivedThreadOrder = new Set<string>();
  // Reverse index of deferred stale body message ID -> threadId for O(1) cleanup in onBody
  const staleBodyThreadByMessageId = new Map<string, string>();
  let pinnedDiffThreadId: string | null = null;
  let pendingThreadSelection: { readonly projectId: string; readonly threadId: string } | null =
    null;
  const lastSelectedThreadByProject = new Map<string, string>();
  // スナップショットによる選択補正と、操作による移動を区別する。
  let selectionVersion = 0;
  type SurfaceTarget = { projectId: string; threadId: string; id: string };
  const [surfaceTarget, setSurfaceTarget] = createSignal<SurfaceTarget>();
  let pendingSurface: SurfaceTarget | undefined;
  function clearSurfaceTarget() {
    pendingSurface = undefined;
    setSurfaceTarget(undefined);
  }
  function beginSelection() {
    selectionVersion++;
    clearSurfaceTarget();
  }
  function selectSurface(projectId: string, threadId: string, id: string) {
    batch(() => {
      selectProjectThread(projectId, threadId);
      const target = { projectId, threadId, id };
      if (
        state.loadedProjectId === projectId &&
        state.selectedThreadId === threadId &&
        state.threads[threadId]?.projectId === projectId
      )
        setSurfaceTarget(target);
      else pendingSurface = target;
    });
  }

  function rememberSelectedThreadForProject(projectId: string, threadId: string): void {
    if (!projectId || !threadId) {
      return;
    }
    lastSelectedThreadByProject.delete(projectId);
    lastSelectedThreadByProject.set(projectId, threadId);
    while (lastSelectedThreadByProject.size > MAX_REMEMBERED_PROJECT_THREADS) {
      const oldestProjectId = lastSelectedThreadByProject.keys().next().value;
      if (oldestProjectId === undefined) {
        break;
      }
      lastSelectedThreadByProject.delete(oldestProjectId);
    }
  }

  function isThreadCurrentlyViewed(threadId: string): boolean {
    if (env.isForeground?.() === false) return false;
    if (state.selectedThreadId === threadId) {
      return true;
    }
    if (state.selectedArenaId !== null) {
      const arena = state.arenas[state.selectedArenaId];
      if (arena?.workerThreadIds.includes(threadId)) {
        return true;
      }
    }
    return false;
  }

  function clearStaleBodyMessage(messageId: string, fallbackThreadId?: string): void {
    const threadId = staleBodyThreadByMessageId.get(messageId) ?? fallbackThreadId;
    staleBodyThreadByMessageId.delete(messageId);
    if (!threadId) {
      return;
    }
    const existingList = state.staleBodyMessagesByThread[threadId];
    if (!existingList?.includes(messageId)) {
      return;
    }
    const nextList = existingList.filter((id) => id !== messageId);
    if (nextList.length === 0) {
      setState(
        "staleBodyMessagesByThread",
        produce((draft) => {
          delete draft[threadId];
        }),
      );
    } else {
      setState("staleBodyMessagesByThread", threadId, nextList);
    }
  }

  function setIncompleteBody(messageId: string, expectedLength: number | null): void {
    if (expectedLength !== null) {
      setState("incompleteBodyLengths", messageId, expectedLength);
    } else if (state.incompleteBodyLengths[messageId] !== undefined) {
      setState(
        "incompleteBodyLengths",
        produce((draft) => {
          delete draft[messageId];
        }),
      );
    }
  }

  /** 履歴の取得など別の経路で全文が届いた場合も、長さの一致で確定とみなす。 */
  function isMessageBodyIncomplete(messageId: string): boolean {
    const expected = state.incompleteBodyLengths[messageId];
    if (expected === undefined) return false;
    const item = state.items[messageId];
    return item?.kind !== "message" || item.text.length !== expected;
  }

  function recordStaleBodyMessage(threadId: string, messageId: string): void {
    const prevTid = staleBodyThreadByMessageId.get(messageId);
    if (prevTid === threadId) {
      return;
    }
    if (prevTid !== undefined) {
      clearStaleBodyMessage(messageId, prevTid);
    }
    staleBodyThreadByMessageId.set(messageId, threadId);
    const existingList = state.staleBodyMessagesByThread[threadId];
    if (!existingList) {
      setState("staleBodyMessagesByThread", threadId, [messageId]);
    } else if (!existingList.includes(messageId)) {
      setState("staleBodyMessagesByThread", threadId, existingList.length, messageId);
    }
  }

  function clearStaleBodyMessagesForThread(threadId: string, onlyIds?: ReadonlySet<string>): void {
    const existingList = state.staleBodyMessagesByThread[threadId];
    if (!existingList || existingList.length === 0) {
      return;
    }
    if (!onlyIds) {
      for (const mid of existingList) {
        staleBodyThreadByMessageId.delete(mid);
      }
      setState(
        "staleBodyMessagesByThread",
        produce((draft) => {
          delete draft[threadId];
        }),
      );
      return;
    }
    const nextList: string[] = [];
    let changed = false;
    for (const mid of existingList) {
      if (onlyIds.has(mid)) {
        staleBodyThreadByMessageId.delete(mid);
        changed = true;
      } else {
        nextList.push(mid);
      }
    }
    if (!changed) {
      return;
    }
    if (nextList.length === 0) {
      setState(
        "staleBodyMessagesByThread",
        produce((draft) => {
          delete draft[threadId];
        }),
      );
    } else {
      setState("staleBodyMessagesByThread", threadId, nextList);
    }
  }

  function touchHydratedArchivedThread(threadId: string): void {
    hydratedArchivedThreadOrder.delete(threadId);
    hydratedArchivedThreadOrder.add(threadId);
  }

  function pruneHydratedArchivedThreads(protectedThreadId?: string): void {
    const maxHydrated = isMobileShell()
      ? MOBILE_MAX_HYDRATED_ARCHIVED_THREADS
      : MAX_HYDRATED_ARCHIVED_THREADS;
    if (hydratedArchivedThreadOrder.size <= maxHydrated) {
      return;
    }
    const protectedIds = new Set<string>();
    if (protectedThreadId) {
      protectedIds.add(protectedThreadId);
    }
    if (state.selectedThreadId) {
      protectedIds.add(state.selectedThreadId);
    }
    const selectedArena = state.selectedArenaId ? state.arenas[state.selectedArenaId] : undefined;
    if (selectedArena) {
      for (const wid of selectedArena.workerThreadIds) {
        protectedIds.add(wid);
      }
    }
    const toEvict: string[] = [];
    let remaining = hydratedArchivedThreadOrder.size;
    for (const candidate of hydratedArchivedThreadOrder) {
      if (remaining <= maxHydrated) {
        break;
      }
      if (protectedIds.has(candidate)) {
        continue;
      }
      const thread = state.threads[candidate];
      if (thread && thread.status !== "archived" && thread.library?.status !== "archived") {
        hydratedArchivedThreadOrder.delete(candidate);
        remaining -= 1;
        continue;
      }
      toEvict.push(candidate);
      remaining -= 1;
    }
    if (toEvict.length === 0) {
      return;
    }
    const evictedItemIds: string[] = [];
    const staleThreadsToDelete: string[] = [];
    for (const evictedTid of toEvict) {
      hydratedArchivedThreadOrder.delete(evictedTid);
      timelineSetsByThread.delete(evictedTid);
      const list = state.timeline[evictedTid];
      if (list) {
        for (const itemId of list) {
          const item = state.items[itemId];
          if (!item || item.threadId === evictedTid) {
            evictedItemIds.push(itemId);
            confirmedMessageIds.delete(itemId);
            hiddenStreamBuffer.delete(itemId);
            staleBodyThreadByMessageId.delete(itemId);
          }
        }
      }
      const staleIds = state.staleBodyMessagesByThread[evictedTid];
      if (staleIds) {
        for (const mid of staleIds) {
          staleBodyThreadByMessageId.delete(mid);
        }
        staleThreadsToDelete.push(evictedTid);
      }
    }
    if (evictedItemIds.length > 0) {
      setState(
        "items",
        produce((draft) => {
          for (const itemId of evictedItemIds) {
            delete draft[itemId];
          }
        }),
      );
    }
    setState(
      "timeline",
      produce((draft) => {
        for (const evictedTid of toEvict) {
          draft[evictedTid] = [];
        }
      }),
    );
    setState(
      "omittedHistoryThreads",
      produce((draft) => {
        for (const evictedTid of toEvict) {
          draft[evictedTid] = true;
        }
      }),
    );
    setState(
      "timelinePagination",
      produce((draft) => {
        for (const evictedTid of toEvict) {
          delete draft[evictedTid];
        }
      }),
    );
    setState(
      "loadingTimelinePage",
      produce((draft) => {
        for (const evictedTid of toEvict) {
          delete draft[evictedTid];
        }
      }),
    );
    setState(
      "timelinePageError",
      produce((draft) => {
        for (const evictedTid of toEvict) {
          delete draft[evictedTid];
        }
      }),
    );
    if (staleThreadsToDelete.length > 0) {
      setState(
        "staleBodyMessagesByThread",
        produce((draft) => {
          for (const evictedTid of staleThreadsToDelete) {
            delete draft[evictedTid];
          }
        }),
      );
    }
  }

  function newerTurn(candidate: Turn, current: Turn | undefined, preferTie = false) {
    if (!current) return true;
    const order =
      (candidate.ordinal ?? -1) - (current.ordinal ?? -1) ||
      candidate.startedAt - current.startedAt;
    return order > 0 || (order === 0 && preferTie);
  }
  function buildThreadSummaryFromState(
    thread: Thread,
    pendingPermissionCount: number,
    pendingPrivilegedCount: number,
    pendingElicitationCount: number,
    conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>,
    worktreesByThread: Readonly<Record<string, ThreadWorktreeInfo>>,
    previous: ProjectThreadSummary | undefined,
    pendingInteractive: readonly HtmlArtifactSummary[],
    hasWorktreesSnapshot = true,
    latest: Turn | null | undefined = state.turns[state.latestTurnIdByThread[thread.id] ?? ""],
  ): ProjectThreadSummary {
    const conflictCount =
      conflictsByThread[thread.id]?.length ??
      thread.conflictDetails?.length ??
      thread.conflictThreadIds.length;
    const executionModel = latest?.executionModel ?? thread.routing?.model ?? thread.preferredModel;
    const rawBranch = worktreesByThread[thread.id]?.branchName;
    const worktreeBranch =
      rawBranch && rawBranch.length > 0
        ? rawBranch
        : hasWorktreesSnapshot
          ? null
          : (previous?.worktreeBranch ?? null);
    return {
      ...(previous?.latestReplyAt != null
        ? {
            latestReplyAt: previous.latestReplyAt,
            latestReplyTurnId: previous.latestReplyTurnId ?? null,
          }
        : {}),
      id: thread.id,
      projectId: thread.projectId,
      ...(thread.library ? { library: thread.library } : {}),
      role: thread.role,
      origin: thread.origin,
      title: thread.title,
      preferredEngine: thread.preferredEngine,
      status: thread.status,
      ...(thread.readOnly ? { readOnly: true } : {}),
      remindAt: thread.remindAt,
      worktreeBranch,
      ...(thread.role === "worker" ? { repoId: thread.repoId } : {}),
      ...(thread.additionalWriteRepoIds?.length
        ? { additionalWriteRepoIds: thread.additionalWriteRepoIds }
        : {}),
      arenaGroupId: thread.arenaGroupId,
      reviewOfThreadId: thread.routing?.reviewOfThreadId ?? null,
      executionModel,
      modelFamily:
        thread.routing?.family ?? inferModelFamily(thread.preferredEngine, executionModel),
      ...(thread.status === "idle" && previous?.interruptedByRestart
        ? { interruptedByRestart: true }
        : {}),
      // 件数だけ届いた場合は、未取得の一覧を「取得済みで空」に変えない。
      ...(thread.status !== "archived" &&
      (!thread.library || thread.library.status === "active") &&
      previous?.pendingInteractive === undefined &&
      previous?.pendingInteractiveCount &&
      !pendingInteractive.length
        ? { pendingInteractiveCount: previous.pendingInteractiveCount }
        : { pendingInteractiveCount: pendingInteractive.length, pendingInteractive }),
      pendingPermissionCount,
      ...(pendingPrivilegedCount > 0 ? { pendingPrivilegedCount } : {}),
      ...(pendingElicitationCount > 0 ? { pendingElicitationCount } : {}),
      conflictCount,
      updatedAt: thread.updatedAt,
    };
  }

  function countPendingPermissionsForThread(
    threadId: string,
    permissions: Readonly<Record<string, Permission>>,
  ): number {
    let count = 0;
    for (const id in permissions) {
      if (!Object.hasOwn(permissions, id)) continue;
      const perm = permissions[id];
      if (perm && perm.threadId === threadId && perm.status === "pending") {
        count += 1;
      }
    }
    return count;
  }

  function countPendingElicitationsForThread(
    threadId: string,
    elicitations: Readonly<Record<string, Elicitation>>,
  ): number {
    let count = 0;
    for (const id in elicitations) {
      if (!Object.hasOwn(elicitations, id)) continue;
      const elicit = elicitations[id];
      if (elicit && elicit.threadId === threadId && elicit.status === "pending") {
        count += 1;
      }
    }
    return count;
  }

  function pendingPrivileged(threadId: string, commands: Record<string, PrivilegedCommandSummary>) {
    return Object.values(commands).filter(
      (c) => c.threadId === threadId && c.status === "awaiting_approval",
    ).length;
  }
  function syncActiveThreadSummary(threadId: string, surface?: HtmlArtifactSummary): void {
    const thread = state.threads[threadId];
    const previous = state.threadSummaries[threadId];
    const owner = thread ?? previous;
    if (!owner) return;
    const hidden =
      owner.status === "archived" || (owner.library && owner.library.status !== "active");
    const restored =
      previous?.status === "archived" ||
      (previous?.library && previous.library.status !== "active");
    const pending = hidden
      ? []
      : restored
        ? pendingInteractiveSurfaces((state.timeline[threadId] ?? []).map((id) => state.items[id]))
        : surface
          ? pendingInteractiveSurfaces([...(previous?.pendingInteractive ?? []), surface])
          : (previous?.pendingInteractive ?? []);
    if (!thread) {
      if (surface && previous)
        setState("threadSummaries", threadId, {
          pendingInteractive: pending,
          pendingInteractiveCount: pending.length,
        });
      return;
    }
    const nextSummary = buildThreadSummaryFromState(
      thread,
      countPendingPermissionsForThread(threadId, state.permissions),
      pendingPrivileged(threadId, state.privilegedCommands),
      countPendingElicitationsForThread(threadId, state.elicitations),
      state.conflicts,
      state.worktrees,
      previous,
      pending,
      true,
    );
    setState("threadSummaries", threadId, reconcile(nextSummary, { merge: true }));
  }

  type MutableMessageField =
    | "model"
    | "attachments"
    | "turnId"
    | "status"
    | "text"
    | "ordinal"
    | "createdAt";

  function setMessageField<K extends MutableMessageField>(
    mid: string,
    field: K,
    value: MessageItem[K] | ((prev: MessageItem[K]) => MessageItem[K]),
  ): void {
    // Narrow to MessageItem store path so ONLY the leaf `items[mid][field]` signal updates
    const setter = setState as unknown as (
      key: "items",
      id: string,
      prop: K,
      val: MessageItem[K] | ((prev: MessageItem[K]) => MessageItem[K]),
    ) => void;
    setter("items", mid, field, value);
  }

  function appendMessageText(mid: string, suffix: string): void {
    setMessageField(mid, "text", (prev) => prev + suffix);
  }

  function clearHiddenBuffer(): void {
    hiddenStreamBuffer.clear();
    if (scheduledRafId !== null) {
      cancelAnimationFrame(scheduledRafId);
      scheduledRafId = null;
    }
  }

  function flushHiddenBuffer(): number {
    if (scheduledRafId !== null) {
      cancelAnimationFrame(scheduledRafId);
      scheduledRafId = null;
    }
    if (hiddenStreamBuffer.size === 0) {
      return 0;
    }
    const entries = Array.from(hiddenStreamBuffer.entries());
    hiddenStreamBuffer.clear();
    let flushedCount = 0;

    batch(() => {
      for (const [mid, bufferedText] of entries) {
        if (bufferedText.length === 0) {
          continue;
        }
        const existing = state.items[mid];
        if (existing?.kind !== "message" || existing.status !== "streaming") {
          continue;
        }
        appendMessageText(mid, bufferedText);
        flushedCount += 1;
      }
    });

    return flushedCount;
  }

  function ensureRafFlushScheduled(): void {
    if (scheduledRafId !== null) {
      return;
    }
    scheduledRafId = scheduleAnimationFrame(() => {
      scheduledRafId = null;
      flushHiddenBuffer();
    });
  }

  function ensureTimelineContains(threadId: string, itemId: string): void {
    let idSet = timelineSetsByThread.get(threadId);
    const existingList = state.timeline[threadId];
    if (!existingList) {
      idSet = new Set([itemId]);
      timelineSetsByThread.set(threadId, idSet);
      setState("timeline", threadId, [itemId]);
      return;
    }
    if (!idSet) {
      idSet = new Set(existingList);
      timelineSetsByThread.set(threadId, idSet);
    }
    if (!idSet.has(itemId)) {
      idSet.add(itemId);
      setState("timeline", threadId, existingList.length, itemId);
    }
  }

  function removeOptimisticCommandForMessage(messageId: string): void {
    for (const prompt of disconnectedPrompts.values()) {
      if (prompt.userMessageId === messageId) disconnectedPrompts.delete(prompt.commandId);
    }
    let matchingCmdIds: string[] | null = null;
    for (const cmdId of Object.keys(state.pendingCommands)) {
      const entry = state.pendingCommands[cmdId];
      if (entry?.userMessageId === messageId) {
        if (!matchingCmdIds) {
          matchingCmdIds = [];
        }
        matchingCmdIds.push(entry.commandId);
      }
    }
    if (!matchingCmdIds) {
      return;
    }
    const idsToDelete = matchingCmdIds;
    setState(
      "pendingCommands",
      produce((draft) => {
        for (const cmdId of idsToDelete) {
          delete draft[cmdId];
        }
      }),
    );
    // message.started が先に届くと、後続の ack では pending がもう存在しない。
    for (const id of idsToDelete) callbacks.onCommandSettled?.(id, true);
  }

  const diffInvalidationListeners = new Set<(threadId: string) => void>();
  function subscribeDiffInvalidation(listener: (threadId: string) => void) {
    diffInvalidationListeners.add(listener);
    return () => diffInvalidationListeners.delete(listener);
  }

  function invalidateRepositoryDiffs(
    projectId: string,
    repositories: readonly ProjectRepository[],
    threads: Readonly<Record<string, Thread>>,
  ): void {
    if (
      !state.scopedDiff &&
      !state.scopedDiffStatus &&
      Object.keys(state.diffs).length === 0 &&
      Object.keys(state.diffLoading).length === 0 &&
      Object.keys(state.diffError).length === 0
    ) {
      return;
    }
    let previousPrimary: string | undefined;
    for (const id in state.repositories) {
      if (!Object.hasOwn(state.repositories, id)) continue;
      const repo = state.repositories[id];
      if (repo && repo.projectId === projectId && repo.isPrimary) {
        previousPrimary = repo.id;
        break;
      }
    }
    let primary: string | undefined;
    const connected = new Set<string>();
    for (let i = 0; i < repositories.length; i += 1) {
      const repo = repositories[i];
      if (!repo || repo.projectId !== projectId) continue;
      connected.add(repo.id);
      if (repo.isPrimary) primary = repo.id;
    }
    const toInvalidate: string[] = [];
    for (const id in threads) {
      if (!Object.hasOwn(threads, id)) continue;
      const thread = threads[id];
      if (!thread || thread.projectId !== projectId) continue;
      const target = thread.role === "coordinator" ? primary : thread.repoId;
      const cached = state.diffs[thread.id];
      const scoped = state.scopedDiff?.threadId === thread.id ? state.scopedDiff : null;
      const changed =
        (thread.role === "coordinator"
          ? primary !== previousPrimary
          : state.threads[id]?.repoId !== target) ||
        (target && !connected.has(target)) ||
        (cached && cached.repoId !== target) ||
        (scoped && scoped.repoId !== target);
      if (!changed) continue;
      if (scoped) setState("scopedDiff", null);
      if (state.scopedDiffStatus?.threadId === thread.id) setState("scopedDiffStatus", null);
      for (const listener of diffInvalidationListeners) listener(thread.id);
      if (
        cached !== undefined ||
        state.diffLoading[thread.id] ||
        (state.diffError[thread.id] !== null && state.diffError[thread.id] !== undefined)
      ) {
        toInvalidate.push(thread.id);
      }
    }
    if (toInvalidate.length === 0) return;
    for (const tid of toInvalidate) {
      diffAccessOrder.delete(tid);
    }
    setState(
      "diffs",
      produce((draft) => {
        for (const tid of toInvalidate) {
          delete draft[tid];
        }
      }),
    );
    for (const tid of toInvalidate) {
      if (state.diffLoading[tid]) setState("diffLoading", tid, false);
      if (state.diffError[tid] !== null && state.diffError[tid] !== undefined) {
        setState("diffError", tid, null);
      }
    }
  }

  function touchDiffAccess(threadId: string): void {
    diffAccessOrder.delete(threadId);
    diffAccessOrder.add(threadId);
  }

  function pruneDiffCache(protectedThreadId?: string): void {
    const maxCachedDiffs = isMobileShell() ? MOBILE_MAX_CACHED_DIFFS : MAX_CACHED_DIFFS;
    if (diffAccessOrder.size <= maxCachedDiffs) {
      return;
    }
    const protectedIds = new Set<string>();
    if (protectedThreadId) {
      protectedIds.add(protectedThreadId);
    }
    if (state.selectedThreadId) {
      protectedIds.add(state.selectedThreadId);
    }
    if (pinnedDiffThreadId) {
      protectedIds.add(pinnedDiffThreadId);
    }
    const selectedArena = state.selectedArenaId ? state.arenas[state.selectedArenaId] : undefined;
    if (selectedArena) {
      for (const wid of selectedArena.workerThreadIds) {
        protectedIds.add(wid);
      }
    }
    for (const arena of Object.values(state.arenas)) {
      if (arena.status === "running") {
        for (const wid of arena.workerThreadIds) {
          protectedIds.add(wid);
        }
      }
    }
    const toEvict: string[] = [];
    let remaining = diffAccessOrder.size;
    for (const candidate of diffAccessOrder) {
      if (remaining <= maxCachedDiffs) {
        break;
      }
      if (protectedIds.has(candidate)) {
        continue;
      }
      toEvict.push(candidate);
      remaining -= 1;
    }
    if (toEvict.length === 0) {
      return;
    }
    for (const id of toEvict) {
      diffAccessOrder.delete(id);
    }
    setState(
      "diffs",
      produce((draft) => {
        for (const id of toEvict) {
          delete draft[id];
        }
      }),
    );
  }

  function evictForeignProjectDiffs(nextThreads: Readonly<Record<string, Thread>>): void {
    const staleDiffIds: string[] = [];
    for (const id in state.diffs) {
      if (Object.hasOwn(state.diffs, id) && !Object.hasOwn(nextThreads, id)) {
        staleDiffIds.push(id);
      }
    }
    const staleLoadingIds: string[] = [];
    for (const id in state.diffLoading) {
      if (Object.hasOwn(state.diffLoading, id) && !Object.hasOwn(nextThreads, id)) {
        staleLoadingIds.push(id);
      }
    }
    const staleErrorIds: string[] = [];
    for (const id in state.diffError) {
      if (Object.hasOwn(state.diffError, id) && !Object.hasOwn(nextThreads, id)) {
        staleErrorIds.push(id);
      }
    }
    const staleReceivedCountIds: string[] = [];
    for (const id in state.diffReceivedCount) {
      if (Object.hasOwn(state.diffReceivedCount, id) && !Object.hasOwn(nextThreads, id)) {
        staleReceivedCountIds.push(id);
      }
    }
    const staleInboxIds: string[] = [];
    for (const id in state.inboxPendingByThread) {
      if (Object.hasOwn(state.inboxPendingByThread, id) && !Object.hasOwn(nextThreads, id)) {
        staleInboxIds.push(id);
      }
    }
    if (staleDiffIds.length > 0) {
      for (const id of staleDiffIds) {
        diffAccessOrder.delete(id);
      }
      setState(
        "diffs",
        produce((draft) => {
          for (const id of staleDiffIds) {
            delete draft[id];
          }
        }),
      );
    }
    if (staleLoadingIds.length > 0) {
      setState(
        "diffLoading",
        produce((draft) => {
          for (const id of staleLoadingIds) {
            delete draft[id];
          }
        }),
      );
    }
    if (staleErrorIds.length > 0) {
      setState(
        "diffError",
        produce((draft) => {
          for (const id of staleErrorIds) {
            delete draft[id];
          }
        }),
      );
    }
    if (staleReceivedCountIds.length > 0) {
      setState(
        "diffReceivedCount",
        produce((draft) => {
          for (const id of staleReceivedCountIds) {
            delete draft[id];
          }
        }),
      );
    }
    if (staleInboxIds.length > 0) {
      setState(
        "inboxPendingByThread",
        produce((draft) => {
          for (const id of staleInboxIds) {
            delete draft[id];
          }
        }),
      );
    }
  }

  function applyOp(op: ProjectionOp): void {
    switch (op.op) {
      case "message.started": {
        confirmedMessageIds.add(op.item.id);
        const existing = state.items[op.item.id];
        if (existing && existing.kind === "message") {
          // Atomic merge with optimistic client ULID user message (zero duplicate / zero flicker)
          if (op.item.attachments && !existing.attachments)
            setMessageField(op.item.id, "attachments", op.item.attachments);
          if (existing.turnId !== op.item.turnId) {
            setMessageField(op.item.id, "turnId", op.item.turnId);
          }
          if (existing.status !== op.item.status) {
            setMessageField(op.item.id, "status", op.item.status);
          }
          if (existing.text !== op.item.text) {
            setMessageField(op.item.id, "text", op.item.text);
          }
          if (op.item.ordinal !== undefined && existing.ordinal !== op.item.ordinal) {
            setMessageField(op.item.id, "ordinal", op.item.ordinal);
          }
          if (op.item.createdAt !== undefined && existing.createdAt !== op.item.createdAt) {
            setMessageField(op.item.id, "createdAt", op.item.createdAt);
          }
        } else {
          setState("items", op.item.id, { ...op.item });
        }
        ensureTimelineContains(op.item.threadId, op.item.id);
        bumpTimelineVersion();
        removeOptimisticCommandForMessage(op.item.id);
        break;
      }

      case "message.modelUpdated": {
        const existing = state.items[op.id];
        if (existing?.kind === "message" && existing.model !== op.model)
          setMessageField(op.id, "model", op.model);
        break;
      }
      case "message.completed": {
        confirmedMessageIds.add(op.id);
        const existing = state.items[op.id];
        if (existing?.kind !== "message") {
          if (env.isForeground?.() !== false) callbacks.requestBody(op.id);
          break;
        }
        const lengthMatches = existing.text.length === op.len;
        setIncompleteBody(op.id, lengthMatches ? null : op.len);
        if (op.model !== undefined && existing.model !== op.model)
          setMessageField(op.id, "model", op.model);
        // Zero-flicker invariant: NEVER touch `text` when length matches; only flip `status`.
        if (existing.status !== "complete") {
          setMessageField(op.id, "status", "complete");
          bumpTimelineVersion();
        }
        if (lengthMatches) {
          clearStaleBodyMessage(op.id, existing.threadId);
        } else if (isThreadCurrentlyViewed(existing.threadId)) {
          clearStaleBodyMessage(op.id, existing.threadId);
          callbacks.requestBody(op.id);
        } else {
          recordStaleBodyMessage(existing.threadId, op.id);
        }
        break;
      }

      case "message.interrupted": {
        confirmedMessageIds.add(op.id);
        const existing = state.items[op.id];
        if (existing && existing.kind === "message") {
          if (existing.text !== op.text) {
            setMessageField(op.id, "text", op.text);
          }
          if (existing.status !== "interrupted") {
            setMessageField(op.id, "status", "interrupted");
            bumpTimelineVersion();
          }
        }
        break;
      }

      case "btw.spawned":
      case "btw.updated": {
        setState("items", op.chip.id, { ...op.chip });
        ensureTimelineContains(op.chip.threadId, op.chip.id);
        bumpTimelineVersion();
        break;
      }

      case "repositories.changed": {
        setState("spaceRepositorySummaries", [
          ...state.spaceRepositorySummaries.filter((r) => r.projectId !== op.projectId),
          ...op.repositories.map(({ id, projectId, kind }) => ({
            id,
            projectId,
            kind: kind ?? "git",
          })),
        ]);
        invalidateRepositoryDiffs(op.projectId, op.repositories, state.threads);
        setState(
          "repositories",
          produce((draft) => {
            for (const repo of Object.values(draft)) {
              if (repo.projectId === op.projectId) delete draft[repo.id];
            }
            for (const repo of op.repositories) draft[repo.id] = { ...repo };
          }),
        );
        break;
      }
      case "repoGroups.changed":
        applyGroups(op);
        break;
      case "project.upserted": {
        setState("projects", op.project.id, reconcile(cloneProject(op.project), { merge: false }));
        if (op.repository) {
          setState("repositories", op.repository.id, { ...op.repository });
        }
        if (state.projectId === "") {
          setState("projectId", op.project.id);
        }
        break;
      }

      case "thread.upserted": {
        const cloned = cloneThread(op.thread);
        const reserved = cloned.queuedPrompt?.userMessageId;
        // 予約の確定は発話の確定ではない。通常送信と競合した楽観表示だけを取り除く。
        if (reserved && state.items[reserved] && !confirmedMessageIds.has(reserved)) {
          timelineSetsByThread.get(cloned.id)?.delete(reserved);
          setState("timeline", cloned.id, (list) => list?.filter((id) => id !== reserved) ?? []);
          setState(
            "items",
            produce((draft) => {
              delete draft[reserved];
            }),
          );
          bumpTimelineVersion();
        }
        setState("threads", op.thread.id, cloned);
        if (op.thread.conflictDetails !== undefined) {
          setState("conflicts", op.thread.id, cloneConflictList(op.thread.conflictDetails));
        }
        if (!state.timeline[op.thread.id]) {
          setState("timeline", op.thread.id, []);
        }
        if (
          !state.composingChat &&
          state.selectedThreadId === null &&
          (state.projectId === "" || op.thread.projectId === state.projectId)
        ) {
          setSelectedThread(op.thread.id);
        }
        if (op.thread.status !== "archived" && op.thread.library?.status !== "archived") {
          hydratedArchivedThreadOrder.delete(op.thread.id);
        }
        syncActiveThreadSummary(op.thread.id);
        break;
      }

      case "turn.upserted": {
        const inserted = !state.turns[op.turn.id];
        setState("turns", op.turn.id, { ...op.turn });
        const existingId = state.latestTurnIdByThread[op.turn.threadId];
        const existingTurn = existingId ? state.turns[existingId] : undefined;
        if (newerTurn(op.turn, existingTurn, inserted)) {
          if (existingId !== op.turn.id) {
            setState("latestTurnIdByThread", op.turn.threadId, op.turn.id);
          }
        }
        syncActiveThreadSummary(op.turn.threadId);
        break;
      }

      case "htmlArtifact.presented": {
        setState("items", op.item.id, { ...op.item });
        ensureTimelineContains(op.item.threadId, op.item.id);
        if (op.item.kind === "interactive") syncActiveThreadSummary(op.item.threadId, op.item);
        bumpTimelineVersion();
        break;
      }

      case "toolCall.upserted": {
        setState("items", op.item.id, {
          ...op.item,
          failureAttribution: op.item.failureAttribution ?? null,
          outputSummary: op.item.outputSummary ?? null,
        });
        ensureTimelineContains(op.item.threadId, op.item.id);
        bumpTimelineVersion();
        break;
      }

      case "privilegedCommand.upserted": {
        const next = { ...op.command };
        setState("privilegedCommands", next.operationId, reconcile(next, { merge: true }));
        syncActiveThreadSummary(next.threadId);
        scheduleCircuitCooldownTick(state.engineCircuits);
        break;
      }
      case "permission.upserted": {
        setState("permissions", op.permission.id, { ...op.permission });
        syncActiveThreadSummary(op.permission.threadId);
        scheduleCircuitCooldownTick(state.engineCircuits);
        break;
      }

      case "elicitation.upserted": {
        setState("elicitations", op.elicitation.id, cloneElicitation(op.elicitation));
        syncActiveThreadSummary(op.elicitation.threadId);
        scheduleCircuitCooldownTick(state.engineCircuits, state.elicitations);
        break;
      }

      case "safeMode.changed": {
        const nextSafeMode: SafeModeState =
          op.reason !== undefined
            ? { active: op.active, reason: op.reason }
            : { active: op.active };
        setState("safeMode", nextSafeMode);
        break;
      }

      case "worktree.created": {
        setState("worktrees", op.worktree.threadId, { ...op.worktree });
        syncActiveThreadSummary(op.worktree.threadId);
        break;
      }

      case "worktree.removed": {
        setState(
          "worktrees",
          produce((draft) => {
            delete draft[op.threadId];
          }),
        );
        syncActiveThreadSummary(op.threadId);
        break;
      }

      case "conflicts.updated": {
        const clonedConflicts = cloneConflictList(op.conflicts);
        setState("conflicts", op.threadId, clonedConflicts);
        const existingThread = state.threads[op.threadId];
        if (existingThread) {
          const conflictIds = Array.from(
            new Set(clonedConflicts.map((entry) => entry.conflictingThreadId)),
          );
          setState("threads", op.threadId, {
            ...existingThread,
            conflictThreadIds: conflictIds,
            conflictDetails: clonedConflicts,
          });
        }
        syncActiveThreadSummary(op.threadId);
        break;
      }

      case "pr.created": {
        const existingList = state.prs[op.pr.threadId] ?? [];
        const withoutDup = existingList.filter((entry) => entry.prUrl !== op.pr.prUrl);
        setState("prs", op.pr.threadId, [...withoutDup, { ...op.pr }]);
        break;
      }

      case "task.upserted": {
        setState("tasks", op.task.id, { ...op.task });
        break;
      }

      case "context.curationProposalUpserted":
      case "context.curated": {
        const next =
          op.op === "context.curated"
            ? projectContextCuration(state.sharedContext, op.change.proposal, op.change)
            : projectContextCuration(state.sharedContext, op.proposal);
        setState("sharedContext", cloneSharedContextState(next));
        break;
      }
      case "context.docUpdated": {
        setState("sharedContext", "lastRewriteVersion", op.overallVersion);
        const clonedDoc = cloneSharedContextDoc(op.doc);
        setState("sharedContext", "docs", op.doc.docName, clonedDoc);
        setState("sharedContext", "overallVersion", op.overallVersion);
        break;
      }

      case "context.entryAppended": {
        const clonedEntry: SharedContextEntry = { ...op.entry };
        const existingIndex = state.sharedContext.entries.findIndex(
          (entry) => entry.id === clonedEntry.id,
        );
        if (existingIndex >= 0) {
          setState("sharedContext", "entries", existingIndex, clonedEntry);
        } else {
          setState("sharedContext", "entries", state.sharedContext.entries.length, clonedEntry);
        }
        const existingDoc = state.sharedContext.docs[op.entry.docName];
        const nextDoc: SharedContextDoc = existingDoc
          ? {
              ...cloneSharedContextDoc(existingDoc),
              version: op.docVersion,
              updatedAt: op.entry.createdAt,
            }
          : {
              projectId: op.entry.projectId,
              docName: op.entry.docName,
              version: op.docVersion,
              sections: [],
              updatedAt: op.entry.createdAt,
            };
        setState("sharedContext", "docs", op.entry.docName, nextDoc);
        setState("sharedContext", "overallVersion", op.overallVersion);
        break;
      }

      case "context.proposalUpserted": {
        const clonedProposal: SharedContextProposal = { ...op.proposal };
        const existingIndex = state.sharedContext.proposals.findIndex(
          (proposal) => proposal.id === clonedProposal.id,
        );
        if (existingIndex >= 0) {
          setState("sharedContext", "proposals", existingIndex, clonedProposal);
        } else {
          setState(
            "sharedContext",
            "proposals",
            state.sharedContext.proposals.length,
            clonedProposal,
          );
        }
        break;
      }

      case "inbox.summaryUpdated": {
        setState("inboxPendingByThread", op.threadId, op.pendingCount);
        setState("inboxPendingCount", op.pendingCount);
        break;
      }

      case "autonomous.changed": {
        setState("autonomousPaused", op.paused);
        setState("autonomousTurnsSinceUser", op.consecutiveTurns);
        setState("autonomousPauseReason", op.paused ? (op.reason ?? null) : null);
        break;
      }

      case "coordinator.violationRecorded": {
        const clonedViolation = cloneCoordinatorViolation(op.violation);
        const filtered = state.coordinatorViolations.filter(
          (entry) => entry.id !== clonedViolation.id,
        );
        const next = [...filtered, clonedViolation].slice(-MAX_RETAINED_VIOLATIONS);
        setState("coordinatorViolations", next);
        break;
      }

      case "arena.upserted": {
        const { id, projectId, status, workerThreadIds, library } = op.arena;
        const arenas = state.spaceArenaSummaries.filter((a) => a.id !== id);
        if (
          (status === "running" || status === "ready") &&
          (!library || library.status === "active")
        )
          arenas.push({ id, projectId, status, candidateThreadIds: [...workerThreadIds] });
        setState("spaceArenaSummaries", arenas);
        setState("arenas", op.arena.id, cloneArenaGroup(op.arena));
        break;
      }

      case "circuit.updated": {
        setState("engineCircuits", op.circuit.engine, { ...op.circuit });
        scheduleCircuitCooldownTick(state.engineCircuits);
        break;
      }

      case "failover.upserted": {
        setState("failoverSuggestions", op.suggestion.id, { ...op.suggestion });
        break;
      }

      case "workRequest.upserted": {
        const request = op.workRequest;
        if (request.projectId === state.loadedProjectId)
          setState("workRequests", request.id, reconcile({ ...request }));
        break;
      }

      case "subscription.upserted": {
        setState("subscriptions", op.subscription.id, cloneSubscriptionRecord(op.subscription));
        break;
      }

      case "subscription.removed": {
        setState(
          "subscriptions",
          produce((draft) => {
            delete draft[op.subscriptionId];
          }),
        );
        break;
      }

      case "verificationSpec.upserted": {
        setState("verificationSpecs", op.spec.repoId, cloneVerificationSpec(op.spec));
        break;
      }

      case "verificationRun.upserted": {
        setState("verificationRuns", op.run.id, cloneVerificationRun(op.run));
        break;
      }

      case "reviewVerdict.recorded": {
        setState("reviewVerdicts", op.verdict.id, cloneReviewVerdict(op.verdict));
        break;
      }

      case "decision.upserted": {
        setState("decisions", op.decision.id, cloneDecision(op.decision));
        break;
      }

      case "plan.upserted": {
        setState("executionPlans", op.plan.id, cloneExecutionPlan(op.plan));
        setState("executionPlanNodes", op.plan.id, op.nodes.map(cloneExecutionPlanNode));
        break;
      }

      case "integrationTrain.upserted": {
        setState("integrationTrains", op.train.id, cloneIntegrationTrain(op.train));
        break;
      }

      case "workspaceVerificationRun.upserted": {
        setState("workspaceVerificationRuns", op.run.id, cloneWorkspaceVerificationRun(op.run));
        break;
      }

      case "mediaArtifact.recorded": {
        setState(
          "mediaArtifacts",
          produce((draft) => {
            for (const artifact of op.artifacts) {
              draft[artifact.id] = cloneMediaArtifact(artifact);
            }
          }),
        );
        break;
      }

      case "mediaArtifact.evicted": {
        setState(
          "mediaArtifacts",
          produce((draft) => {
            for (const id of op.artifactIds) {
              const existing = draft[id];
              if (existing) {
                draft[id] = { ...existing, availability: "evicted" };
              }
            }
          }),
        );
        break;
      }
    }
  }

  function upsertPairedDevice(device: PairedDeviceRecord): void {
    setState("pairedDevices", device.id, { ...device });
  }

  function onSystemEvent(event: SystemEvent): void {
    switch (event.type) {
      case "DeviceTokenIssued":
        upsertPairedDevice(event.device);
        if (
          event.consumedTicketId !== undefined &&
          state.issuedPairingTicket?.ticketId === event.consumedTicketId
        ) {
          setState("issuedPairingTicket", null);
        }
        break;
      case "DeviceTokenRevoked":
        upsertPairedDevice(event.device);
        break;
      case "TailscaleStatusUpdated":
        setState("tailscaleStatus", reconcile({ ...event.status }, { merge: false }));
        break;
      case "DaemonDrainChanged":
        setState(
          "daemonStatus",
          event.status ? reconcile(sanitizeDaemonStatus(event.status), { merge: false }) : null,
        );
        break;
      case "CompanionTransportStatusUpdated":
        setState(
          "companionStatus",
          reconcile(cloneCompanionStatus(event.status), { merge: false }),
        );
        break;
      case "CompanionRoutesUpdated":
        if (state.companionStatus && state.companionStatus.hostId === event.hostId) {
          setState(
            "companionStatus",
            reconcile(
              {
                ...cloneCompanionStatus(state.companionStatus),
                activeRoutes: event.routes.map((route) => ({ ...route })),
              },
              { merge: false },
            ),
          );
        }
        break;
      case "LiveWorkspaceManifestUpdated":
        setState("liveManifestSha256ByThread", event.threadId, event.manifestSha256);
        break;
      case "EngineUsageUpdated":
        setState("engineUsage", reconcile(event.usage, { merge: false }));
        break;
    }
  }

  function onDeviceTokenIssued(frame: Extract<ServerFrame, { t: "device.tokenIssued" }>): void {
    batch(() => {
      upsertPairedDevice(frame.issued.device);
      setState(
        "issuedDeviceToken",
        reconcile(
          { device: { ...frame.issued.device }, token: frame.issued.token },
          { merge: false },
        ),
      );
    });
  }

  function dismissIssuedToken(): void {
    setState("issuedDeviceToken", null);
  }

  function onMobilePairingTicketIssued(
    frame: Extract<ServerFrame, { t: "mobile.pairingTicketIssued" }>,
  ): void {
    setState(
      "issuedPairingTicket",
      reconcile(
        {
          ...frame.qrPayload,
          routes: frame.qrPayload.routes.map((route) => ({ ...route })),
        },
        { merge: false },
      ),
    );
  }

  function dismissPairingTicket(): void {
    setState("issuedPairingTicket", null);
  }

  /** Single source of truth for UI gating: `isCommandAllowedForAuthContext` from contracts. */
  function isCommandAllowed(commandType: ClientCommandType): boolean {
    return isCommandAllowedForAuthContext(commandType, state.authContext);
  }

  function applyGroups(frame: GroupProjection, auth = state.authContext, reset = false) {
    const limited = auth.mode === "remote" && auth.scope !== "full";
    const patch = frame.groupPatch === true;
    if (reset || frame.repoGroups) {
      const groups = Object.fromEntries(
        Object.entries(frame.repoGroups ?? {}).flatMap(([key, g]) => {
          if (limited && "library" in g && g.library && g.library.status !== "active") return [];
          return [[key, limited ? { id: g.id, name: g.name } : g]];
        }),
      );
      setState("repoGroups", reconcile(patch ? { ...state.repoGroups, ...groups } : groups));
    }
    if (reset || frame.groupClosedCounts)
      setState("groupClosedCounts", reconcile(limited ? {} : { ...frame.groupClosedCounts }));
    if (reset || frame.repoGroupRepositories) {
      const retained = patch
        ? Object.entries(state.repoGroupRepositories).filter(
            ([, r]) => !Object.hasOwn(frame.repoGroups ?? {}, r.repoGroupId),
          )
        : [];
      setState(
        "repoGroupRepositories",
        reconcile(
          limited ? {} : { ...Object.fromEntries(retained), ...frame.repoGroupRepositories },
        ),
      );
    }
    if (reset || frame.projectIntakes || frame.removedIntakeIds) {
      const cards = patch ? { ...state.projectIntakes } : {};
      const removed = new Set(frame.removedIntakeIds);
      if (removed.size)
        for (const [key, card] of Object.entries(cards))
          if (removed.has(card.id)) delete cards[key];
      if (!limited)
        for (const card of Object.values(frame.projectIntakes ?? {}))
          cards[JSON.stringify([card.dispatchId, card.projectId])] = card;
      setState("projectIntakes", reconcile(limited ? {} : cards));
    }
  }

  function onSnapshot(frame: Extract<ServerFrame, { t: "snapshot" }>): { readonly reset: boolean } {
    clearHiddenBuffer();

    const snap: WorkspaceProjectionSnapshot = frame.state;
    const sameEpoch = state.epoch !== null && state.epoch === frame.epoch;
    const isEpochReset = state.epoch !== null && state.epoch !== frame.epoch;
    const previousLoadedProjectId = state.loadedProjectId;

    const nextProjects = cloneProjectsRecord(snap.projects);
    const nextRepositories = cloneRecordValues(snap.repositories);
    const nextThreads = cloneThreads(snap.threads);
    const nextTurns = cloneRecordValues(snap.turns);
    const nextLatestTurnIdByThread: Record<string, string> = {};
    for (const turn of Object.values(nextTurns)) {
      const prevId = nextLatestTurnIdByThread[turn.threadId];
      const prevTurn = prevId ? nextTurns[prevId] : undefined;
      const tieBreak = snap.latestTurnTieBreaks?.[turn.threadId];
      if (newerTurn(turn, prevTurn, !tieBreak || tieBreak === turn.id)) {
        nextLatestTurnIdByThread[turn.threadId] = turn.id;
      }
    }
    const nextPrivileged: Record<string, PrivilegedCommandSummary> = {};
    if (snap.privilegedCommands) {
      for (const command of Object.values(state.privilegedCommands)) {
        if (isPrivilegedTerminal(command)) nextPrivileged[command.operationId] = { ...command };
      }
      for (const command of snap.privilegedCommands)
        nextPrivileged[command.operationId] = { ...command };
    }
    const nextPermissions = cloneRecordValues(snap.permissions);
    const nextElicitations = cloneElicitationsRecord(snap.elicitations);
    const nextTimeline = cloneTimeline(snap.timeline);
    const nextTimelinePagination: Record<string, ThreadTimelinePagination> = {};
    const olderUserMsgIdsByThread = new Map<string, ReadonlySet<string>>();
    if (snap.timelinePagination) {
      for (const [tid, meta] of Object.entries(snap.timelinePagination)) {
        nextTimelinePagination[tid] = {
          hasMore: meta.hasMore,
          oldestOrdinal: meta.oldestOrdinal,
          ...(meta.totalItems !== undefined ? { totalItems: meta.totalItems } : {}),
          ...(meta.olderUserMessageIds !== undefined
            ? { olderUserMessageIds: [...meta.olderUserMessageIds] }
            : {}),
          ...(meta.hasMoreUserMessages !== undefined
            ? { hasMoreUserMessages: meta.hasMoreUserMessages }
            : {}),
        };
        if (meta.olderUserMessageIds && meta.olderUserMessageIds.length > 0) {
          olderUserMsgIdsByThread.set(tid, new Set(meta.olderUserMessageIds));
        }
      }
    }
    const nextOmittedHistoryThreads: Record<string, boolean> = {};
    if (snap.omittedHistoryThreadIds) {
      for (const tid of snap.omittedHistoryThreadIds) {
        nextOmittedHistoryThreads[tid] = true;
      }
    }
    const nextItems: Record<string, TimelineItem> = {};
    for (const [id, item] of Object.entries(snap.items)) {
      nextItems[id] =
        item.kind === "toolCall"
          ? {
              ...item,
              failureAttribution: item.failureAttribution ?? null,
              outputSummary: item.outputSummary ?? null,
            }
          : { ...item };
    }
    const nextWorktrees = snap.worktrees ? cloneRecordValues(snap.worktrees) : {};
    const nextConflicts = cloneConflictsRecord(snap.conflicts);
    // Ensure thread-embedded conflictDetails are also indexed in state.conflicts if top-level omitted
    for (const thread of Object.values(nextThreads)) {
      if (thread.conflictDetails && !nextConflicts[thread.id]) {
        nextConflicts[thread.id] = cloneConflictList(thread.conflictDetails);
      }
    }
    const nextPrs = clonePrsRecord(snap.prs);
    const nextTasks = snap.tasks ? cloneRecordValues(snap.tasks) : {};
    const nextSharedContext = cloneSharedContextState(snap.sharedContext);
    const nextInboxPendingCount = snap.inboxPendingCount ?? 0;
    const nextAutonomousPaused = snap.autonomousPaused ?? false;
    const nextAutonomousTurnsSinceUser = snap.autonomousTurnsSinceUser ?? 0;
    const nextArenas = cloneArenasRecord(snap.arenas);
    const nextEngineCircuits = cloneEngineCircuits(snap.engineCircuits);
    const nextFailoverSuggestions = cloneFailoverSuggestions(snap.failoverSuggestions);
    // 整理後の一覧を古いサマリーで埋め戻さない。旧サーバーだけは差分を引き継ぐ。
    const nextThreadSummaries = cloneRecordValues<ProjectThreadSummary>(
      snap.threadSummaries ?? (snap.libraryItems ? {} : state.threadSummaries),
    );
    const pendingPermCountsByThread = new Map<string, number>();
    for (const perm of Object.values(nextPermissions)) {
      if (perm.status === "pending") {
        pendingPermCountsByThread.set(
          perm.threadId,
          (pendingPermCountsByThread.get(perm.threadId) ?? 0) + 1,
        );
      }
    }
    const pendingElicitCountsByThread = new Map<string, number>();
    for (const elicit of Object.values(nextElicitations)) {
      if (elicit.status === "pending") {
        pendingElicitCountsByThread.set(
          elicit.threadId,
          (pendingElicitCountsByThread.get(elicit.threadId) ?? 0) + 1,
        );
      }
    }
    const hasWorktreesSnapshot = snap.worktrees !== undefined;
    for (const thread of Object.values(nextThreads)) {
      nextThreadSummaries[thread.id] = buildThreadSummaryFromState(
        thread,
        pendingPermCountsByThread.get(thread.id) ?? 0,
        snap.threadSummaries?.[thread.id]?.pendingPrivilegedCount ??
          pendingPrivileged(thread.id, nextPrivileged),
        pendingElicitCountsByThread.get(thread.id) ?? 0,
        nextConflicts,
        nextWorktrees,
        nextThreadSummaries[thread.id],
        thread.status === "archived" || (thread.library && thread.library.status !== "active")
          ? []
          : (snap.threadSummaries?.[thread.id]?.pendingInteractive ??
              pendingInteractiveSurfaces(
                (nextTimeline[thread.id] ?? []).map((id) => nextItems[id]),
              )),
        hasWorktreesSnapshot,
        nextTurns[nextLatestTurnIdByThread[thread.id] ?? ""] ?? null,
      );
    }
    const nextSubscriptions = cloneSubscriptionsRecord(snap.subscriptions);
    const nextPairedDevices = snap.pairedDevices ? cloneRecordValues(snap.pairedDevices) : {};
    const nextVerificationSpecs = cloneVerificationSpecsRecord(snap.verificationSpecs);
    const nextVerificationRuns = cloneVerificationRunsRecord(snap.verificationRuns);
    const nextReviewVerdicts = cloneReviewVerdictsRecord(snap.reviewVerdicts);
    const nextDecisions = cloneDecisionsRecord(snap.decisions);
    const nextExecutionPlans = cloneExecutionPlansRecord(snap.executionPlans);
    const nextExecutionPlanNodes = cloneExecutionPlanNodesRecord(snap.executionPlanNodes);
    const nextIntegrationTrains = cloneIntegrationTrainsRecord(snap.integrationTrains);
    const nextWorkspaceVerificationRuns = cloneWorkspaceVerificationRunsRecord(
      snap.workspaceVerificationRuns,
    );
    const nextLiveManifestSha256ByThread: Record<string, string> = {
      ...(snap.liveManifestSha256ByThread ?? {}),
    };
    const nextMediaArtifacts = cloneMediaArtifactsRecord(snap.mediaArtifacts);
    const nextMediaDeliveryMode: MediaDeliveryMode = snap.mediaDeliveryMode ?? "direct_http";
    const nextTailscaleStatus = snap.tailscaleStatus ? { ...snap.tailscaleStatus } : null;
    const nextCompanionStatus = snap.companionStatus
      ? cloneCompanionStatus(snap.companionStatus)
      : null;
    const nextDaemonStatus = snap.daemonStatus ? sanitizeDaemonStatus(snap.daemonStatus) : null;
    const nextEngineUsage = snap.engineUsage ?? null;
    const nextAuthContext = cloneAuthContext(snap.authContext);
    const nextSafeMode: SafeModeState = snap.safeMode
      ? snap.safeMode.reason !== undefined
        ? { active: snap.safeMode.active, reason: snap.safeMode.reason }
        : { active: snap.safeMode.active }
      : { active: false };

    confirmedMessageIds.clear();
    for (const item of Object.values(nextItems)) {
      if (item.kind === "message") {
        confirmedMessageIds.add(item.id);
      }
    }
    for (const olderIds of olderUserMsgIdsByThread.values()) {
      for (const id of olderIds) {
        confirmedMessageIds.add(id);
      }
    }

    const checkUserMessageInSnapshot = (
      threadId: string,
      userMessageId: string | undefined,
      anchorUserMessageId?: string | null,
    ): "confirmed" | "indeterminate" | "missing" => {
      if (!userMessageId) return "confirmed";
      if (
        nextItems[userMessageId] ||
        nextThreads[threadId]?.queuedPrompt?.userMessageId === userMessageId
      )
        return "confirmed";
      const olderIds = olderUserMsgIdsByThread.get(threadId);
      if (olderIds?.has(userMessageId)) return "confirmed";
      const pagination = nextTimelinePagination[threadId];
      if (!pagination?.hasMore || !pagination.hasMoreUserMessages) {
        return "missing";
      }
      // Snapshot has >20 user messages below oldestOrdinal. If the pre-send anchor user message
      // is still visible in nextItems or olderUserMessageIds, fewer than 20 user messages arrived
      // after the anchor, so our prompt's absence proves it never reached the server.
      if (typeof anchorUserMessageId === "string") {
        if (nextItems[anchorUserMessageId] || olderIds?.has(anchorUserMessageId)) {
          return "missing";
        }
      }
      return "indeterminate";
    };

    let undeliveredPrompt: PendingCommandEntry | null = null;
    for (const prompt of disconnectedPrompts.values()) {
      const { projectId, threadId, userMessageId, anchorUserMessageId } = prompt;
      // 別プロジェクトのスナップショットでは到達を判定できないため、保留する。
      if (!threadId || (projectId && projectId !== snap.projectId)) continue;
      if (!nextThreads[threadId]) {
        if (projectId) disconnectedPrompts.delete(prompt.commandId);
      } else if (!nextOmittedHistoryThreads[threadId]) {
        disconnectedPrompts.delete(prompt.commandId);
        const confirmed =
          checkUserMessageInSnapshot(threadId, userMessageId, anchorUserMessageId) === "confirmed";
        if (!confirmed) undeliveredPrompt = prompt;
        callbacks.onCommandSettled?.(prompt.commandId, confirmed);
      }
    }

    const settledCommandIds: string[] = [];
    // If same epoch, retain any still-in-flight optimistic user messages not yet in snapshot
    if (sameEpoch) {
      for (const pending of Object.values(state.pendingCommands)) {
        const promptDelivery =
          pending.type === "SendPrompt" && pending.threadId && pending.userMessageId
            ? checkUserMessageInSnapshot(
                pending.threadId,
                pending.userMessageId,
                pending.anchorUserMessageId,
              )
            : "missing";
        if (
          (pending.type === "SendPrompt" &&
            (promptDelivery === "confirmed" ||
              (pending.threadId &&
                !nextThreads[pending.threadId] &&
                (!pending.projectId || pending.projectId === snap.projectId)))) ||
          (pending.type === "BeginDaemonDrain" &&
            nextDaemonStatus &&
            !canDaemonAcceptNewTurns(nextDaemonStatus.phase))
        ) {
          settledCommandIds.push(pending.commandId);
          if (pending.type === "SendPrompt")
            callbacks.onCommandSettled?.(pending.commandId, promptDelivery === "confirmed");
        }
        if (
          pending.userMessageId &&
          pending.threadId &&
          nextThreads[pending.threadId] &&
          promptDelivery !== "confirmed"
        ) {
          const existingItem = state.items[pending.userMessageId];
          if (existingItem && existingItem.kind === "message") {
            nextItems[pending.userMessageId] = { ...existingItem };
            const list = nextTimeline[pending.threadId] ?? [];
            if (!list.includes(pending.userMessageId)) {
              list.push(pending.userMessageId);
            }
            nextTimeline[pending.threadId] = list;
          }
        }
      }
    }

    // Rebuild membership index lazily per thread on first delta append.
    timelineSetsByThread.clear();
    staleBodyThreadByMessageId.clear();
    hydratedArchivedThreadOrder.clear();
    if (snap.omittedHistoryThreadIds && snap.omittedHistoryThreadIds.length > 0) {
      for (const thread of Object.values(nextThreads)) {
        if (
          (thread.status === "archived" || thread.library?.status === "archived") &&
          !nextOmittedHistoryThreads[thread.id] &&
          (nextTimeline[thread.id]?.length ?? 0) > 0
        ) {
          hydratedArchivedThreadOrder.add(thread.id);
        }
      }
    }

    let requestedThread: string | null = isEpochReset ? null : state.selectedThreadId;
    if (
      pendingThreadSelection !== null &&
      pendingThreadSelection.projectId === snap.projectId &&
      nextThreads[pendingThreadSelection.threadId]
    ) {
      requestedThread = pendingThreadSelection.threadId;
      pendingThreadSelection = null;
    } else if (!requestedThread || nextThreads[requestedThread]?.projectId !== snap.projectId) {
      const remembered = lastSelectedThreadByProject.get(snap.projectId) ?? null;
      if (remembered && nextThreads[remembered]?.projectId === snap.projectId) {
        requestedThread = remembered;
      }
    }
    // 他端末の初回送信・所属変更や再接続で書きかけのチャットを選択し直さない。
    const selected = state.selectedThreadId;
    const chatHidden =
      !!selected &&
      snap.libraryItems !== undefined &&
      state.loadedProjectId === snap.projectId &&
      state.threads[selected]?.role === "chat" &&
      !nextThreadSummaries[selected];
    const composing =
      (state.composingChat && state.projectId === snap.projectId) ||
      (frame.redirectedFrom ? !selected || !nextThreads[selected] : chatHidden);
    if (composing && (chatHidden || frame.redirectedFrom)) {
      pendingThreadSelection = null;
      lastSelectedThreadByProject.delete(state.projectId);
    }
    const nextSelectedThread = composing
      ? null
      : pickDefaultThreadId(snap.projectId, nextThreads, requestedThread);
    if (snap.projectId && nextSelectedThread) {
      rememberSelectedThreadForProject(snap.projectId, nextSelectedThread);
    }
    const nextSelectedArena =
      !isEpochReset &&
      state.selectedArenaId !== null &&
      nextArenas[state.selectedArenaId]?.projectId === snap.projectId
        ? state.selectedArenaId
        : null;

    batch(() => {
      setState("epoch", frame.epoch);
      if (state.spaceFolderLocksEpoch !== frame.epoch)
        setState({
          spaceFolderLocksEpoch: frame.epoch,
          spaceFolderLocksRevision: 0,
          spaceFolderLocksByRepoId: {},
        });
      setState("seq", frame.seq);
      setState("projectId", snap.projectId);
      setState("loadedProjectId", snap.projectId);
      setState("localProjectsPath", snap.localProjectsPath ?? null);
      setState("localChatsPath", snap.localChatsPath ?? null);

      // When epoch matches, use reconcile with merge: true to preserve stable references & zero flicker.
      // On initial empty hydration (no prior keys to delete), assign cloned records directly to
      // skip O(keys * fields) recursive diffing across fresh maps.
      const reconcileOpts = { merge: sameEpoch };
      type SnapshotRecordKey =
        | "projects"
        | "repositories"
        | "threads"
        | "threadSummaries"
        | "turns"
        | "latestTurnIdByThread"
        | "privilegedCommands"
        | "permissions"
        | "elicitations"
        | "timeline"
        | "items"
        | "timelinePagination"
        | "loadingTimelinePage"
        | "timelinePageError"
        | "omittedHistoryThreads"
        | "loadingThreadHistory"
        | "staleBodyMessagesByThread"
        | "incompleteBodyLengths"
        | "worktrees"
        | "conflicts"
        | "prs"
        | "tasks"
        | "arenas"
        | "engineCircuits"
        | "failoverSuggestions"
        | "workRequests"
        | "subscriptions"
        | "pairedDevices"
        | "verificationSpecs"
        | "verificationRuns"
        | "reviewVerdicts"
        | "decisions"
        | "executionPlans"
        | "executionPlanNodes"
        | "integrationTrains"
        | "workspaceVerificationRuns"
        | "liveManifestSha256ByThread"
        | "mediaArtifacts";
      const setRecord = setState as unknown as <K extends SnapshotRecordKey>(
        key: K,
        value: WorkspaceStoreState[K] | ReturnType<typeof reconcile>,
      ) => void;
      const applyRecord = <K extends SnapshotRecordKey>(
        key: K,
        nextRecord: WorkspaceStoreState[K],
      ) => {
        const current = state[key] as Record<string, unknown>;
        const nextObj = nextRecord as Record<string, unknown>;
        const currentEmpty = Object.keys(current).length === 0;
        if (currentEmpty && Object.keys(nextObj).length === 0) {
          return;
        }
        if (!sameEpoch && currentEmpty) {
          setRecord(key, nextRecord);
          return;
        }
        setRecord(key, reconcile(nextRecord, reconcileOpts));
      };

      applyRecord("projects", nextProjects);
      if (sameEpoch) {
        invalidateRepositoryDiffs(snap.projectId, Object.values(nextRepositories), nextThreads);
        if (previousLoadedProjectId !== null && previousLoadedProjectId !== snap.projectId) {
          evictForeignProjectDiffs(nextThreads);
        }
      }
      applyRecord("repositories", nextRepositories);
      applyRecord("threads", nextThreads);
      applyRecord("threadSummaries", nextThreadSummaries);
      replaceLibraryItems(snap.libraryItems ?? []);
      applyRecord("turns", nextTurns);
      applyRecord("latestTurnIdByThread", nextLatestTurnIdByThread);
      applyRecord("privilegedCommands", nextPrivileged);
      setState("privilegedCommandsSupported", snap.privilegedCommandsSupported === true);
      applyRecord("permissions", nextPermissions);
      applyRecord("elicitations", nextElicitations);
      applyRecord("timeline", nextTimeline);
      applyRecord("items", nextItems);
      applyRecord("timelinePagination", nextTimelinePagination);
      applyRecord("loadingTimelinePage", {});
      applyRecord("timelinePageError", {});
      applyRecord("omittedHistoryThreads", nextOmittedHistoryThreads);
      applyRecord("loadingThreadHistory", {});
      applyRecord("staleBodyMessagesByThread", {});
      applyRecord("incompleteBodyLengths", {});
      bumpTimelineVersion();
      applyRecord("worktrees", nextWorktrees);
      applyRecord("conflicts", nextConflicts);
      applyRecord("prs", nextPrs);
      applyRecord("tasks", nextTasks);
      setState("sharedContext", reconcile(nextSharedContext, reconcileOpts));
      setState("inboxPendingCount", nextInboxPendingCount);
      setState("autonomousPaused", nextAutonomousPaused);
      setState("autonomousTurnsSinceUser", nextAutonomousTurnsSinceUser);
      if (!nextAutonomousPaused) {
        setState("autonomousPauseReason", null);
      }
      applyRecord("arenas", nextArenas);
      applyRecord("engineCircuits", nextEngineCircuits);
      applyRecord("failoverSuggestions", nextFailoverSuggestions);
      setState("safeMode", reconcile(nextSafeMode, reconcileOpts));
      applyRecord(
        "workRequests",
        Object.fromEntries(
          Object.entries(snap.workRequests ?? {}).filter(([, r]) => r.projectId === snap.projectId),
        ),
      );
      applyRecord("subscriptions", nextSubscriptions);
      applyRecord("pairedDevices", nextPairedDevices);
      applyRecord("verificationSpecs", nextVerificationSpecs);
      applyRecord("verificationRuns", nextVerificationRuns);
      applyRecord("reviewVerdicts", nextReviewVerdicts);
      applyRecord("decisions", nextDecisions);
      applyRecord("executionPlans", nextExecutionPlans);
      applyRecord("executionPlanNodes", nextExecutionPlanNodes);
      applyRecord("integrationTrains", nextIntegrationTrains);
      applyRecord("workspaceVerificationRuns", nextWorkspaceVerificationRuns);
      applyRecord("liveManifestSha256ByThread", nextLiveManifestSha256ByThread);
      applyRecord("mediaArtifacts", nextMediaArtifacts);
      setState("mediaDeliveryMode", nextMediaDeliveryMode);
      if (nextTailscaleStatus) {
        setState("tailscaleStatus", reconcile(nextTailscaleStatus, { merge: false }));
      } else {
        setState("tailscaleStatus", null);
      }
      if (nextCompanionStatus) {
        setState("companionStatus", reconcile(nextCompanionStatus, { merge: false }));
      } else {
        setState("companionStatus", null);
      }
      if (nextDaemonStatus) {
        setState("daemonStatus", reconcile(nextDaemonStatus, { merge: false }));
      } else {
        setState("daemonStatus", null);
      }
      if (nextEngineUsage) {
        setState("engineUsage", reconcile(nextEngineUsage, { merge: false }));
      }
      applyGroups(snap, nextAuthContext, true);
      setState("authContext", reconcile(nextAuthContext, { merge: false }));
      if (nextAuthContext.mode === "remote") {
        // A raw device token or pairing ticket is only ever shown to the local issuer.
        setState("issuedDeviceToken", null);
        setState("issuedPairingTicket", null);
      }
      setState(
        "composingChat",
        composing || (snap.projectId === CHAT_SCOPE && !nextSelectedThread),
      );
      setState("mcpReadiness", reconcile({}));
      setState("selectedThreadId", nextSelectedThread);
      setState("selectedArenaId", nextSelectedArena);
      const target = pendingSurface ?? surfaceTarget();
      if (target) {
        pendingSurface = undefined;
        setSurfaceTarget(
          !nextSelectedArena &&
            target.projectId === snap.projectId &&
            target.threadId === nextSelectedThread
            ? target
            : undefined,
        );
      }

      if (isEpochReset) {
        setState("issuedPairingTicket", null);
        // 再接続直後に送信したチャット操作は、このスナップショットの後で応答を受け取る。
        setState(
          "pendingCommands",
          produce((draft) => {
            for (const entry of Object.values(draft)) {
              if (!isPendingChatCommand(entry)) delete draft[entry.commandId];
            }
          }),
        );
        diffAccessOrder.clear();
        clearScopedDiff();
        setState("diffs", reconcile({}, { merge: false }));
        setState("diffLoading", reconcile({}, { merge: false }));
        setState("diffError", reconcile({}, { merge: false }));
        setState("diffReceivedCount", reconcile({}, { merge: false }));
        setState("inboxPendingByThread", reconcile({}, { merge: false }));
        setState("coordinatorViolations", []);
        setState("lastError", null);
      }
      if (settledCommandIds.length > 0) {
        setState(
          "pendingCommands",
          produce((draft) => {
            for (const commandId of settledCommandIds) delete draft[commandId];
          }),
        );
      }
      if (undeliveredPrompt) {
        setState("lastError", {
          commandId: undeliveredPrompt.commandId,
          code: "CONNECTION_LOST",
          message: tr("Connection lost. Check the conversation before sending again."),
          timestamp: now(),
        });
      }
    });
    scheduleCircuitCooldownTick(nextEngineCircuits, nextElicitations);

    return { reset: isEpochReset };
  }

  function onDelta(frame: Extract<ServerFrame, { t: "delta" }>): OnDeltaResult {
    // Always flush any hidden-tab buffered stream text BEFORE applying durable ops
    // so message.completed checks against the true accumulated length.
    flushHiddenBuffer();

    if (frame.seq <= state.seq) {
      return { action: "duplicate" };
    }
    if (frame.prevSeq !== state.seq) {
      callbacks.resubscribe();
      return { action: "gap_resubscribe" };
    }

    batch(() => {
      for (const op of frame.ops) {
        applyOp(op);
      }
      setState("seq", frame.seq);
    });

    return { action: "applied", seq: frame.seq };
  }

  function onStream(frame: Extract<ServerFrame, { t: "stream" }>): OnStreamResult {
    const existing = state.items[frame.mid];
    if (existing?.kind !== "message" || existing.status !== "streaming") {
      return { action: "noop" };
    }

    if (isDocumentHidden()) {
      const buffered = hiddenStreamBuffer.get(frame.mid) ?? "";
      const effectiveLen = existing.text.length + buffered.length;
      if (frame.off > effectiveLen) {
        hiddenStreamBuffer.delete(frame.mid);
        callbacks.resubscribe();
        return { action: "resubscribe" };
      }
      const suffix = frame.text.slice(effectiveLen - frame.off);
      if (suffix.length === 0) {
        return { action: "noop" };
      }
      hiddenStreamBuffer.set(frame.mid, buffered + suffix);
      ensureRafFlushScheduled();
      return { action: "buffered", suffix };
    }

    // Flush any previously hidden buffer first so offsets stay contiguous
    if (hiddenStreamBuffer.size > 0) {
      flushHiddenBuffer();
    }

    const current = state.items[frame.mid];
    const message = current && current.kind === "message" ? current : undefined;
    const result = computeStreamAppend(message, frame.off, frame.text);

    if (result.action === "resubscribe") {
      callbacks.resubscribe();
      return result;
    }

    if (result.action === "append") {
      appendMessageText(frame.mid, result.suffix);
    }

    return result;
  }

  function onStreamReset(frame: Extract<ServerFrame, { t: "stream.reset" }>): void {
    hiddenStreamBuffer.delete(frame.mid);
    const existing = state.items[frame.mid];
    if (existing?.kind !== "message" || existing.status !== "streaming") {
      return;
    }
    if (existing.text !== frame.text) {
      setMessageField(frame.mid, "text", frame.text);
    }
  }

  function onBody(frame: Extract<ServerFrame, { t: "body" }>): void {
    hiddenStreamBuffer.delete(frame.mid);
    const existing = state.items[frame.mid];
    const fallbackThreadId = existing?.kind === "message" ? existing.threadId : undefined;
    batch(() => {
      clearStaleBodyMessage(frame.mid, fallbackThreadId);
      if (existing?.kind !== "message") {
        return;
      }
      // 完了時の長さと違う本文は確定とみなさず、ルールへの昇格を止めたままにする。
      if (frame.text.length === state.incompleteBodyLengths[frame.mid]) {
        setIncompleteBody(frame.mid, null);
      }
      if (existing.text !== frame.text) {
        setMessageField(frame.mid, "text", frame.text);
      }
    });
  }

  function onThreadHistory(frame: Extract<ServerFrame, { t: "threadHistory" }>): void {
    const tid = frame.threadId;
    const wasOmitted = Boolean(state.omittedHistoryThreads[tid]);
    const thread = state.threads[tid];
    const isArchivedThread =
      thread?.status === "archived" || thread?.library?.status === "archived";
    const hydratedItemIds = new Set(Object.keys(frame.items));
    batch(() => {
      setState(
        "items",
        produce((draft) => {
          for (const [id, rawItem] of Object.entries(frame.items)) {
            const existing = draft[id];
            // 同じメタデータの再送で keyed なカードを再生成しない。信頼度等が変われば差し替える。
            if (
              (existing?.kind === "htmlArtifact" ||
                existing?.kind === "interactive" ||
                existing?.kind === "html") &&
              rawItem.kind === existing.kind &&
              Object.keys(existing).length === Object.keys(rawItem).length &&
              Object.entries(rawItem).every(
                ([key, value]) => existing[key as keyof typeof rawItem] === value,
              )
            ) {
              continue;
            }
            if (
              existing?.kind === "message" &&
              rawItem.kind === "message" &&
              existing.status === "streaming" &&
              existing.text.length > rawItem.text.length
            ) {
              continue;
            }
            draft[id] =
              rawItem.kind === "toolCall"
                ? {
                    ...rawItem,
                    failureAttribution: rawItem.failureAttribution ?? null,
                    outputSummary: rawItem.outputSummary ?? null,
                  }
                : { ...rawItem };
            if (rawItem.kind === "message") {
              confirmedMessageIds.add(id);
            }
          }
        }),
      );
      const existingList = state.timeline[tid] ?? [];
      const mergedList: string[] = [...frame.timeline];
      const mergedSet = new Set(mergedList);
      for (const id of existingList) {
        if (!mergedSet.has(id)) {
          mergedSet.add(id);
          mergedList.push(id);
        }
      }
      timelineSetsByThread.set(tid, mergedSet);
      setState("timeline", tid, mergedList);
      setState(
        "omittedHistoryThreads",
        produce((draft) => {
          delete draft[tid];
        }),
      );
      setState(
        "loadingThreadHistory",
        produce((draft) => {
          delete draft[tid];
        }),
      );
      if (frame.turns && Object.keys(frame.turns).length > 0) {
        setState(
          "turns",
          produce((draft) => {
            for (const [turnId, turn] of Object.entries(frame.turns ?? {})) {
              if (!draft[turnId]) {
                draft[turnId] = { ...turn };
              }
            }
          }),
        );
        let latest: Turn | undefined;
        for (const turn of Object.values(frame.turns)) {
          if (turn.threadId === tid && newerTurn(turn, latest)) {
            latest = turn;
          }
        }
        if (latest) {
          const existingId = state.latestTurnIdByThread[tid];
          const existingTurn = existingId ? state.turns[existingId] : undefined;
          if (newerTurn(latest, existingTurn)) {
            if (existingId !== latest.id) {
              setState("latestTurnIdByThread", tid, latest.id);
            }
          }
        }
      }
      if (frame.elicitations && Object.keys(frame.elicitations).length > 0) {
        setState(
          "elicitations",
          produce((draft) => {
            for (const [id, elicit] of Object.entries(frame.elicitations ?? {})) {
              if (!draft[id]) {
                draft[id] = cloneElicitation(elicit);
              }
            }
          }),
        );
      }
      if (frame.permissions && Object.keys(frame.permissions).length > 0) {
        setState(
          "permissions",
          produce((draft) => {
            for (const [id, perm] of Object.entries(frame.permissions ?? {})) {
              if (!draft[id]) {
                draft[id] = { ...perm };
              }
            }
          }),
        );
      }
      if (frame.hasMore !== undefined) {
        setState("timelinePagination", tid, {
          hasMore: frame.hasMore,
          oldestOrdinal: frame.oldestOrdinal ?? null,
        });
      }
      setState(
        "loadingTimelinePage",
        produce((draft) => {
          delete draft[tid];
        }),
      );
      setState(
        "timelinePageError",
        produce((draft) => {
          delete draft[tid];
        }),
      );
      clearStaleBodyMessagesForThread(tid, hydratedItemIds);
      if (wasOmitted || isArchivedThread) {
        touchHydratedArchivedThread(tid);
        pruneHydratedArchivedThreads(tid);
      }
      bumpTimelineVersion();
    });
  }

  function prependTimelinePage(frame: Extract<ServerFrame, { t: "timelinePage" }>): void {
    const tid = frame.threadId;
    if (frame.error) {
      batch(() => {
        setState(
          "loadingTimelinePage",
          produce((draft) => {
            delete draft[tid];
          }),
        );
        setState("timelinePageError", tid, tr("Failed to load earlier history."));
      });
      return;
    }
    if (!state.threads[tid]) {
      return;
    }
    batch(() => {
      if (Object.keys(frame.turns).length > 0) {
        setState(
          "turns",
          produce((draft) => {
            for (const [turnId, turn] of Object.entries(frame.turns)) {
              if (!draft[turnId]) {
                draft[turnId] = { ...turn };
              }
            }
          }),
        );
        if (!state.latestTurnIdByThread[tid]) {
          let latest: Turn | undefined;
          for (const turn of Object.values(frame.turns)) {
            if (turn.threadId === tid && newerTurn(turn, latest)) {
              latest = turn;
            }
          }
          if (latest) {
            setState("latestTurnIdByThread", tid, latest.id);
          }
        }
      }

      if (frame.elicitations && Object.keys(frame.elicitations).length > 0) {
        setState(
          "elicitations",
          produce((draft) => {
            for (const [id, elicit] of Object.entries(frame.elicitations ?? {})) {
              if (!draft[id]) {
                draft[id] = cloneElicitation(elicit);
              }
            }
          }),
        );
      }
      if (frame.permissions && Object.keys(frame.permissions).length > 0) {
        setState(
          "permissions",
          produce((draft) => {
            for (const [id, perm] of Object.entries(frame.permissions ?? {})) {
              if (!draft[id]) {
                draft[id] = { ...perm };
              }
            }
          }),
        );
      }

      setState(
        "items",
        produce((draft) => {
          for (const [id, rawItem] of Object.entries(frame.items)) {
            if (draft[id]) {
              // Preserve existing item references and live streaming text (Zero-Flicker).
              continue;
            }
            draft[id] =
              rawItem.kind === "toolCall"
                ? {
                    ...rawItem,
                    failureAttribution: rawItem.failureAttribution ?? null,
                    outputSummary: rawItem.outputSummary ?? null,
                  }
                : { ...rawItem };
            if (rawItem.kind === "message") {
              confirmedMessageIds.add(id);
            }
          }
        }),
      );

      const existingList = state.timeline[tid] ?? [];
      const pageIds: string[] = [];
      const pageIdSet = new Set<string>();
      for (const id of frame.itemIds) {
        if (!pageIdSet.has(id)) {
          pageIdSet.add(id);
          pageIds.push(id);
        }
      }
      const minPageOrdinal = frame.oldestOrdinal;
      const leadingOlderExisting: string[] = [];
      const trailingExisting: string[] = [];
      for (const id of existingList) {
        if (pageIdSet.has(id)) {
          continue;
        }
        const item = state.items[id];
        const ord = item?.ordinal;
        if (minPageOrdinal !== null && ord !== undefined && ord < minPageOrdinal) {
          leadingOlderExisting.push(id);
        } else {
          trailingExisting.push(id);
        }
      }
      const mergedList = [...leadingOlderExisting, ...pageIds, ...trailingExisting];
      timelineSetsByThread.set(tid, new Set(mergedList));
      setState("timeline", tid, mergedList);

      const prevPagination = state.timelinePagination[tid];
      setState("timelinePagination", tid, {
        hasMore: frame.hasMore,
        oldestOrdinal:
          frame.oldestOrdinal !== null
            ? frame.oldestOrdinal
            : (prevPagination?.oldestOrdinal ?? null),
      });
      setState(
        "loadingTimelinePage",
        produce((draft) => {
          delete draft[tid];
        }),
      );
      setState(
        "timelinePageError",
        produce((draft) => {
          delete draft[tid];
        }),
      );
      bumpTimelineVersion();
    });
  }

  function markTimelinePageLoading(threadId: string, loading = true): void {
    batch(() => {
      setState(
        "loadingTimelinePage",
        produce((draft) => {
          if (loading) {
            draft[threadId] = true;
          } else {
            delete draft[threadId];
          }
        }),
      );
      if (loading) {
        setState(
          "timelinePageError",
          produce((draft) => {
            delete draft[threadId];
          }),
        );
      }
    });
  }

  function markTimelinePageError(threadId: string, message: string): void {
    batch(() => {
      setState(
        "loadingTimelinePage",
        produce((draft) => {
          delete draft[threadId];
        }),
      );
      setState("timelinePageError", threadId, message);
    });
  }

  function clearTimelinePageLoading(clearErrors = false): void {
    batch(() => {
      if (Object.keys(state.loadingTimelinePage).length > 0) {
        setState("loadingTimelinePage", reconcile({}, { merge: false }));
      }
      if (clearErrors && Object.keys(state.timelinePageError).length > 0) {
        setState("timelinePageError", reconcile({}, { merge: false }));
      }
    });
  }

  function markThreadHistoryLoading(threadId: string, loading = true): void {
    setState(
      "loadingThreadHistory",
      produce((draft) => {
        if (loading) {
          draft[threadId] = true;
        } else {
          delete draft[threadId];
        }
      }),
    );
  }

  function clearThreadHistoryLoading(): void {
    if (Object.keys(state.loadingThreadHistory).length > 0) {
      setState("loadingThreadHistory", reconcile({}, { merge: false }));
    }
  }

  function onDiff(frame: Extract<ServerFrame, { t: "diff" }>): void {
    batch(() => {
      const tid = frame.diff.threadId;
      const thread = state.threads[tid];
      if (!frame.diff.repoId) {
        markDiffError(
          tid,
          "Could not load the Git diff. Check the repository and refresh.",
          frame.diff.scope,
        );
        return;
      }
      if (thread) {
        const repo = state.repositories[frame.diff.repoId];
        if (
          !repo ||
          repo.projectId !== thread.projectId ||
          (thread.role === "coordinator" ? !repo.isPrimary : thread.repoId !== repo.id)
        ) {
          // 要求 ID の照合後に対象外と判明した場合も、該当する読み込みだけを終了する。
          const status = state.scopedDiffStatus;
          if (status?.threadId === tid && status.scope === frame.diff.scope)
            setState("scopedDiffStatus", null);
          return;
        }
      }
      // Compare は常に全体差分を使う。部分差分はインスペクターの直近 1 件だけ保持する。
      if (frame.diff.scope && frame.diff.scope !== "all") {
        setState("scopedDiff", reconcile(cloneDiffPayload(frame.diff)));
        setState("scopedDiffStatus", null);
        return;
      }
      setState("diffs", tid, reconcile(cloneDiffPayload(frame.diff)));
      touchDiffAccess(tid);
      pruneDiffCache(tid);
      setState("diffLoading", tid, false);
      setState("diffError", tid, null);
      setState("diffReceivedCount", tid, (state.diffReceivedCount[tid] ?? 0) + 1);
    });
  }

  function clearScopedDiff() {
    batch(() => {
      setState("scopedDiff", null);
      setState("scopedDiffStatus", null);
    });
  }

  function markDiffLoading(threadId: string, loading = true, scope: ThreadDiffScope = "all"): void {
    if (scope !== "all") {
      setState("scopedDiffStatus", loading ? { threadId, scope, error: null } : null);
      return;
    }
    batch(() => {
      setState("diffLoading", threadId, loading);
      if (loading) {
        setState("diffError", threadId, null);
      }
    });
  }

  function markDiffError(threadId: string, message: string, scope: ThreadDiffScope = "all"): void {
    if (scope !== "all") {
      setState("scopedDiffStatus", { threadId, scope, error: message });
      return;
    }
    batch(() => {
      setState("diffLoading", threadId, false);
      setState("diffError", threadId, message);
    });
  }

  function onCommandAck(frame: Extract<ServerFrame, { t: "command.ack" }>): void {
    const pending = state.pendingCommands[frame.commandId];
    if (!pending) {
      return;
    }
    batch(() => {
      if (pending.userMessageId) {
        confirmedMessageIds.add(pending.userMessageId);
      }
      setState(
        "pendingCommands",
        produce((draft) => {
          delete draft[frame.commandId];
        }),
      );
      if (state.lastError?.commandId === frame.commandId) {
        setState("lastError", null);
      }
    });
    callbacks.onCommandSettled?.(frame.commandId, true);
  }

  function onCommandError(frame: Extract<ServerFrame, { t: "command.error" }>): void {
    const pending = state.pendingCommands[frame.commandId];
    batch(() => {
      if (pending) {
        setState(
          "pendingCommands",
          produce((draft) => {
            delete draft[frame.commandId];
          }),
        );
        // Roll back unconfirmed optimistic user message on command rejection
        if (
          pending.userMessageId &&
          pending.threadId &&
          !confirmedMessageIds.has(pending.userMessageId)
        ) {
          const mid = pending.userMessageId;
          const tid = pending.threadId;
          timelineSetsByThread.get(tid)?.delete(mid);
          setState("timeline", tid, (list) => (list ? list.filter((id) => id !== mid) : []));
          setState(
            "items",
            produce((draft) => {
              delete draft[mid];
            }),
          );
          bumpTimelineVersion();
        }
      }
      setState("lastError", {
        commandId: frame.commandId,
        code: frame.code,
        message: formatCommandFailureMessage(frame),
        timestamp: now(),
      });
    });
    callbacks.onCommandSettled?.(frame.commandId, false);
  }

  type GuideChange = Extract<ServerFrame, { t: "reviewGuide.changed" }>;
  const guideListeners = new Set<(event: GuideChange) => void>();
  function subscribeReviewGuide(listener: (event: GuideChange) => void) {
    guideListeners.add(listener);
    return {
      unsubscribe: () => guideListeners.delete(listener),
      // ガイド生成も新規ターンに含まれる。停止要求の応答待ちから生成を止め、閲覧は維持する。
      acceptsTurns: () =>
        (!state.daemonStatus || canDaemonAcceptNewTurns(state.daemonStatus.phase)) &&
        !Object.values(state.pendingCommands).some((entry) => entry.type === "BeginDaemonDrain"),
    };
  }

  function applyFrame(frame: ServerFrame): void {
    switch (frame.t) {
      case "snapshot":
        onSnapshot(frame);
        break;
      case "delta":
        onDelta(frame);
        break;
      case "stream":
        onStream(frame);
        break;
      case "stream.reset":
        onStreamReset(frame);
        break;
      case "body":
        onBody(frame);
        break;
      case "threadHistory":
        onThreadHistory(frame);
        break;
      case "timelinePage":
        prependTimelinePage(frame);
        break;
      case "reviewGuide.changed":
        if (frame.projectId === state.projectId) {
          for (const listener of guideListeners) listener(frame);
        }
        break;
      case "diff":
        onDiff(frame);
        break;
      case "command.ack":
        onCommandAck(frame);
        break;
      case "command.error":
        onCommandError(frame);
        break;
      case "space.folderLocks":
        onSpaceFolderLocks(frame);
        break;
      case "threadSummaries":
        if (frame.repositorySummaries)
          setState("spaceRepositorySummaries", [...frame.repositorySummaries]);
        if (frame.arenaSummaries) setState("spaceArenaSummaries", [...frame.arenaSummaries]);
        batch(() => {
          applyGroups(frame);
          applyThreadSummaries(frame.summaries, frame.projects, frame.libraryItems);
        });
        break;
      case "system":
        onSystemEvent(frame.event);
        break;
      case "device.tokenIssued":
        onDeviceTokenIssued(frame);
        break;
      case "mobile.pairingTicketIssued":
        onMobilePairingTicketIssued(frame);
        break;
    }
  }

  function onSpaceFolderLocks(frame: Extract<ServerFrame, { t: "space.folderLocks" }>) {
    if (state.epoch !== null && state.epoch !== frame.epoch) return;
    if (
      state.spaceFolderLocksEpoch === frame.epoch &&
      frame.revision <= state.spaceFolderLocksRevision
    )
      return;
    setState({
      spaceFolderLocksEpoch: frame.epoch,
      spaceFolderLocksRevision: frame.revision,
      spaceFolderLocksByRepoId: { ...frame.byRepoId },
    });
  }
  function applyThreadSummaries(
    summaries: readonly ProjectThreadSummary[],
    projects?: readonly Project[],
    libraryItems?: readonly LibraryItem[],
  ): void {
    batch(() => {
      if (libraryItems !== undefined) {
        const nextProjects: Record<string, Project> = {};
        if (projects) {
          for (let i = 0; i < projects.length; i += 1) {
            const p = projects[i];
            if (p) setOwnRecordEntry(nextProjects, p.id, p);
          }
        }
        const nextSummaries: Record<string, ProjectThreadSummary> = {};
        for (let i = 0; i < summaries.length; i += 1) {
          const t = summaries[i];
          if (t) setOwnRecordEntry(nextSummaries, t.id, t);
        }
        if ((projects && projects.length > 0) || Object.keys(state.projects).length > 0) {
          setState("projects", reconcile(nextProjects));
        }
        if (summaries.length > 0 || Object.keys(state.threadSummaries).length > 0) {
          setState("threadSummaries", reconcile(nextSummaries));
        }
        replaceLibraryItems(libraryItems);
        return;
      }
      if (projects) {
        for (let i = 0; i < projects.length; i += 1) {
          const project = projects[i];
          if (project) setState("projects", project.id, reconcile(project, { merge: true }));
        }
      }
      for (let i = 0; i < summaries.length; i += 1) {
        const summary = summaries[i];
        if (summary) setState("threadSummaries", summary.id, reconcile(summary, { merge: true }));
      }
    });
  }

  function findLatestConfirmedUserMessageId(threadId: string): string | null {
    const list = state.timeline[threadId];
    if (list) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const id = list[i];
        if (!id || !confirmedMessageIds.has(id)) continue;
        const item = state.items[id];
        if (item?.kind === "message" && item.role === "user") {
          return id;
        }
      }
    }
    const olderIds = state.timelinePagination[threadId]?.olderUserMessageIds;
    if (olderIds && olderIds.length > 0) {
      return olderIds[0] ?? null;
    }
    return null;
  }

  function addOptimisticUserMessage(input: OptimisticUserMessageInput): void {
    const anchorUserMessageId = findLatestConfirmedUserMessageId(input.threadId);
    batch(() => {
      const optimisticItem: MessageItem = {
        kind: "message",
        id: input.userMessageId,
        threadId: input.threadId,
        turnId: input.turnId,
        role: "user",
        status: "complete",
        text: input.text,
        ...(input.attachments ? { attachments: input.attachments } : {}),
        createdAt: now(),
      };
      setState("items", input.userMessageId, optimisticItem);
      ensureTimelineContains(input.threadId, input.userMessageId);
      bumpTimelineVersion();
      setState("pendingCommands", input.commandId, {
        commandId: input.commandId,
        type: "SendPrompt",
        projectId: input.projectId ?? state.projectId,
        threadId: input.threadId,
        userMessageId: input.userMessageId,
        anchorUserMessageId,
      });
    });
  }

  // 旧接続の応答は届かないためロックだけを外す。送信の到達は次のスナップショットで判定する。
  function releaseDisconnectedCommands(): boolean {
    const released = Object.values(state.pendingCommands).filter(
      (entry) => entry.type === "SendPrompt" || entry.type === "BeginDaemonDrain",
    );
    if (released.length === 0) return false;
    for (const entry of released) {
      if (entry.type === "SendPrompt") disconnectedPrompts.set(entry.commandId, { ...entry });
    }
    setState(
      "pendingCommands",
      produce((draft) => {
        for (const entry of released) delete draft[entry.commandId];
      }),
    );
    return true;
  }

  function trackPendingCommand(entry: PendingCommandEntry): void {
    if (entry.type === "SendPrompt" && entry.threadId && entry.anchorUserMessageId === undefined) {
      setState("pendingCommands", entry.commandId, {
        ...entry,
        anchorUserMessageId: findLatestConfirmedUserMessageId(entry.threadId),
      });
      return;
    }
    setState("pendingCommands", entry.commandId, entry);
  }

  function newChat(projectId: string = CHAT_SCOPE): void {
    beginSelection();
    pendingThreadSelection = null;
    batch(() => {
      setState("projectId", projectId);
      setState("composingChat", true);
      setSelectedThread(null);
      setState("selectedArenaId", null);
    });
  }

  function setSelectedThread(threadId: string | null) {
    if (state.selectedThreadId !== threadId) setState("mcpReadiness", reconcile({}));
    setState("selectedThreadId", threadId);
  }
  function selectThread(threadId: string | null): void {
    beginSelection();
    pendingThreadSelection = null;
    if (state.projectId && threadId) {
      rememberSelectedThreadForProject(state.projectId, threadId);
    }
    if (threadId && state.diffs[threadId]) {
      touchDiffAccess(threadId);
    }
    if (threadId && hydratedArchivedThreadOrder.has(threadId)) {
      touchHydratedArchivedThread(threadId);
    }
    batch(() => {
      setState("composingChat", false);
      setSelectedThread(threadId);
      setState("selectedArenaId", null);
    });
  }

  function selectArena(arenaId: string | null): void {
    beginSelection();
    if (arenaId) {
      const arena = state.arenas[arenaId];
      if (arena) {
        for (const wid of arena.workerThreadIds) {
          if (state.diffs[wid]) {
            touchDiffAccess(wid);
          }
          if (hydratedArchivedThreadOrder.has(wid)) {
            touchHydratedArchivedThread(wid);
          }
        }
      }
    }
    setState("selectedArenaId", arenaId);
  }

  function selectCoordinator(projectId: string, threadId?: string | null) {
    const id =
      threadId ??
      Object.values(state.threadSummaries).find(
        (t) => t.projectId === projectId && t.role === "coordinator" && t.status !== "archived",
      )?.id;
    if (id) return selectProjectThread(projectId, id);
    // 初回の一覧が未着なら、履歴よりもスナップショットの既定の Coordinator を優先する。
    lastSelectedThreadByProject.delete(projectId);
    selectProject(projectId);
  }

  function selectProject(projectId: string): void {
    beginSelection();
    const remembered = lastSelectedThreadByProject.get(projectId) ?? null;
    if (remembered !== null) {
      rememberSelectedThreadForProject(projectId, remembered);
    }
    const isRememberedLoaded =
      remembered !== null &&
      state.loadedProjectId === projectId &&
      state.threads[remembered]?.projectId === projectId;
    pendingThreadSelection =
      remembered !== null && !isRememberedLoaded ? { projectId, threadId: remembered } : null;
    batch(() => {
      setState("composingChat", false);
      setState("projectId", projectId);
      const nextThread = pickDefaultThreadId(projectId, state.threads, remembered);
      setSelectedThread(nextThread);
      setState("selectedArenaId", null);
    });
  }

  function selectProjectThread(projectId: string, threadId: string): void {
    if (
      state.projectId === projectId &&
      state.loadedProjectId === projectId &&
      state.threads[threadId]?.projectId === projectId
    ) {
      pendingThreadSelection = null;
      selectThread(threadId);
      return;
    }
    beginSelection();
    pendingThreadSelection = { projectId, threadId };
    batch(() => {
      setState("composingChat", false);
      setState("projectId", projectId);
      const loadedTarget = state.threads[threadId];
      setState(
        "selectedThreadId",
        loadedTarget?.projectId === projectId
          ? threadId
          : pickDefaultThreadId(projectId, state.threads, null),
      );
      setState("selectedArenaId", null);
    });
  }

  function clearError(): void {
    setState("lastError", null);
  }

  function dismissCoordinatorViolation(violationId: string): void {
    const next = state.coordinatorViolations.filter((entry) => entry.id !== violationId);
    if (next.length !== state.coordinatorViolations.length) {
      setState("coordinatorViolations", next);
    }
  }

  function clearDiffLoading(): void {
    setState("scopedDiffStatus", null);
    setState("diffLoading", reconcile({}, { merge: false }));
  }

  function setPinnedDiffThread(threadId: string | null): void {
    pinnedDiffThreadId = threadId;
    if (threadId && state.diffs[threadId]) {
      touchDiffAccess(threadId);
    }
  }

  function mergeMediaArtifacts(artifacts: readonly MediaArtifact[]): void {
    if (artifacts.length === 0) {
      return;
    }
    setState(
      "mediaArtifacts",
      produce((draft) => {
        for (const artifact of artifacts) {
          draft[artifact.id] = cloneMediaArtifact(artifact);
        }
      }),
    );
  }

  function getHiddenBufferSize(): number {
    return hiddenStreamBuffer.size;
  }

  function resetForHostSwitch(): void {
    secretDeadline = undefined;
    beginSelection();
    pendingThreadSelection = null;
    lastSelectedThreadByProject.clear();
    disconnectedPrompts.clear();
    confirmedMessageIds.clear();
    timelineSetsByThread.clear();
    diffAccessOrder.clear();
    hydratedArchivedThreadOrder.clear();
    staleBodyThreadByMessageId.clear();
    pinnedDiffThreadId = null;
    clearHiddenBuffer();
    clearCircuitCooldownTimer();
    globalThis.clearTimeout(trashExpiryTimer);
    trashExpiryTimer = undefined;
    scheduledTrashExpiryAt = null;
    scheduledTrashFireAt = null;
    setState(reconcile(createInitialState(), { merge: false }));
    bumpTimelineVersion();
  }

  function dispose(): void {
    diffInvalidationListeners.clear();
    guideListeners.clear();
    disconnectedPrompts.clear();
    clearHiddenBuffer();
    clearCircuitCooldownTimer();
    globalThis.clearTimeout(trashExpiryTimer);
    trashExpiryTimer = undefined;
    scheduledTrashExpiryAt = null;
    scheduledTrashFireAt = null;
    timelineSetsByThread.clear();
    diffAccessOrder.clear();
    hydratedArchivedThreadOrder.clear();
    staleBodyThreadByMessageId.clear();
    pinnedDiffThreadId = null;
  }

  function setEngineUsage(usage: EngineUsageSnapshot | null): void {
    setState("engineUsage", reconcile(usage, { merge: false }));
  }

  return {
    state,
    circuitNowMs,
    timelineVersion,
    isMessageBodyIncomplete,
    setTrackRunningTurns,
    setPrivilegedDeadline,
    clearPrivilegedTerminals() {
      setState(
        "privilegedCommands",
        produce((draft) => {
          for (const command of Object.values(draft))
            if (isPrivilegedTerminal(command)) delete draft[command.operationId];
        }),
      );
    },
    restorePrivilegedTerminal(command: PrivilegedCommandSummary) {
      if (isPrivilegedTerminal(command) && !state.privilegedCommands[command.operationId])
        setState("privilegedCommands", command.operationId, command);
    },
    dismissPrivileged(id: string) {
      const command = state.privilegedCommands[id];
      if (command && isPrivilegedTerminal(command))
        setState(
          "privilegedCommands",
          produce((draft) => {
            delete draft[id];
          }),
        );
    },
    refreshDisplayClock: () => scheduleCircuitCooldownTick(state.engineCircuits),
    applyFrame,
    subscribeDiffInvalidation,
    subscribeReviewGuide,
    onSnapshot,
    onDelta,
    onStream,
    onStreamReset,
    onBody,
    onThreadHistory,
    prependTimelinePage,
    markThreadHistoryLoading,
    clearThreadHistoryLoading,
    markTimelinePageLoading,
    markTimelinePageError,
    clearTimelinePageLoading,
    onDiff,
    markDiffLoading,
    clearScopedDiff,
    markDiffError,
    clearDiffLoading,
    setPinnedDiffThread,
    mergeMediaArtifacts,
    onCommandAck,
    onCommandError,
    addOptimisticUserMessage,
    releaseDisconnectedCommands,
    trackPendingCommand,
    getSelectionVersion: () => selectionVersion,
    selectSurface,
    surfaceTarget,
    clearSurfaceTarget,
    newChat,
    selectThread,
    selectArena,
    selectProject,
    selectCoordinator,
    selectProjectThread,
    onSpaceFolderLocks,
    applyThreadSummaries,
    setEngineUsage,
    onSystemEvent,
    onDeviceTokenIssued,
    dismissIssuedToken,
    onMobilePairingTicketIssued,
    dismissPairingTicket,
    resetForHostSwitch,
    updateMcpReadiness(frame?: import("@anyprojects/contracts").McpReadiness) {
      if (!frame) {
        setState("mcpReadiness", reconcile({}));
        return;
      }
      if (frame.threadId !== state.selectedThreadId) return;
      if (frame.phase === "ready" || frame.phase === "cleared") {
        if (state.mcpReadiness[frame.threadId]?.turnId === frame.turnId)
          setState("mcpReadiness", frame.threadId, undefined);
      } else setState("mcpReadiness", frame.threadId, { ...frame });
    },
    clearDaemonStatus: () => setState("daemonStatus", null),
    isCommandAllowed,
    clearError,
    dismissCoordinatorViolation,
    flushHiddenBuffer,
    getHiddenBufferSize,
    dispose,
  };
}

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
