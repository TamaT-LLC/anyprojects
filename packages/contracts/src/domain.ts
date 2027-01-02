import type { EngineErrorKind, EngineId } from "./engines.js";
import type { HtmlArtifactSummary } from "./html-artifact.js";
import type { LibraryState } from "./library.js";
import type { PermissionEscalationReason } from "./permission-escalation.js";
import type {
  ModelFamily,
  RoutingPreset,
  RoutingSlot,
  SlotRouteOverrides,
  WorkerRoutingMetadata,
} from "./routing.js";
import type { ToolFailureAttribution } from "./tool-diagnostics.js";

/** 未所属チャットの購読・イベント用の名前。projects の行は持たない。 */
export const CHAT_SCOPE = "@chats";
/** 全プロジェクトを横断する表示用の名前。projects の行は持たない。 */
export const GLOBAL_SCOPE = "@global";

/** Project だけを対象にする処理では、`projects` を引く前に予約名を除外する。 */
export function isReservedScope(projectId: string): boolean {
  return projectId === CHAT_SCOPE || projectId === GLOBAL_SCOPE;
}

export const DEFAULT_MAX_AUTONOMOUS_TURNS = 0;
export const MIN_FINITE_MAX_AUTONOMOUS_TURNS = 1;
export const MAX_AUTONOMOUS_TURNS_LIMIT = 100;

export function isAutonomousTurnLimitEnabled(limit: number): boolean {
  return limit > 0;
}

export function isValidAutonomousTurnLimit(limit: number): boolean {
  return (
    Number.isInteger(limit) &&
    (limit === DEFAULT_MAX_AUTONOMOUS_TURNS ||
      (limit >= MIN_FINITE_MAX_AUTONOMOUS_TURNS && limit <= MAX_AUTONOMOUS_TURNS_LIMIT))
  );
}

export type ThreadRole = "coordinator" | "worker" | "chat";

function isJsWhitespace(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0xa0) {
    return false;
  }
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** 初回の発話だけで名前を作る。追加の推論や外部送信を行わない。 */
export function chatTitle(text: string): string {
  const len = text.length;
  let i = 0;
  while (i < len && isJsWhitespace(text.charCodeAt(i))) {
    i += 1;
  }
  if (i >= len) {
    return "New chat";
  }

  let out = "";
  let out55 = "";
  let codePointCount = 0;
  let pendingSpace = false;

  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || (code === 0x0d && i + 1 < len && text.charCodeAt(i + 1) === 0x0a)) {
      break;
    }
    if (isJsWhitespace(code)) {
      pendingSpace = true;
      i += 1;
      continue;
    }
    if (pendingSpace) {
      pendingSpace = false;
      codePointCount += 1;
      if (codePointCount > 56) {
        return `${out55}…`;
      }
      out += " ";
      if (codePointCount === 55) {
        out55 = out;
      }
    }
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
      }
    }
    codePointCount += 1;
    if (codePointCount > 56) {
      return `${out55}…`;
    }
    out += step === 1 ? (text[i] as string) : text.slice(i, i + 2);
    if (codePointCount === 55) {
      out55 = out;
    }
    i += step;
  }

  return out || "New chat";
}

export type ThreadOrigin = "primary" | "spawned" | "btw" | "fork" | "arena";

export type ThreadStatus =
  | "idle"
  | "queued"
  | "running"
  | "awaiting_permission"
  | "reminded"
  | "needs_input"
  | "blocked"
  | "completed"
  | "failed"
  | "archived";

export type TurnTriggerKind =
  | "user"
  | "inbox"
  | "handover"
  | "subscription"
  | "finish_nudge"
  | "verification_repair"
  | "coordinator_steer";

export type TrustLevel = "trusted" | "untrusted";

export const RESTART_INTERRUPT_REASONS = ["graceful_shutdown", "daemon_restarted"] as const;

export function isRestartInterruptReason(reason: string | null | undefined): boolean {
  return reason === "graceful_shutdown" || reason === "daemon_restarted";
}

export type TurnStatus =
  | "requested"
  | "dispatched"
  | "streaming"
  | "completed"
  | "failed"
  | "interrupted";

export type WorkerFinishStatus = "done" | "blocked" | "needs_input";

export type IdempotencyClass = "idempotent" | "at-most-once";

export type MessageRole = "user" | "assistant" | "thought";

export type MessageStatus = "streaming" | "complete" | "interrupted";

export type ToolCallStatus = "running" | "completed" | "failed" | "cancelled";

export type PermissionStatus = "pending" | "approved" | "denied" | "cancelled" | "expired";

export type PermissionDecision = "approved" | "denied";

export type OutboxStatus = "pending" | "processing" | "done" | "failed" | "abandoned";

export type OutboxEffectType =
  | "CREATE_WORKTREE"
  | "REMOVE_WORKTREE"
  | "START_TURN"
  | "RUN_MERGE_TREE"
  | "RUN_VERIFICATION"
  | "RUN_INTEGRATION_TRAIN"
  | "RUN_WORKSPACE_VERIFICATION";

export type AggregateKind =
  | "project"
  | "thread"
  | "turn"
  | "task"
  | "work_request"
  | "prompt_intake"
  | "context"
  | "arena"
  | "circuit"
  | "failover"
  | "subscription"
  | "verification"
  | "decision"
  | "plan"
  | "media";

export type MaxRepairAttempts = 1 | 2 | 3;

export const DEFAULT_PROJECT_AUTO_REPAIR_ENABLED = false;
export const DEFAULT_PROJECT_MAX_REPAIR_ATTEMPTS: MaxRepairAttempts = 2;

export type EngineSessionStatus = "closed" | "active" | "superseded" | "expired" | "crashed";

export type PermissionMode = "standard" | "auto_worktree" | "auto_trusted";
export const ALL_PERMISSION_MODES: readonly PermissionMode[] = [
  "standard",
  "auto_worktree",
  "auto_trusted",
] as const;
export const DEFAULT_PERMISSION_MODE: PermissionMode = "standard";

export function isPermissionMode(value: unknown): value is PermissionMode {
  return ALL_PERMISSION_MODES.some((mode) => mode === value);
}

export function resolveProjectPermissionMode(
  project: Pick<Project, "permissionMode"> | null | undefined,
): PermissionMode {
  return isPermissionMode(project?.permissionMode)
    ? project.permissionMode
    : DEFAULT_PERMISSION_MODE;
}

export function resolveEffectivePermissionMode(
  project: Pick<Project, "permissionMode"> | null | undefined,
  thread: (Pick<Thread, "permissionMode"> & Partial<Pick<Thread, "projectId">>) | null | undefined,
): PermissionMode {
  if (isPermissionMode(thread?.permissionMode)) return thread.permissionMode;
  return thread?.projectId === CHAT_SCOPE
    ? DEFAULT_PERMISSION_MODE
    : resolveProjectPermissionMode(project);
}

export const MULTI_ACCOUNT_ENGINES = [
  "claude",
  "codex",
  "grok",
] as const satisfies readonly EngineId[];
export type EngineAccountOverrides = Readonly<Partial<Record<EngineId, string>>>;
export type EngineAccountOverridesPatch = Readonly<Partial<Record<EngineId, string | null>>>;

export function isEngineAccountId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
}

export function isEngineAccountOverridesPatch(
  value: unknown,
): value is EngineAccountOverridesPatch {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Object.entries(value).every(
      ([key, id]) =>
        MULTI_ACCOUNT_ENGINES.some((engine) => engine === key) &&
        (id === null || id === "default" || isEngineAccountId(id)),
    )
  );
}

export function mergeEngineAccountOverrides(
  current: EngineAccountOverrides | undefined,
  patch: EngineAccountOverridesPatch,
): EngineAccountOverrides | undefined {
  const merged = { ...current };
  for (const engine of MULTI_ACCOUNT_ENGINES) {
    const id = patch[engine];
    if (id === null) delete merged[engine];
    else if (id !== undefined) merged[engine] = id;
  }
  return Object.keys(merged).length ? merged : undefined;
}

export interface Project {
  readonly repoGroupId?: string | null;
  readonly alias?: string | null;
  /** 未指定はホストに追従し、"default" は CLI の既定プロファイルに固定する。 */
  readonly engineAccountOverrides?: EngineAccountOverrides;
  readonly permissionMode?: PermissionMode;
  readonly library?: LibraryState;
  readonly id: string;
  readonly name: string;
  readonly defaultCoordinatorEngine: EngineId;
  readonly defaultWorkerEngine: EngineId;
  readonly autoFailoverEnabled: boolean;
  readonly maxConcurrentWorkers: number;
  readonly maxAutonomousTurns: number;
  readonly worktreeSetupScript: string | null;
  readonly worktreeCopyPaths?: readonly string[];
  readonly routingPreset?: RoutingPreset;
  readonly requireIndependentReview?: boolean;
  /** 旧クライアント向けの写し。正本は `slotRouteOverrides`。 */
  readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string>>>;
  readonly slotRouteOverrides?: SlotRouteOverrides;
  readonly autoRepairEnabled?: boolean;
  readonly maxRepairAttempts?: MaxRepairAttempts;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function normalizeWorktreeCopyPaths(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const paths = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== "string" || /\p{Cc}/u.test(raw)) return null;
    const path = raw.trim();
    if (!path) continue;
    if (
      path.length > 256 ||
      path.includes("\\") ||
      path.includes(":") ||
      path
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /^(?:\.git|git~1)[. ]*$/i.test(part) ||
            /[. ]$/.test(part),
        )
    )
      return null;
    paths.add(path);
    if (paths.size > 32) return null;
  }
  return [...paths];
}

export interface ProjectRepairSettings {
  readonly autoRepairEnabled: boolean;
  readonly maxRepairAttempts: MaxRepairAttempts;
}

/** Resolves project self-repair settings with graceful defaults for legacy objects. */
export function resolveProjectRepairSettings(
  project:
    | Project
    | Partial<Pick<Project, "autoRepairEnabled" | "maxRepairAttempts">>
    | null
    | undefined,
): ProjectRepairSettings {
  const rawMax = project?.maxRepairAttempts;
  const maxRepairAttempts: MaxRepairAttempts =
    rawMax === 1 || rawMax === 2 || rawMax === 3 ? rawMax : DEFAULT_PROJECT_MAX_REPAIR_ATTEMPTS;
  return {
    autoRepairEnabled: project?.autoRepairEnabled === true,
    maxRepairAttempts,
  };
}

export function normalizeDrivePath(path: string): string {
  return /^[a-z]:[\\/]/i.test(path)
    ? path.slice(0, 1).toUpperCase() + path.slice(1).replaceAll("\\", "/")
    : path;
}

export type ProjectRepositoryKind = "git" | "folder";

export function isLocalFolder(repo: Pick<ProjectRepository, "kind"> | null | undefined): boolean {
  return repo?.kind === "folder";
}

/** 正規化済みの接続先を比較する。Git 同士は独立した worktree で作業できる。 */
export function projectRootConflict(
  a: Pick<ProjectRepository, "kind" | "rootPath">,
  b: Pick<ProjectRepository, "kind" | "rootPath">,
): string | undefined {
  const key = (path: string) => {
    const normalized = normalizeDrivePath(path).replace(/\/+$/, "");
    return /^[A-Z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
  };
  const left = key(a.rootPath);
  const right = key(b.rootPath);
  if (left === right) return "This repository or folder is already connected";
  if (
    (isLocalFolder(a) || isLocalFolder(b)) &&
    (left.startsWith(`${right}/`) || right.startsWith(`${left}/`))
  )
    return "Folder overlaps with an already connected repository or folder";
  return undefined;
}

export interface ProjectRepository {
  readonly groupRepoId?: string | null;
  readonly sharedWrite?: boolean;
  readonly kind?: ProjectRepositoryKind;
  /** 登録時の実体の識別子。未記録の旧データは自動で再接続しない。 */
  readonly checkoutIdentity?: string;
  readonly id: string;
  readonly projectId: string;
  readonly rootPath: string;
  readonly defaultBaseBranch: string;
  readonly isPrimary: boolean;
}

export interface QueuedThreadPrompt {
  readonly learnMode?: boolean;
  readonly id: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly userMessageId: string;
  readonly turnId: string;
  readonly text: string;
  readonly attachments?: readonly import("./attachments.js").PromptAttachment[];
  readonly targetWorkRequestId?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly phase: "waiting" | "ready" | "held";
  readonly respondFirst?: boolean;
}

export type ThreadStartupState =
  | { readonly phase: "waiting_on_lock" | "running_setup" }
  | {
      readonly phase: "launch_failed";
      readonly reason: "worktree" | "engine" | "setup";
      readonly exitCode?: number;
    };

export interface Thread {
  readonly queuedPrompt?: QueuedThreadPrompt | null;
  readonly startup?: ThreadStartupState | null;
  readonly scheduledBy?: "user" | "coordinator";
  readonly additionalWriteRepoIds?: readonly string[];
  readonly permissionMode?: PermissionMode | null;
  readonly library?: LibraryState;
  /** チャットを他の Project に移したとき、ここより前の履歴は画面にのみ残す。 */
  readonly chatContextStart?: number;
  /** Worker 作成時に固定する。Chat は常に null。未指定は旧イベントまたは Coordinator。 */
  readonly repoId?: string | null;
  readonly id: string;
  readonly projectId: string;
  readonly role: ThreadRole;
  readonly origin: ThreadOrigin;
  readonly arenaGroupId: string | null;
  readonly parentThreadId: string | null;
  readonly forkFromSeq: number | null;
  readonly title: string;
  readonly preferredEngine: EngineId;
  readonly preferredModel: string | null;
  readonly preferredEffort: string | null;
  readonly status: ThreadStatus;
  readonly readOnly?: boolean;
  /** Worktree を用意できないときに元のチェックアウトでの実行を防ぐ。 */
  readonly requiresWorktree?: boolean;
  readonly requiresDetachedWorktree?: boolean;
  readonly routing?: WorkerRoutingMetadata | null;
  readonly usedFamilies?: readonly ModelFamily[];
  readonly remindAt: number | null;
  readonly remindNote?: string | null;
  readonly finishSummary: string | null;
  readonly finishNextSteps: string | null;
  readonly latestCheckpointSummary: string | null;
  readonly latestCheckpointRef: string | null;
  readonly conflictThreadIds: readonly string[];
  readonly conflictDetails?: readonly ThreadConflictInfo[];
  readonly repairAttemptsSinceUser?: number;
  readonly pendingVerificationTurnId?: string | null;
  readonly planId?: string | null;
  readonly planNodeId?: string | null;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ThreadEvidenceFields {
  readonly repairAttemptsSinceUser: number;
  readonly pendingVerificationTurnId: string | null;
  readonly planId: string | null;
  readonly planNodeId: string | null;
}

/** Resolves Phase 7 thread verification/plan fields with graceful defaults for legacy objects. */
export function resolveThreadEvidenceFields(
  thread:
    | Thread
    | Partial<
        Pick<
          Thread,
          "repairAttemptsSinceUser" | "pendingVerificationTurnId" | "planId" | "planNodeId"
        >
      >
    | null
    | undefined,
): ThreadEvidenceFields {
  const rawAttempts = thread?.repairAttemptsSinceUser;
  const repairAttemptsSinceUser =
    typeof rawAttempts === "number" && Number.isInteger(rawAttempts) && rawAttempts >= 0
      ? rawAttempts
      : 0;
  return {
    repairAttemptsSinceUser,
    pendingVerificationTurnId: thread?.pendingVerificationTurnId ?? null,
    planId: thread?.planId ?? null,
    planNodeId: thread?.planNodeId ?? null,
  };
}

/** プロジェクトの管理役と、個別の会話に共通する初期状態。 */
export function newConversation(
  input: Pick<Thread, "id" | "projectId" | "preferredEngine" | "title"> & {
    readonly role: "chat" | "coordinator";
  },
  now: number,
): Thread {
  return {
    ...input,
    ...(input.role === "chat" ? { repoId: null, chatContextStart: 0 } : {}),
    origin: "primary",
    arenaGroupId: null,
    parentThreadId: null,
    forkFromSeq: null,
    preferredModel: null,
    preferredEffort: null,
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
    createdAt: now,
    updatedAt: now,
  };
}

export interface ProjectThreadSummary {
  readonly latestReplyAt?: number | null;
  readonly latestReplyTurnId?: string | null;
  readonly repoId?: string | null;
  readonly additionalWriteRepoIds?: readonly string[];
  readonly arenaGroupId?: string | null;
  readonly reviewOfThreadId?: string | null;
  readonly modelFamily?: ModelFamily | null;
  readonly executionModel?: string | null;
  readonly library?: LibraryState;
  readonly id: string;
  readonly projectId: string;
  readonly role: ThreadRole;
  readonly origin: ThreadOrigin;
  readonly title: string;
  readonly preferredEngine: EngineId;
  readonly status: ThreadStatus;
  readonly readOnly?: boolean;
  readonly remindAt: number | null;
  readonly worktreeBranch?: string | null;
  readonly pendingPermissionCount: number;
  readonly pendingInteractiveCount?: number;
  readonly pendingInteractive?: readonly HtmlArtifactSummary[];
  readonly pendingElicitationCount?: number;
  readonly pendingPrivilegedCount?: number;
  readonly conflictCount: number;
  readonly interruptedByRestart?: boolean;
  readonly updatedAt: number;
}

export interface ThreadWorktreeInfo {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly baseCommit: string;
}

export interface ThreadConflictInfo {
  readonly threadId: string;
  readonly conflictingThreadId: string;
  readonly conflictingFiles: readonly string[];
}

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffFileEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly oldBlobOid?: string | null;
  readonly newBlobOid?: string | null;
  readonly patch: string;
}

export type ThreadDiffScope = "all" | "latest_turn" | "since_last_review";

export interface ThreadDiffPayload {
  readonly scope?: ThreadDiffScope;
  readonly availableScopes?: readonly ThreadDiffScope[];
  readonly scopeUnavailableReason?:
    | "no_turn_checkpoint"
    | "no_review_baseline"
    | "baseline_missing";
  readonly repoId?: string | null;
  readonly threadId: string;
  readonly baseCommit: string;
  readonly headRef: string;
  readonly files: readonly DiffFileEntry[];
  readonly truncated: boolean;
  readonly trustLevel?: TrustLevel;
}

export interface PullRequestInfo {
  readonly mergedAt?: number;
  readonly threadId: string;
  readonly repoId: string;
  readonly prUrl: string;
  readonly branchName: string;
  readonly title: string;
  readonly createdAt: number;
}

/** ターンを実際に動かす経路。作成時に記録し、起動時の値で確定する。旧形式の記録にはない。 */
export interface TurnExecutionRoute {
  readonly executionEngine?: EngineId | null;
  readonly executionModel?: string | null;
  readonly executionEffort?: string | null;
}

export type DeclaredTurnDisposition = "silent" | "briefing";
export type TurnDisposition = DeclaredTurnDisposition | "interrupt";
export interface TurnAttention {
  readonly backgroundParentId?: string;
  readonly declaredDisposition?: DeclaredTurnDisposition;
  readonly disposition?: TurnDisposition | null;
  readonly dispositionReason?: string | null;
  readonly dispositionHeadline?: string | null;
  readonly feedbackRecorded?: boolean;
  readonly feedbackAfterDecisionId?: string | null;
  readonly backgroundSources?: readonly { subscriptionId: string; causeKey: string }[];
  readonly progressBaseline?: string;
  readonly madeProgress?: boolean;
  readonly reportedTokens?: number;
}
export function computeFinalTurnDisposition(
  declared: DeclaredTurnDisposition | null,
  facts: {
    readonly triggerKind: TurnTriggerKind;
    readonly trustLevel: TrustLevel;
    readonly terminalStatus: "completed" | "failed" | "interrupted";
    readonly interruptedByUserMessage?: boolean;
    readonly hasPendingInterrupt: boolean;
    readonly hasAdvisoryProposal: boolean;
  },
): TurnDisposition | null {
  if (facts.triggerKind === "user") return null;
  if (facts.hasPendingInterrupt) return "interrupt";
  if (
    facts.trustLevel === "untrusted" ||
    (facts.terminalStatus !== "completed" && !facts.interruptedByUserMessage) ||
    facts.hasAdvisoryProposal ||
    declared !== "silent"
  )
    return "briefing";
  return "silent";
}
export interface Turn extends TurnExecutionRoute, TurnAttention {
  readonly learnMode?: boolean;
  readonly id: string;
  readonly threadId: string;
  readonly engineSessionId: string | null;
  readonly triggerKind: TurnTriggerKind;
  readonly trustLevel: TrustLevel;
  readonly status: TurnStatus;
  readonly ordinal?: number;
  readonly preambleBlobSha256: string | null;
  readonly startCheckpointRef: string | null;
  readonly endCheckpointRef: string | null;
  readonly errorKind: EngineErrorKind | string | null;
  readonly errorDetail: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

/**
 * Where a Permission request came from. `acp` = engine `request_permission` (Phase 1-4 default
 * when omitted); `mcp_spawn_worker` / `mcp_fork_arena` = Coordinator MCP tool calls held behind
 * the human approval gate because the originating turn is `untrusted` (§2.7).
 */
export type PermissionOrigin = "acp" | "mcp_spawn_worker" | "mcp_fork_arena";

export interface Permission {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly engineGeneration: number;
  readonly acpRequestId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly inputSummary: string;
  readonly status: PermissionStatus;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
  /** Trust of the turn that raised the request; omitted = `"trusted"` (Phase 1-4 rows). */
  readonly trustLevel?: TrustLevel;
  readonly privileged?: true;
  /** Omitted = `"acp"`. */
  readonly origin?: PermissionOrigin;
  /** Set when the originating turn was triggered by a Subscription. */
  readonly subscriptionId?: string | null;
  /** 承認を求めた理由。記録前の行では省略される。 */
  readonly escalationReason?: PermissionEscalationReason | null;
}

/** `true` when this request must be surfaced as an untrusted human approval gate. */
export function isUntrustedPermission(permission: Pick<Permission, "trustLevel">): boolean {
  return permission.trustLevel === "untrusted";
}

export function canBatchApprovePermission(
  permission: Pick<Permission, "trustLevel" | "privileged">,
): boolean {
  return !permission.privileged && !isUntrustedPermission(permission);
}

export interface MessageItem {
  readonly model?: string | null;
  readonly attachments?: readonly import("./attachments.js").PromptAttachment[];
  readonly kind: "message";
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly role: MessageRole;
  readonly status: MessageStatus;
  readonly text: string;
  readonly ordinal?: number;
  readonly createdAt?: number;
}

export interface ToolCallItem {
  readonly kind: "toolCall";
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly acpToolCallId: string;
  readonly toolName: string;
  readonly toolKind: string;
  readonly status: ToolCallStatus;
  readonly inputSummary: string;
  readonly failureAttribution?: ToolFailureAttribution | null;
  readonly outputSummary?: string | null;
  readonly outputBlobSha256: string | null;
  readonly ordinal?: number;
  readonly createdAt?: number;
}

export interface BtwChipItem {
  readonly kind: "btwChip";
  readonly id: string;
  readonly threadId: string;
  readonly workerThreadId: string;
  readonly title: string;
  readonly readOnly?: boolean;
  readonly engine?: EngineId;
  readonly status?: ThreadStatus;
  readonly ordinal?: number;
}

export type TimelineItem = MessageItem | ToolCallItem | BtwChipItem | HtmlArtifactSummary;

export type TaskStatus = "queued" | "in_progress" | "review" | "merged" | "cancelled";

export type WorkRequestWait =
  | {
      readonly kind: "pr_watch";
      readonly subscriptionId: string;
      readonly runId?: string | null;
      readonly repo: string;
      readonly prNumber: number;
    }
  | {
      readonly kind: "await_reply";
      readonly note?: string | null;
      readonly requestedAt: number;
      readonly requestedInTurnId?: string;
    };

export const WORK_REQUEST_OUTCOMES = ["completed", "cancelled", "failed"] as const;
export type WorkRequestOutcome = (typeof WORK_REQUEST_OUTCOMES)[number];

export function isWorkRequestOutcome(value: unknown): value is WorkRequestOutcome {
  return WORK_REQUEST_OUTCOMES.some((outcome) => value === outcome);
}

export interface WorkRequest {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly originTurnId: string | null;
  readonly originMessageId: string | null;
  readonly latestReportTurnId?: string | null;
  readonly latestReportMessageId?: string | null;
  readonly latestCoordinatorTurnId?: string | null;
  readonly threadIds: readonly string[];
  readonly planIds: readonly string[];
  readonly arenaIds: readonly string[];
  readonly waits: readonly WorkRequestWait[];
  readonly next: string | null;
  readonly closure: {
    readonly closedAt: number;
    readonly closedBy: "coordinator" | "user";
    /** 旧版のクローズは結果不明のまま復元する。 */
    readonly outcome?: WorkRequestOutcome | null;
    readonly summary?: string | null;
    readonly closedAfterUserMessageId?: string | null;
  } | null;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CoordinatorPromptIntake {
  readonly projectId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly targetWorkRequestId: string | null;
  readonly workRequestId: string | null;
  readonly status: "unrouted" | "linked" | "chat_only";
  readonly createdAt: number;
}

export type WorkRequestReason =
  | "held"
  | "closed"
  | "approval"
  | "decision"
  | "compare"
  | "reply"
  | "stopped"
  | "worker"
  | "verification"
  | "coordinator"
  | "inbox"
  | "pr_watch"
  | "queued"
  | "reminded"
  | "next_step";
export interface WorkRequestView extends WorkRequest {
  readonly planSummary?: ReturnType<typeof import("./evidence.js").summarizeExecutionPlan>;
  readonly derivedStatus: "closed" | "waiting_on_user" | "running" | "waiting";
  readonly statusReason: WorkRequestReason;
  readonly subStatus: WorkRequestReason;
  readonly canClose: boolean;
  readonly closeBlockers: readonly string[];
  readonly closedSinceLastUserPrompt: boolean;
}

export interface TaskItem {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly assignedThreadId: string | null;
  readonly arenaGroupId: string | null;
  readonly status: TaskStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type SharedContextDocName = "goal" | "architecture" | "decisions" | "discoveries";

export type SharedContextEntryDocName = "decisions" | "discoveries";

export type SharedContextProposalTargetDoc = "architecture" | "decisions" | "discoveries";

export type SharedContextProposalStatus = "pending" | "accepted" | "rejected";

export type SharedContextAuthorRole = Exclude<ThreadRole, "chat"> | "user";

export interface SharedContextSection {
  /** 手動編集で消える印。編集後に同じ本文に戻った場合も Undo の競合を検出する。 */
  readonly curationId?: string;
  readonly sectionId: string;
  readonly heading: string;
  readonly body: string;
}

export interface SharedContextDoc {
  readonly projectId: string;
  readonly docName: SharedContextDocName;
  readonly version: number;
  readonly sections: readonly SharedContextSection[];
  readonly updatedAt?: number;
}

export type SharedContextRetirementReason = "absorbed" | "superseded" | "implemented" | "obsolete";
export type SharedContextCurationSectionUpsert = Pick<
  SharedContextSection,
  "sectionId" | "heading" | "body"
>;
export interface SharedContextCurationEntryRetirement {
  readonly entryId: string;
  readonly reason: SharedContextRetirementReason;
  readonly absorbedInto?: string | null;
}
export interface SharedContextSectionSnapshot {
  readonly sectionId: string;
  readonly previous: SharedContextSection | null;
}
export interface SharedContextCurationProposal {
  readonly id: string;
  readonly projectId: string;
  readonly proposerThreadId: string | null;
  readonly baseVersion: number;
  readonly expectedArchVersion: number;
  /** 旧提案のみ未記録。その場合は文書版で競合を判定する。 */
  readonly expectedSections?: readonly SharedContextSectionSnapshot[];
  readonly summary: string;
  readonly sectionUpserts: readonly SharedContextCurationSectionUpsert[];
  readonly entryRetirements: readonly SharedContextCurationEntryRetirement[];
  readonly status: SharedContextProposalStatus;
  readonly appliedCurationId?: string | null;
  readonly createdAt: number;
  readonly resolvedAt?: number | null;
}
export interface SharedContextCurationRecord {
  readonly id: string;
  readonly proposalId: string;
  readonly overallVersion: number;
  readonly summary: string;
  readonly revertedAtVersion: number | null;
  readonly createdAt: number;
  readonly inverseOps: {
    readonly previousSections: readonly SharedContextSectionSnapshot[];
    readonly previousEntries: readonly SharedContextEntry[];
  };
}
export interface SharedContextCurationChange {
  readonly proposal: SharedContextCurationProposal;
  readonly record: SharedContextCurationRecord;
  readonly architecture: SharedContextDoc | null;
  readonly entries: readonly SharedContextEntry[];
  readonly overallVersion: number;
}
export interface SharedContextEntry {
  readonly status?: "active" | "retired";
  readonly retiredReason?: SharedContextRetirementReason | null;
  readonly absorbedInto?: string | null;
  readonly retiredAtVersion?: number | null;
  readonly id: string;
  readonly projectId: string;
  readonly docName: SharedContextEntryDocName;
  readonly authorRole: SharedContextAuthorRole;
  readonly sourceThreadId: string | null;
  readonly title: string;
  readonly body: string;
  readonly versionAdded: number;
  readonly createdAt: number;
}

export interface SharedContextProposal {
  readonly id: string;
  readonly projectId: string;
  readonly workerThreadId: string;
  readonly targetDoc: SharedContextProposalTargetDoc;
  readonly title: string;
  readonly body: string;
  readonly status: SharedContextProposalStatus;
  readonly createdAt: number;
}

export const DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET = 6000;
export const DEFAULT_SHARED_CONTEXT_DECISIONS_CHAR_BUDGET = 4000;
export function contextHygiene(
  entries: readonly Pick<SharedContextEntry, "title" | "body" | "status" | "docName">[],
) {
  let count = 0;
  let chars = 0;
  for (const e of entries) {
    if (e.docName === "decisions" && e.status !== "retired") {
      count++;
      chars += e.title.length + e.body.length;
    }
  }
  return {
    count,
    chars,
    recommended: count >= 8 || chars > DEFAULT_SHARED_CONTEXT_DECISIONS_CHAR_BUDGET,
  };
}

export interface SharedContextState {
  readonly lastRewriteVersion?: number;
  readonly curationProposals?: readonly SharedContextCurationProposal[];
  readonly latestAppliedCuration?: SharedContextCurationRecord | null;
  readonly docs: Readonly<Partial<Record<SharedContextDocName, SharedContextDoc>>>;
  readonly entries: readonly SharedContextEntry[];
  readonly proposals: readonly SharedContextProposal[];
  readonly overallVersion: number;
}

export function projectContextCuration(
  state: SharedContextState,
  proposal: SharedContextCurationProposal,
  change?: SharedContextCurationChange,
): SharedContextState {
  const proposals = state.curationProposals ?? [];
  const curationProposals = proposals.some((p) => p.id === proposal.id)
    ? proposals.map((p) => (p.id === proposal.id ? proposal : p))
    : [...proposals, proposal];
  if (!change) return { ...state, curationProposals };
  const updates = new Map(change.entries.map((e) => [e.id, e]));
  return {
    ...state,
    curationProposals,
    latestAppliedCuration: change.record,
    docs: change.architecture ? { ...state.docs, architecture: change.architecture } : state.docs,
    entries: state.entries.map((e) => updates.get(e.id) ?? e),
    overallVersion: change.overallVersion,
    lastRewriteVersion: change.overallVersion,
  };
}

export type InboxItemKind =
  | "user_message"
  | "worker_finished"
  | "worker_failed"
  | "worker_question"
  | "btw_spawned"
  | "btw_finished"
  | "conflict"
  | "context_proposal"
  | "subscription"
  | "reminder";

export type InboxItemStatus = "pending" | "delivered" | "superseded";

export interface CoordinatorInboxItem {
  readonly scheduledBy?: "user" | "coordinator";
  readonly subscriptionId?: string;
  readonly receivedSource?: { sourceKind: string; refId: string };
  readonly causeKey?: string;
  readonly receivedAt?: number;
  readonly coalescedFromIds?: readonly string[];
  readonly failure?: boolean;
  readonly id: string;
  readonly projectId?: string;
  readonly threadId: string;
  readonly kind: InboxItemKind;
  readonly refId: string;
  readonly refRev: number;
  readonly wakes: boolean;
  readonly trustLevel: TrustLevel;
  readonly status: InboxItemStatus;
  readonly deliveredTurnId: string | null;
  readonly createdSeq: number;
  readonly summary?: string;
}

export interface InboxNotificationPointer {
  readonly id: string;
  readonly kind: InboxItemKind;
  readonly refId: string;
  readonly refRev: number;
  readonly wakes: boolean;
  readonly summary?: string;
}

export type CoordinatorViolationKind = "dirty_worktree" | "disallowed_tool" | "wall_clock_exceeded";

export interface CoordinatorViolation {
  readonly id: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly kind: CoordinatorViolationKind;
  readonly detail: string;
  readonly revertedFiles?: readonly string[];
  readonly createdAt: number;
}

export type ArenaStatus = "running" | "ready" | "adopted" | "discarded";

export interface ArenaGroup {
  readonly library?: LibraryState;
  readonly repoId?: string | null;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly prompt: string;
  readonly baseCommit: string;
  readonly contextVersion: number;
  readonly contextSnapshotSha256?: string | null;
  readonly sourceThreadId: string;
  readonly sourceSeq: number;
  readonly engines: readonly EngineId[];
  readonly workerThreadIds: readonly string[];
  readonly status: ArenaStatus;
  readonly winnerThreadId: string | null;
  readonly dedupKey?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type CircuitBreakerState = "closed" | "open" | "half_open";

export type EngineLimitKind = "quota" | "rate_limit" | "overloaded";

export interface EngineCircuitStatus {
  readonly engine: EngineId;
  readonly state: CircuitBreakerState;
  readonly consecutiveQuotaErrors: number;
  readonly openedAt: number | null;
  readonly cooldownUntil: number | null;
  readonly lastError: string | null;
  /** Distinguishes account quota exhaustion from burst rate limits or provider capacity overload. */
  readonly limitKind?: EngineLimitKind | null;
  /** Provider-reported reset timestamp (epoch ms), distinct from fixed local `cooldownUntil`. */
  readonly providerResetsAt?: number | null;
}

export type FailoverSuggestionStatus = "pending" | "accepted" | "dismissed";

export interface FailoverSuggestion {
  readonly id: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly failedEngine: EngineId;
  readonly suggestedEngine: EngineId | null;
  readonly reason: string;
  readonly status: FailoverSuggestionStatus;
  readonly trustLevel?: TrustLevel;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export interface RepoGroup
  extends Pick<
    Project,
    | "id"
    | "name"
    | "library"
    | "maxConcurrentWorkers"
    | "permissionMode"
    | "defaultCoordinatorEngine"
    | "defaultWorkerEngine"
    | "routingPreset"
    | "slotProfileOverrides"
    | "slotRouteOverrides"
    | "engineAccountOverrides"
    | "worktreeSetupScript"
    | "worktreeCopyPaths"
    | "createdAt"
    | "updatedAt"
  > {
  readonly version: number;
  readonly coordinatorThreadId: string | null;
}
export interface RepoGroupRepository extends Omit<ProjectRepository, "projectId" | "groupRepoId"> {
  readonly repoGroupId: string;
  readonly verificationSpec?: import("./evidence.js").VerificationSpecHashInput;
}
export interface RepoGroupContextDoc {
  readonly repoGroupId: string;
  readonly docName: "architecture" | "discoveries";
  readonly version: number;
  readonly lastRewriteVersion: number;
  readonly sections: readonly SharedContextSection[];
  readonly updatedAt: number;
}
export interface RepoGroupContextEntry extends Omit<SharedContextEntry, "docName" | "projectId"> {
  readonly repoGroupId: string;
  readonly docName: RepoGroupContextDoc["docName"];
  readonly sourceProjectId: string | null;
}
export const MAX_GLOBAL_INTAKE_TARGETS = 8;
export const MAX_PROJECT_INTAKE_TEXT_LENGTH = 32768;
export type ProjectIntakeOriginKind = "human_direct" | "group_coordinator";
export interface IntakeRange {
  readonly startOffset: number;
  readonly endOffset: number;
}
export type IntakeReleaseGate = "landed" | "work_completed";
export type IntakeSettlement = "succeeded" | "failed" | "cancelled" | "blocked_untrusted";
export interface IntakeReservation {
  readonly holdStatus: "ready" | "held" | "released" | "cancelled";
  readonly afterIntakeIds: readonly string[];
  readonly releaseGate: IntakeReleaseGate;
  readonly settledOutcome: IntakeSettlement | null;
  readonly settledAt: number | null;
}
export interface ProjectIntake extends IntakeReservation {
  readonly id: string;
  readonly dispatchId: string;
  readonly projectId: string;
  readonly coordinatorThreadId: string;
  readonly wireBodySha256: string;
  readonly bodyText: string;
  readonly originKind: ProjectIntakeOriginKind | null;
  readonly originMessageId: string | null;
  readonly createdAt: number;
  readonly deliveredTurnId: string | null;
}
export type ProjectIntakeReceipt = Omit<ProjectIntake, "bodyText">;
export interface RepoGroupDispatchReceipt {
  readonly dispatchId: string;
  readonly repoGroupId: string;
  readonly route: "create" | "existing";
  readonly targets: readonly { readonly projectId: string; readonly wireBodySha256: string }[];
  readonly createBodySha256: string | null;
  readonly originKind: ProjectIntakeOriginKind;
  readonly originMessageId: string | null;
  readonly deliveries: readonly {
    readonly projectId: string;
    readonly coordinatorThreadId: string;
    readonly intakeId: string;
  }[];
}
export type IntakeTerminalStatus = WorkRequestOutcome | "interrupted" | "outcome_unknown";

export function isIntakeTerminalStatus(value: unknown): value is IntakeTerminalStatus {
  return isWorkRequestOutcome(value) || value === "interrupted" || value === "outcome_unknown";
}

export function isSafeGroupTitle(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}\p{M} _()（）-]{1,64}$/u.test(value);
}

export interface ProjectIntakeCard
  extends Partial<IntakeReservation>,
    Pick<
      ProjectIntake,
      "id" | "dispatchId" | "projectId" | "coordinatorThreadId" | "createdAt" | "deliveredTurnId"
    > {
  readonly status: "pending" | "running" | "waiting_on_user" | IntakeTerminalStatus;
  readonly originMessageId?: string | null;
  readonly terminalAt?: number;
  /** 相談用の許可リスト。人間向けの抜粋や表示名とは別に扱う。 */
  readonly result?: {
    readonly projectName: string | null;
    readonly mergedPrNumbers: readonly number[];
    readonly landedShas: readonly string[];
  };
  readonly excerpt?: string;
  readonly excerptTurnId?: string;
}
