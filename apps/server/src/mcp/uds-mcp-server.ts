import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, realpath, rm } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  type AdvertisedModels,
  ALL_ENGINE_IDS,
  ALL_ROUTING_SLOTS,
  ALL_WORKER_WORK_CLASSES,
  CHAT_SCOPE,
  type DecisionOption,
  type DecisionRiskLevel,
  type EngineId,
  type ExecutionPlanNodeInput,
  type ExecutionPlanTemplate,
  GITHUB_PR_NUMBER_MAX,
  GITHUB_PR_WATCH_DEFAULT_TTL_MS,
  GITHUB_PR_WATCH_MAX_TTL_MS,
  GITHUB_PR_WATCH_MIN_TTL_MS,
  type GithubPrSubscriptionConfig,
  GLOBAL_SCOPE,
  getGithubPrOneShotWatch,
  HTML_ARTIFACT_MAX_BYTES_PER_THREAD,
  HTML_ARTIFACT_MAX_PER_TURN,
  HTML_ARTIFACT_MAX_TITLE_CHARS,
  type InboxNotificationPointer,
  inferModelFamily,
  isGitOid,
  isHidden,
  isModelAdvertised,
  isSurfaceId,
  isValidGithubRepoSlug,
  isWindowsNamedPipePath,
  isWorkRequestOutcome,
  MAX_ARTIFACTS_PER_SOURCE,
  MAX_SOURCE_TOTAL_ARTIFACT_BYTES,
  type McpUdsRequest,
  type McpUdsResponse,
  type MediaArtifact,
  type ModelCatalog,
  type ModelFamily,
  normalizeHtmlArtifactTitle,
  normalizeSurfaceFields,
  type PlanNodeStage,
  type Project,
  type ProofMode,
  parseRoutingUpdatePatch,
  previewProjectRoutingSlots,
  type ResolvedDaemonSocketPath,
  type RetryLineageInfo,
  type ReviewFinding,
  type ReviewVerdictKind,
  type RoutingSlot,
  resolveWorkerRoute,
  retryFailureKind,
  type SharedContextCurationEntryRetirement,
  type SharedContextDocName,
  type SharedContextEntryDocName,
  type SharedContextProposalTargetDoc,
  type SubscriptionRecord,
  type ThreadRole,
  type ThreadStatus,
  type TrustLevel,
  type WorkerFinishStatus,
  type WorkerIntentRole,
  type WorkerWorkClass,
} from "@anyprojects/contracts";
import { AUTH_LINE_BYTES, ServerHandshake } from "@anyprojects/contracts/ipc-auth";
import {
  ANYPROJECTS_MCP_PROTOCOL_VERSION,
  ANYPROJECTS_MCP_SERVER_NAME,
  ANYPROJECTS_MCP_SERVER_VERSION,
  getServerInstructionsForRole,
  getToolsForRole,
  isToolAllowedForRole,
} from "@anyprojects/mcp-bridge";
import { ulid } from "ulid";
import type { MainDb } from "../db/main-db.js";
import { parseGitHubRepoTarget } from "../git/pr.js";
import {
  type GitWorktreeService,
  isCurrentLocalFolder,
  normalizeBranchName,
} from "../git/worktree.js";
import { htmlByteLength } from "../html-artifacts.js";
import { MediaCasStore } from "../media/cas-store.js";
import {
  isPathStrictlyInside,
  normalizeVerifiedRelativePath,
  openVerifiedFile,
  resolveCanonicalRoot,
  traverseDirectoryNoSymlinks,
} from "../media/verified-open.js";
import {
  hasInflightVerificationForThread,
  resolveThreadTrustLevel,
} from "../orchestrator/evidence.js";
import { isValidPlanReview } from "../orchestrator/execution-plan.js";
import { summarizeRecentRoutingOutcomes } from "../orchestrator/routing-recommendations.js";
import {
  coordinatorGroup,
  groupProjects,
  ledgerProjectId,
} from "../orchestrator/state-machine/decide-repo-groups.js";
import {
  buildNormalizedSpawnIntentKey,
  buildSpawnDedupKey,
  isWorkerThreadAdopted,
  OrchestratorError,
} from "../orchestrator/state-machine.js";
import { PRIVILEGED_COMMAND_RULE } from "../prompt/composer.js";
import { type CommandQueue, CommandQueueError } from "../runtime/command-queue.js";
import { buildInboxPointer } from "../runtime/inbox-scheduler.js";
import { pruneStoppedPrWatches } from "../runtime/pr-watch-cleanup.js";
import type { PrivilegedCommandService } from "../runtime/privileged-command.js";
import { resolveReviewTarget } from "../runtime/review-target.js";
import { ensurePrivateDir } from "../security/private-dir.js";
import {
  isControlKeyName,
  isSecretRepositoryPath,
  SECRET_PATH_DENIAL,
} from "../security/secret-paths.js";
import { getVerificationPlaybook, isPlaybookInput } from "../verification/playbook.js";

const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_UNAUTHORIZED = -32003;
const JSONRPC_FORBIDDEN = -32004;
const JSONRPC_INTERNAL_ERROR = -32603;

const VALID_ENGINES = new Set<EngineId>(["claude", "codex", "antigravity", "grok"]);
const VALID_WORKER_INTENT_ROLES = new Set<WorkerIntentRole>([
  "implement",
  "review",
  "explore",
  "chore",
]);
const VALID_WORK_CLASSES = new Set<WorkerWorkClass>(ALL_WORKER_WORK_CLASSES);
const VALID_CONTEXT_DOCS = new Set<SharedContextDocName>([
  "goal",
  "architecture",
  "decisions",
  "discoveries",
]);
const VALID_ENTRY_DOCS = new Set<SharedContextEntryDocName>(["decisions", "discoveries"]);
const VALID_PROPOSAL_DOCS = new Set<SharedContextProposalTargetDoc>([
  "architecture",
  "decisions",
  "discoveries",
]);
const VALID_FINISH_STATUSES = new Set<WorkerFinishStatus>(["done", "blocked", "needs_input"]);
const VALID_REVIEW_VERDICTS = new Set<ReviewVerdictKind>(["approve", "request_changes", "comment"]);
const VALID_FINDING_SEVERITIES = new Set<ReviewFinding["severity"]>([
  "info",
  "warning",
  "error",
  "critical",
]);

export interface CapabilityTokenGrant {
  readonly token: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly role: ThreadRole;
  readonly workerIntentRole?: WorkerIntentRole;
  trustLevel: TrustLevel;
  turnId: string | null;
  readonly createdAt: number;
}

export interface PendingWorkerLaunchRequest {
  readonly projectId: string;
  readonly workerThreadId: string;
  readonly taskId: string;
  readonly prompt: string;
  readonly baseBranch: string | null;
  readonly baseRemoteRef?: string | null;
  readonly fromCommit?: string | null;
  readonly reason: "queued" | "untrusted_approval";
  readonly permissionId: string | null;
  readonly trustLevel?: TrustLevel;
}

export interface UdsMcpServerOptions {
  readonly authTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly sockPath: string;
  readonly mainDb: MainDb;
  readonly commandQueue: CommandQueue;
  readonly gitWorktree: GitWorktreeService;
  readonly getHealth?: () => Record<string, unknown>;
  readonly getPendingNotifications?: (threadId: string) => readonly InboxNotificationPointer[];
  /** Optional turn-admission guard (rejects untrusted spawns while daemon is draining). */
  readonly canSpawnWorker?: () => boolean;
  readonly onWorkerFinishCalled?: (
    workerThreadId: string,
    turnId: string | null,
    status: WorkerFinishStatus,
  ) => void;
  readonly onWorkerPendingLaunch?: (request: PendingWorkerLaunchRequest) => void;
  readonly installedEngines?:
    | Partial<Record<EngineId, boolean>>
    | (() => Partial<Record<EngineId, boolean>>);
  /** 取得済みのモデル ID。未取得のエンジンは含めない。 */
  readonly advertisedModels?: () => AdvertisedModels;
  /** 取得済みのモデル一覧。経路判定に使えない一覧も含む。 */
  readonly modelCatalog?: () => ModelCatalog;
  readonly mediaCasStore?: MediaCasStore;
  readonly dataDir?: string;
  readonly resolveWorkspaceDir?: (threadId: string) => string | undefined;
  readonly nextId?: () => string;
  readonly now?: () => number;
}

const DEFAULT_READ_EXCLUDE_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  ".cache",
  "release",
]);
const LIST_FILES_DEFAULT_MAX_DEPTH = 4;
const LIST_FILES_MAX_DEPTH = 8;
const LIST_FILES_DEFAULT_MAX_ENTRIES = 200;
const LIST_FILES_MAX_ENTRIES = 1000;
const LIST_FILES_TIMEOUT_MS = 1500;
const SEARCH_FILES_DEFAULT_MAX_RESULTS = 50;
const SEARCH_FILES_MAX_RESULTS = 200;
const SEARCH_FILES_MAX_QUERY_LENGTH = 512;
const SEARCH_FILES_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SKIPPED_FILE_DETAILS = 20;
const SEARCH_FILES_BINARY_PROBE_BYTES = 8 * 1024;
const SEARCH_FILES_MAX_LINE_CHARS = 240;
const SEARCH_FILES_TRAVERSAL_TIMEOUT_MS = 1200;
const SEARCH_FILES_TOTAL_TIMEOUT_MS = 1800;

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "boolean") {
    throw new Error(`Invalid argument "${key}": expected boolean`);
  }
  return val;
}

function optionalBoundedInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const val = args[key];
  if (val === undefined || val === null) {
    return fallback;
  }
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw new Error(`Invalid argument "${key}": expected integer between ${min} and ${max}`);
  }
  return val;
}

function hasHiddenSegment(relativePath: string): boolean {
  return relativePath.split("/").some((segment) => segment.startsWith("."));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Invalid argument "${key}": expected non-empty string`);
  }
  return val;
}

function isWorkRequestUpdate(
  value: unknown,
): value is import("@anyprojects/contracts").WorkRequestUpdate {
  if (!isPlainRecord(value)) return false;
  const allowed = [
    "action",
    "workRequestId",
    "userMessageId",
    "title",
    "next",
    "awaitReply",
    "outcome",
    "summary",
  ];
  return (
    Object.keys(value).every((k) => allowed.includes(k)) &&
    typeof value.action === "string" &&
    ["create", "update", "close", "reopen", "chat_only"].includes(value.action) &&
    ["workRequestId", "userMessageId", "title", "summary"].every(
      (k) => value[k] === undefined || typeof value[k] === "string",
    ) &&
    (value.outcome === undefined ||
      (value.action === "close" && isWorkRequestOutcome(value.outcome))) &&
    (value.next == null || typeof value.next === "string") &&
    (value.awaitReply == null ||
      typeof value.awaitReply === "boolean" ||
      typeof value.awaitReply === "string")
  );
}

function requestLink(
  state: Pick<import("../orchestrator/state-machine.js").OrchestratorState, "workRequests">,
  key: "threadIds" | "arenaIds" | "planIds",
  id: string,
) {
  const request = Object.values(state.workRequests).find((r) => r[key].includes(id));
  return request ? { workRequestId: request.id } : {};
}

function workRequestTarget(args: Record<string, unknown>) {
  return {
    ...(args.workRequestId !== undefined
      ? { workRequestId: requireNonEmptyString(args, "workRequestId") }
      : {}),
    ...(args.newWorkRequestTitle !== undefined
      ? { newWorkRequestTitle: requireNonEmptyString(args, "newWorkRequestTitle") }
      : {}),
  };
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new Error(`Invalid argument "${key}": expected string`);
  }
  return val;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (
    !Array.isArray(val) ||
    !val.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid argument "${key}": expected array of non-empty strings`,
    );
  }
  return val;
}

function requireStringArray(args: Record<string, unknown>, key: string): string[] {
  const val = args[key];
  if (!Array.isArray(val) || val.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid argument "${key}": expected non-empty array of strings`,
    );
  }
  if (!val.every((item) => typeof item === "string" && item.trim().length > 0)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid argument "${key}": every element must be a non-empty string`,
    );
  }
  return val;
}

const VALID_PLAN_NODE_STAGES = new Set<PlanNodeStage>(["contract", "implement", "audit"]);
const VALID_PLAN_TEMPLATES = new Set<ExecutionPlanTemplate>([
  "custom",
  "parallel_implement",
  "contract_separated",
]);
const VALID_PROOF_MODES = new Set<ProofMode>(["standard", "red_green"]);
const VALID_DECISION_RISK_LEVELS = new Set<DecisionRiskLevel>(["low", "medium", "high"]);
const VALID_ROUTING_SLOT_SET = new Set<string>(ALL_ROUTING_SLOTS);

function parsePlanNodesJson(raw: string, fieldName: string): ExecutionPlanNodeInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid "${fieldName}": must be valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}": expected JSON array`);
  }
  return parsed.map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "${fieldName}[${idx}]": expected object`,
      );
    }
    const nodeId = typeof entry.nodeId === "string" ? entry.nodeId.trim() : "";
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const prompt = typeof entry.prompt === "string" ? entry.prompt.trim() : "";
    const stage = entry.stage;
    if (!nodeId) {
      throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}[${idx}].nodeId"`);
    }
    if (typeof stage !== "string" || !VALID_PLAN_NODE_STAGES.has(stage as PlanNodeStage)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "${fieldName}[${idx}].stage": expected contract | implement | audit`,
      );
    }
    if (!title || !prompt) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "${fieldName}[${idx}]": title and prompt are required`,
      );
    }
    if (
      entry.repoId !== undefined &&
      entry.repoId !== null &&
      (typeof entry.repoId !== "string" || entry.repoId.trim().length === 0)
    ) {
      throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}[${idx}].repoId"`);
    }
    if (
      entry.dependsOn !== undefined &&
      (!Array.isArray(entry.dependsOn) ||
        !entry.dependsOn.every((dep) => typeof dep === "string" && dep.trim().length > 0))
    ) {
      throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}[${idx}].dependsOn"`);
    }
    if (
      entry.scopeHints !== undefined &&
      (!Array.isArray(entry.scopeHints) ||
        !entry.scopeHints.every((hint) => typeof hint === "string"))
    ) {
      throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}[${idx}].scopeHints"`);
    }
    if (entry.lockUpstreamTests !== undefined && typeof entry.lockUpstreamTests !== "boolean") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "${fieldName}[${idx}].lockUpstreamTests"`,
      );
    }
    if (
      entry.requestedSlot !== undefined &&
      entry.requestedSlot !== null &&
      (typeof entry.requestedSlot !== "string" || !VALID_ROUTING_SLOT_SET.has(entry.requestedSlot))
    ) {
      throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}[${idx}].requestedSlot"`);
    }
    if (
      entry.proofMode !== undefined &&
      (typeof entry.proofMode !== "string" || !VALID_PROOF_MODES.has(entry.proofMode as ProofMode))
    ) {
      throw new OrchestratorError("INVALID_STATE", `Invalid "${fieldName}[${idx}].proofMode"`);
    }
    if (
      entry.reproCommandIds !== undefined &&
      (!Array.isArray(entry.reproCommandIds) ||
        !entry.reproCommandIds.every((id) => typeof id === "string" && id.trim().length > 0))
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "${fieldName}[${idx}].reproCommandIds"`,
      );
    }
    const review = entry.review;
    if (review != null && !isValidPlanReview(stage, review)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `INVALID_PLAN_SPEC: Invalid "${fieldName}[${idx}].review"`,
        { reason: "INVALID_PLAN_SPEC" },
      );
    }
    return {
      ...(review !== undefined ? { review } : {}),
      nodeId,
      stage: stage as PlanNodeStage,
      title,
      prompt,
      ...(entry.repoId !== undefined ? { repoId: entry.repoId as string | null } : {}),
      ...(entry.dependsOn !== undefined ? { dependsOn: entry.dependsOn as string[] } : {}),
      ...(entry.scopeHints !== undefined ? { scopeHints: entry.scopeHints as string[] } : {}),
      ...(entry.lockUpstreamTests !== undefined
        ? { lockUpstreamTests: entry.lockUpstreamTests }
        : {}),
      ...(entry.requestedSlot !== undefined
        ? { requestedSlot: entry.requestedSlot as RoutingSlot | null }
        : {}),
      ...(entry.proofMode !== undefined ? { proofMode: entry.proofMode as ProofMode } : {}),
      ...(entry.reproCommandIds !== undefined
        ? { reproCommandIds: entry.reproCommandIds as string[] }
        : {}),
    };
  });
}

function parseDecisionOptionsJson(raw: string): DecisionOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid "optionsJson": must be valid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid "optionsJson": expected non-empty JSON array`,
    );
  }
  return parsed.map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "optionsJson[${idx}]": expected object`,
      );
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const riskLevel = entry.riskLevel;
    if (!id || !label) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "optionsJson[${idx}]": id and label are required`,
      );
    }
    if (
      typeof riskLevel !== "string" ||
      !VALID_DECISION_RISK_LEVELS.has(riskLevel as DecisionRiskLevel)
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "optionsJson[${idx}].riskLevel": expected low | medium | high`,
      );
    }
    if (entry.description !== undefined && typeof entry.description !== "string") {
      throw new OrchestratorError("INVALID_STATE", `Invalid "optionsJson[${idx}].description"`);
    }
    if (entry.consequenceSummary !== undefined && typeof entry.consequenceSummary !== "string") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid "optionsJson[${idx}].consequenceSummary"`,
      );
    }
    if (entry.action !== undefined && typeof entry.action !== "string") {
      throw new OrchestratorError("INVALID_STATE", `Invalid "optionsJson[${idx}].action"`);
    }
    return {
      id,
      label,
      riskLevel: riskLevel as DecisionRiskLevel,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.consequenceSummary !== undefined
        ? { consequenceSummary: entry.consequenceSummary }
        : {}),
      ...(entry.action !== undefined ? { action: entry.action } : {}),
    };
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeToolResult(
  payload: Record<string, unknown>,
  isError = false,
): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  };
}

/**
 * Validates and prepares a short fallback socket directory with `0700` permissions,
 * rejecting symlinks, non-directories, and directories owned by another UID.
 */
export async function ensureSecureFallbackSocketDir(
  resolved: ResolvedDaemonSocketPath,
): Promise<void> {
  if (!resolved.usedShortFallback) {
    return;
  }
  await ensurePrivateDir(resolved.socketDir);
}

/**
 * Unix Domain Socket (`chmod 0600`) server hosting the built-in `"anyprojects"` MCP
 * tunnel (`apps/mcp-bridge` `bridge-cli`) plus socket health checks (`PING`/`HEALTH`).
 *
 * Security Invariant:
 * - Every MCP call is authenticated by a server-issued 256-bit random capability token
 *   resolved strictly to `{ projectId, threadId, role, trustLevel, turnId }`.
 * - Agent-supplied `threadId` arguments are NEVER used as caller identity.
 * - Physically isolated on `mcp.sock`, separate from `control.sock`.
 */
export function validateUdsSocketPathLength(
  sockPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (isWindowsNamedPipePath(sockPath) || platform === "win32") {
    return;
  }
  const maxBytes = platform === "darwin" ? 103 : 107;
  const byteLength = Buffer.byteLength(sockPath, "utf8");
  if (byteLength > maxBytes) {
    throw new Error(
      `Unix domain socket path exceeds ${platform} sun_path limit (${byteLength} > ${maxBytes} bytes): ${sockPath}. Pass a shorter --data-dir (or ANYPROJECTS_DATA_DIR).`,
    );
  }
}

export class UdsMcpServer {
  readonly sockPath: string;
  private privileged?: PrivilegedCommandService;
  private readonly privilegedPlatform: boolean;
  setPrivilegedCommandService(service: PrivilegedCommandService) {
    this.privileged = service;
  }
  privilegedCommandsEnabled(token: string | null) {
    const grant = token && this.tokens.get(token);
    return !!grant && this.privilegedGrant(grant);
  }
  private privilegedGrant(grant: CapabilityTokenGrant) {
    if (
      !this.privilegedPlatform ||
      !this.privileged?.supported ||
      grant.role === "coordinator" ||
      grant.projectId === CHAT_SCOPE
    )
      return false;
    const safeMode = this.getHealth().safeMode;
    if (
      safeMode &&
      typeof safeMode === "object" &&
      "active" in safeMode &&
      safeMode.active === true
    )
      return false;
    const { threadId, projectId, role, turnId } = grant;
    const state = this.commandQueue.getState();
    const thread = state.threads[threadId];
    const intent = this.resolveGrantWorkerIntentRole(grant);
    return (
      this.tokens.get(grant.token) === grant &&
      thread?.projectId === projectId &&
      thread.role === role &&
      !thread.readOnly &&
      thread.status !== "archived" &&
      (role === "chat" ||
        (role === "worker" &&
          (!intent || intent === "implement" || intent === "chore") &&
          thread.routing?.slot !== "review" &&
          thread.routing?.slot !== "explore")) &&
      (!turnId || state.turns[turnId]?.threadId === threadId) &&
      this.resolveEffectiveTrustLevel(grant) === "trusted"
    );
  }
  private async handlePrivilegedTool(
    grant: CapabilityTokenGrant,
    name: string,
    args: Record<string, unknown>,
  ) {
    const deny = (failure: string) => makeToolResult({ failure }, true);
    if (!this.privilegedPlatform || !this.privileged?.supported) return deny("unsupported");
    const { threadId, projectId, turnId } = grant;
    const granted = () => this.privilegedGrant(grant) && grant.turnId === turnId;
    if (!granted()) return deny("forbidden");
    const root = () =>
      this.resolveWorkspaceDir?.(threadId) ??
      this.commandQueue.getState().worktrees[threadId]?.worktreePath ??
      this.resolveDefaultWorkerWorkspaceRootSync(threadId, grant.role, projectId) ??
      undefined;
    try {
      if (name === "request_privileged_command") {
        const result = await this.privileged.request({ threadId, projectId }, args, root, granted);
        return granted() ? makeToolResult({ ...result }, "failure" in result) : deny("forbidden");
      }
      if (
        typeof args.operationId !== "string" ||
        !args.operationId ||
        args.operationId.length > 128 ||
        (args.waitMs !== undefined && typeof args.waitMs !== "number") ||
        Object.keys(args).some((k) => k !== "operationId" && k !== "waitMs")
      )
        return deny("invalid_input");
      const result = await this.privileged.getResult({
        threadId,
        projectId,
        operationId: args.operationId,
        waitMs: args.waitMs ?? 0,
      });
      return granted()
        ? makeToolResult({ ...result }, "ok" in result && !result.ok)
        : deny("forbidden");
    } catch {
      return deny("input_unavailable");
    }
  }
  private readonly mainDb: MainDb;
  private readonly commandQueue: CommandQueue;
  private readonly gitWorktree: GitWorktreeService;
  private readonly getHealth: () => Record<string, unknown>;
  private readonly getPendingNotificationsOverride:
    | ((threadId: string) => readonly InboxNotificationPointer[])
    | undefined;
  private canSpawnWorker: (() => boolean) | undefined;
  private onWorkerFinishCalled:
    | ((workerThreadId: string, turnId: string | null, status: WorkerFinishStatus) => void)
    | undefined;
  private onWorkerPendingLaunch: ((request: PendingWorkerLaunchRequest) => void) | undefined;
  private readonly installedEnginesProvider: (() => Partial<Record<EngineId, boolean>>) | undefined;
  private readonly advertisedModelsProvider: (() => AdvertisedModels) | undefined;
  private readonly modelCatalogProvider: (() => ModelCatalog) | undefined;
  private mediaCasStore: MediaCasStore | undefined;
  private readonly dataDir: string | undefined;
  private onToolActivity: ((threadId: string) => void) | undefined;
  private resolveWorkspaceDir: ((threadId: string) => string | undefined) | undefined;
  private readonly inFlightTurnMedia = new Map<string, { count: number; bytes: number }>();
  private readonly prWatchLocks = new Map<string, Promise<void>>();
  private readonly nextId: () => string;
  private readonly now: () => number;

  private readonly legacyAllowed: boolean;
  private readonly authTimeoutMs: number | undefined;
  private readonly grantsById = new Map<string, CapabilityTokenGrant>();
  private readonly tokens = new Map<string, CapabilityTokenGrant>();
  private readonly tokensByThread = new Map<string, Set<string>>();
  private readonly activeSockets = new Set<Socket>();
  private server: NetServer | null = null;
  private closed = false;

  constructor(options: UdsMcpServerOptions) {
    this.privilegedPlatform = (options.platform ?? process.platform) === "darwin";
    this.sockPath = options.sockPath;
    this.legacyAllowed =
      process.platform !== "win32" &&
      options.platform !== "win32" &&
      !isWindowsNamedPipePath(options.sockPath);
    this.authTimeoutMs = options.authTimeoutMs;
    this.mainDb = options.mainDb;
    this.commandQueue = options.commandQueue;
    this.gitWorktree = options.gitWorktree;
    this.getHealth = options.getHealth ?? (() => ({ ok: true }));
    this.getPendingNotificationsOverride = options.getPendingNotifications;
    this.canSpawnWorker = options.canSpawnWorker;
    this.onWorkerFinishCalled = options.onWorkerFinishCalled;
    this.onWorkerPendingLaunch = options.onWorkerPendingLaunch;
    this.advertisedModelsProvider = options.advertisedModels;
    this.modelCatalogProvider = options.modelCatalog;
    const optInstalled = options.installedEngines;
    this.installedEnginesProvider =
      typeof optInstalled === "function"
        ? optInstalled
        : optInstalled !== undefined
          ? () => optInstalled
          : undefined;
    this.dataDir =
      options.dataDir ??
      (options.mainDb.dbPath !== ":memory:" ? dirname(options.mainDb.dbPath) : undefined);
    this.mediaCasStore =
      options.mediaCasStore ??
      (this.dataDir
        ? new MediaCasStore({ dataDir: this.dataDir, mainDb: this.mainDb })
        : undefined);
    this.resolveWorkspaceDir = options.resolveWorkspaceDir;
    this.nextId = options.nextId ?? (() => ulid());
    this.now = options.now ?? (() => Date.now());
  }

  setMediaCasStore(store: MediaCasStore): void {
    this.mediaCasStore = store;
  }

  setWorkspaceDirResolver(resolver: (threadId: string) => string | undefined): void {
    this.resolveWorkspaceDir = resolver;
  }

  setToolActivityCallback(cb: (threadId: string) => void): void {
    this.onToolActivity = cb;
  }

  setWorkerFinishCallback(
    cb: (workerThreadId: string, turnId: string | null, status: WorkerFinishStatus) => void,
  ): void {
    this.onWorkerFinishCalled = cb;
  }

  setWorkerPendingLaunchCallback(cb: (request: PendingWorkerLaunchRequest) => void): void {
    this.onWorkerPendingLaunch = cb;
  }

  setCanSpawnWorker(guard: () => boolean): void {
    this.canSpawnWorker = guard;
  }

  /**
   * Issues a cryptographically random 256-bit capability token bound server-side to
   * `(projectId, threadId, role, trustLevel, turnId)`.
   */
  issueCapabilityToken(params: {
    readonly projectId: string;
    readonly threadId: string;
    readonly role: ThreadRole;
    readonly workerIntentRole?: WorkerIntentRole;
    readonly trustLevel?: TrustLevel;
    readonly turnId?: string | null;
  }): CapabilityTokenGrant {
    const id = randomBytes(16).toString("hex");
    const token = `${id}.${randomBytes(32).toString("hex")}`;
    const slot =
      params.role === "worker"
        ? this.commandQueue.getState().threads[params.threadId]?.routing?.slot
        : undefined;
    const inferredIntentRole =
      params.workerIntentRole ?? (slot === "review" || slot === "explore" ? slot : undefined);
    const grant: CapabilityTokenGrant = {
      token,
      projectId: params.projectId,
      threadId: params.threadId,
      role: params.role,
      ...(inferredIntentRole !== undefined ? { workerIntentRole: inferredIntentRole } : {}),
      trustLevel:
        params.trustLevel ??
        (params.role === "chat" && coordinatorGroup(this.commandQueue.getState(), params.threadId)
          ? "untrusted"
          : "trusted"),
      turnId: params.turnId ?? null,
      createdAt: this.now(),
    };
    this.grantsById.set(id, grant);
    this.tokens.set(token, grant);
    const set = this.tokensByThread.get(params.threadId) ?? new Set<string>();
    set.add(token);
    this.tokensByThread.set(params.threadId, set);
    return grant;
  }

  /**
   * Updates the active turnId & trustLevel for the single session token.
   */
  updateTokenTurnContext(
    token: string,
    context: { readonly turnId: string | null; readonly trustLevel?: TrustLevel },
  ): void {
    const grant = this.tokens.get(token);
    if (!grant) {
      return;
    }
    grant.turnId = context.turnId;
    if (context.trustLevel !== undefined) {
      grant.trustLevel = context.trustLevel;
    }
    this.privileged?.cancelPendingApprovals(grant.threadId, true);
  }

  /**
   * Updates the active turnId & trustLevel for all tokens issued to `threadId`.
   */
  updateThreadTurnContext(
    threadId: string,
    context: { readonly turnId: string | null; readonly trustLevel?: TrustLevel },
  ): void {
    const tokenSet = this.tokensByThread.get(threadId);
    if (!tokenSet) {
      return;
    }
    for (const token of tokenSet) {
      const grant = this.tokens.get(token);
      if (grant) {
        grant.turnId = context.turnId;
        if (context.trustLevel !== undefined) {
          grant.trustLevel = context.trustLevel;
        }
      }
    }
    this.privileged?.cancelPendingApprovals(threadId, true);
  }

  resolveToken(token: string): CapabilityTokenGrant | undefined {
    return this.tokens.get(token);
  }

  revokeToken(token: string): void {
    const grant = this.tokens.get(token);
    if (!grant) {
      return;
    }
    this.grantsById.delete(token.slice(0, 32));
    this.tokens.delete(token);
    this.privileged?.cancelPendingApprovals(grant.threadId, true);
    const set = this.tokensByThread.get(grant.threadId);
    if (set) {
      set.delete(token);
      if (set.size === 0) {
        this.tokensByThread.delete(grant.threadId);
      }
    }
  }

  revokeThreadTokens(threadId: string): void {
    const set = this.tokensByThread.get(threadId);
    if (!set) {
      return;
    }
    for (const token of set) {
      this.grantsById.delete(token.slice(0, 32));
      this.tokens.delete(token);
    }
    this.tokensByThread.delete(threadId);
    this.privileged?.cancelPendingApprovals(threadId, true);
  }

  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    validateUdsSocketPathLength(this.sockPath);
    if (!isWindowsNamedPipePath(this.sockPath) && existsSync(this.sockPath)) {
      await rm(this.sockPath, { force: true });
    }

    const server = createNetServer((socket) => {
      this.handleSocketConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path: this.sockPath, exclusive: true }, () => {
        server.off("error", reject);
        resolve();
      });
    });

    if (!isWindowsNamedPipePath(this.sockPath)) await chmod(this.sockPath, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.grantsById.clear();
    this.tokens.clear();
    for (const threadId of this.tokensByThread.keys())
      this.privileged?.cancelPendingApprovals(threadId, true);
    this.tokensByThread.clear();
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    if (!isWindowsNamedPipePath(this.sockPath) && existsSync(this.sockPath)) {
      await rm(this.sockPath, { force: true });
    }
  }

  /**
   * Direct in-process dispatcher for a single `McpUdsRequest` (used by UDS socket handler and unit tests).
   */
  async handleRequest(req: McpUdsRequest): Promise<McpUdsResponse> {
    const grant = typeof req.token === "string" ? this.tokens.get(req.token) : undefined;
    const state = grant && this.commandQueue.getState?.();
    const chat = grant?.role === "chat" ? state?.threads[grant.threadId] : undefined;
    if (
      !grant ||
      (grant.projectId === CHAT_SCOPE && grant.role !== "chat") ||
      (grant.role === "chat" && (chat?.role !== "chat" || chat.projectId !== grant.projectId))
    ) {
      return {
        id: req.id,
        error: {
          code: JSONRPC_UNAUTHORIZED,
          message: "Unauthorized: invalid or expired capability token",
        },
      };
    }

    const group = state && coordinatorGroup(state, grant.threadId);
    if (
      group &&
      (grant.role !== "chat" ||
        grant.projectId !== CHAT_SCOPE ||
        !chat?.readOnly ||
        isHidden(group) ||
        isHidden(chat))
    )
      return { id: req.id, error: { code: JSONRPC_FORBIDDEN, message: "forbidden" } };
    const catalogRole = group
      ? "group_coordinator"
      : grant.projectId === CHAT_SCOPE
        ? "unfiled_chat"
        : grant.role;
    const effectiveIntentRole = this.resolveGrantWorkerIntentRole(grant);

    try {
      switch (req.method) {
        case "initialize": {
          return {
            id: req.id,
            result: {
              protocolVersion: ANYPROJECTS_MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: ANYPROJECTS_MCP_SERVER_NAME,
                version: ANYPROJECTS_MCP_SERVER_VERSION,
              },
              instructions:
                getServerInstructionsForRole(catalogRole, effectiveIntentRole) +
                (this.privilegedGrant(grant) ? `\n${PRIVILEGED_COMMAND_RULE}` : ""),
            },
          };
        }

        case "tools/list": {
          return {
            id: req.id,
            result: {
              tools: getToolsForRole(catalogRole, effectiveIntentRole).filter(
                (tool) =>
                  !(
                    tool.name === "request_privileged_command" ||
                    tool.name === "get_privileged_command_result"
                  ) || this.privilegedGrant(grant),
              ),
            },
          };
        }

        case "tools/call": {
          const params = isPlainRecord(req.params) ? req.params : {};
          const toolName = typeof params["name"] === "string" ? params["name"] : "";
          const rawArgs = isPlainRecord(params["arguments"]) ? params["arguments"] : {};
          if (!toolName) {
            return {
              id: req.id,
              error: {
                code: JSONRPC_INVALID_PARAMS,
                message: 'Missing required parameter "name" in tools/call',
              },
            };
          }
          if (!isToolAllowedForRole(catalogRole, toolName, effectiveIntentRole)) {
            return {
              id: req.id,
              error: {
                code: JSONRPC_FORBIDDEN,
                message: `Tool "${toolName}" is not allowed for role "${effectiveIntentRole ?? grant.role}"`,
              },
            };
          }

          this.onToolActivity?.(grant.threadId);
          if (group) {
            try {
              const result = await this.groupTool(grant, group.id, toolName, rawArgs);
              return { id: req.id, result: makeToolResult(result) };
            } catch (error) {
              if (!(error instanceof OrchestratorError))
                return {
                  id: req.id,
                  error: {
                    code: JSONRPC_INTERNAL_ERROR,
                    message: "グループの操作を確定できませんでした",
                  },
                };
              if (error.code !== "FORBIDDEN")
                return {
                  id: req.id,
                  error: {
                    code: JSONRPC_INVALID_PARAMS,
                    message: String(error.details?.reason ?? error.code),
                  },
                };
              return { id: req.id, error: { code: JSONRPC_FORBIDDEN, message: "forbidden" } };
            }
          }
          switch (toolName) {
            case "propose_goal":
            case "propose_subscription":
            case "schedule_followup": {
              try {
                const payload = await this.executeTool(grant, toolName, rawArgs);
                return {
                  id: req.id,
                  result: makeToolResult(
                    this.attachCoordinatorNotifications(grant, payload),
                    false,
                  ),
                };
              } catch (e) {
                if (!(e instanceof OrchestratorError)) throw e;
                return {
                  id: req.id,
                  error: {
                    code: e.code === "FORBIDDEN" ? JSONRPC_FORBIDDEN : JSONRPC_INVALID_PARAMS,
                    message: e.message,
                  },
                };
              }
            }
            case "request_privileged_command":
            case "get_privileged_command_result":
              return {
                id: req.id,
                result: await this.handlePrivilegedTool(grant, toolName, rawArgs),
              };
            case "get_verification_playbook": {
              if (!isPlaybookInput(rawArgs)) {
                return {
                  id: req.id,
                  error: {
                    code: JSONRPC_INVALID_PARAMS,
                    message:
                      "Expected phase assess or implement and a valid layer (required for implement)",
                  },
                };
              }
              const payload = { playbook: getVerificationPlaybook(rawArgs) };
              return {
                id: req.id,
                result: makeToolResult(this.attachCoordinatorNotifications(grant, payload), false),
              };
            }
            default:
              return { id: req.id, result: await this.dispatchToolCall(grant, toolName, rawArgs) };
          }
        }

        default: {
          return {
            id: req.id,
            error: {
              code: JSONRPC_METHOD_NOT_FOUND,
              message: `Method not found: ${String(req.method)}`,
            },
          };
        }
      }
    } catch (err) {
      return {
        id: req.id,
        error: {
          code: JSONRPC_INTERNAL_ERROR,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  // 台帳の出所は capability と起動ターンに束縛し、モデルの申告を使わない。
  private readonly groupLedgers = new WeakMap<
    CapabilityTokenGrant,
    { turnId: string; repoGroupId: string; trust: TrustLevel }
  >();
  private async groupTool(
    grant: CapabilityTokenGrant,
    repoGroupId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { threadId, turnId, trustLevel } = grant;
    const state = this.commandQueue.getState();
    const turn = turnId && state.turns[turnId];
    if (
      !turnId ||
      !turn ||
      turn.threadId !== threadId ||
      turn.triggerKind !== "user" ||
      !["dispatched", "streaming"].includes(turn.status)
    )
      throw new OrchestratorError("FORBIDDEN", "forbidden");
    if (tool === "list_group_projects") {
      const projects = groupProjects(state, repoGroupId);
      this.groupLedgers.set(grant, {
        turnId,
        repoGroupId,
        trust: turn.trustLevel === "trusted" && trustLevel === "trusted" ? "trusted" : "untrusted",
      });
      return { projects };
    }
    // 依存関係は各宛先の範囲で指定する。呼び出し全体に付いた条件を黙って捨てない。
    if (
      "release_gate" in args ||
      (tool !== "create_project_and_dispatch" && ("after" in args || "releaseGate" in args)) ||
      (Array.isArray(args.targets) &&
        args.targets.some((t) => t && typeof t === "object" && "release_gate" in t))
    )
      throw new OrchestratorError("FORBIDDEN", "forbidden");
    const ledger = this.groupLedgers.get(grant);
    const originMessageId = args.originMessageId;
    if (
      !ledger ||
      ledger.turnId !== turnId ||
      ledger.repoGroupId !== repoGroupId ||
      ledger.trust !== "trusted" ||
      trustLevel !== "trusted" ||
      turn.trustLevel !== "trusted" ||
      typeof originMessageId !== "string" ||
      (tool !== "create_project_and_dispatch" &&
        tool !== "send_to_project" &&
        tool !== "propose_project_close")
    )
      throw new OrchestratorError("FORBIDDEN", "forbidden");
    const result = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "GroupCoordinatorAction",
        projectId: GLOBAL_SCOPE,
        repoGroupId,
        threadId,
        turnId,
        originMessageId,
        trustLevel,
        ledgerTrust: ledger.trust,
        tool,
        args,
      },
      beforeCommitHook: () => {
        if (
          this.tokens.get(grant.token) !== grant ||
          grant.turnId !== turnId ||
          grant.trustLevel !== "trusted" ||
          this.groupLedgers.get(grant)?.trust !== "trusted"
        )
          throw new OrchestratorError("FORBIDDEN", "forbidden");
      },
    });
    if (tool === "propose_project_close") return { proposed: true };
    const dispatchId = String(args.dispatchId);
    const deliveries = result.state.groupDispatchReceipts[dispatchId]?.deliveries.map(
      ({ projectId, intakeId }) => ({
        projectId: ledgerProjectId(projectId),
        intakeId,
        holdStatus:
          result.state.projectIntakeReceipts[JSON.stringify([projectId, dispatchId])]?.holdStatus ??
          "ready",
      }),
    );
    return { dispatchId, deliveries };
  }

  private handleSocketConnection(socket: Socket): void {
    this.activeSockets.add(socket);
    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;

    const writeLine = (payload: unknown): void => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(payload)}\n`);
      }
    };

    let boundToken: string | undefined;
    const auth = new ServerHandshake({
      channel: "mcp",
      lookup: (id) => {
        const grant = this.grantsById.get(id);
        return grant ? Buffer.from(grant.token.slice(33), "hex") : undefined;
      },
      write: (line) => socket.write(line),
      expire: () => socket.destroy(),
      timeoutMs: this.authTimeoutMs,
    });
    socket.once("close", () => auth.close());
    const limit = () => (boundToken ? MAX_LINE_BYTES : AUTH_LINE_BYTES);
    const processLine = async (rawLine: string): Promise<void> => {
      const line = rawLine.trim();
      if (line.length === 0) {
        return;
      }
      if (line === "PING" || line === "HEALTH") {
        writeLine(this.getHealth());
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeLine({
          id: null,
          error: { code: JSONRPC_INVALID_REQUEST, message: "Malformed JSON request" },
        });
        return;
      }

      if (
        !isPlainRecord(parsed) ||
        typeof parsed["method"] !== "string" ||
        (boundToken
          ? "token" in parsed
          : typeof parsed["token"] !== "string" || parsed["token"].includes("."))
      ) {
        writeLine({
          id: isPlainRecord(parsed) ? (parsed["id"] ?? null) : null,
          error: { code: JSONRPC_INVALID_REQUEST, message: "Invalid McpUdsRequest envelope" },
        });
        return;
      }

      const request: McpUdsRequest = {
        id:
          typeof parsed["id"] === "string" ||
          typeof parsed["id"] === "number" ||
          parsed["id"] === null
            ? parsed["id"]
            : null,
        token: boundToken ?? String(parsed["token"]),
        method: parsed["method"] as McpUdsRequest["method"],
        ...(isPlainRecord(parsed["params"]) ? { params: parsed["params"] } : {}),
      };

      const response = await this.handleRequest(request);
      writeLine(response);
    };

    socket.on("data", (rawChunk: Buffer | string) => {
      const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      let offset = 0;
      while (offset < chunk.length) {
        const nl = chunk.indexOf(0x0a, offset);
        if (nl === -1) {
          const tail = offset === 0 ? chunk : chunk.subarray(offset);
          pendingBytes += tail.byteLength;
          if (pendingBytes > limit()) {
            pendingChunks.length = 0;
            pendingBytes = 0;
            writeLine({
              id: null,
              error: { code: JSONRPC_INVALID_REQUEST, message: "Request frame exceeds max size" },
            });
            socket.destroySoon();
            return;
          }
          pendingChunks.push(tail);
          return;
        }
        const seg = chunk.subarray(offset, nl);
        let line: string;
        if (pendingChunks.length === 0) {
          if (seg.byteLength > limit()) {
            writeLine({
              id: null,
              error: { code: JSONRPC_INVALID_REQUEST, message: "Request frame exceeds max size" },
            });
            socket.destroySoon();
            return;
          }
          line = seg.toString("utf8");
        } else {
          const totalLen = pendingBytes + seg.byteLength;
          if (totalLen > limit()) {
            pendingChunks.length = 0;
            pendingBytes = 0;
            writeLine({
              id: null,
              error: { code: JSONRPC_INVALID_REQUEST, message: "Request frame exceeds max size" },
            });
            socket.destroySoon();
            return;
          }
          pendingChunks.push(seg);
          line = Buffer.concat(pendingChunks, totalLen).toString("utf8");
          pendingChunks.length = 0;
          pendingBytes = 0;
        }
        offset = nl + 1;
        if (!boundToken) {
          const result = auth.receive(line);
          if (result === "denied" || (result === "legacy" && !this.legacyAllowed)) {
            writeLine({
              kind: "auth.error",
              v: 2,
              error: { code: JSONRPC_UNAUTHORIZED, message: "Unauthorized" },
            });
            socket.destroySoon();
            return;
          }
          if (result !== "legacy") {
            if (result !== "pending") boundToken = this.grantsById.get(result.keyId)?.token;
            continue;
          }
        }
        void processLine(line);
      }
    });

    socket.on("error", () => {
      this.activeSockets.delete(socket);
    });
    socket.on("close", () => {
      this.activeSockets.delete(socket);
    });
  }

  private attachCoordinatorNotifications(
    grant: CapabilityTokenGrant,
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    if (grant.role !== "coordinator") {
      return payload;
    }
    const pending = this.getPendingNotifications(grant.threadId);
    if (pending.length === 0) {
      return payload;
    }
    return {
      ...payload,
      _pendingNotifications: pending,
    };
  }

  private getPendingNotifications(threadId: string): readonly InboxNotificationPointer[] {
    if (this.getPendingNotificationsOverride) {
      return this.getPendingNotificationsOverride(threadId);
    }
    const items = this.commandQueue.getPendingInboxItemsForThread(threadId);
    if (items.length === 0) {
      return [];
    }
    return items
      .filter((i) => i.kind !== "user_message" && i.trustLevel === "trusted")
      .map(buildInboxPointer);
  }

  private async dispatchToolCall(
    grant: CapabilityTokenGrant,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      const payload = await this.executeTool(grant, toolName, args);
      return makeToolResult(this.attachCoordinatorNotifications(grant, payload), false);
    } catch (err) {
      if (err instanceof OrchestratorError) {
        const errorPayload: Record<string, unknown> = {
          error: err.code,
          message: err.message,
          ...(err.details ?? {}),
        };
        return makeToolResult(this.attachCoordinatorNotifications(grant, errorPayload), true);
      }
      const errorPayload: Record<string, unknown> = {
        error: "TOOL_EXECUTION_ERROR",
        message: err instanceof Error ? err.message : String(err),
      };
      return makeToolResult(this.attachCoordinatorNotifications(grant, errorPayload), true);
    }
  }

  private resolveEffectiveTrustLevel(grant: CapabilityTokenGrant): TrustLevel {
    if (grant.trustLevel !== "trusted") return "untrusted";
    const state = this.commandQueue.getState();
    // Worker の作業履歴に対する INV-EVD-004 を、常設の Coordinator に持ち越さない。
    if (grant.role === "coordinator") {
      const activeTurn =
        (grant.turnId ? state.turns[grant.turnId] : undefined) ??
        this.commandQueue.getActiveTurnForThread(grant.threadId);
      return activeTurn?.trustLevel ?? "trusted";
    }
    return resolveThreadTrustLevel(state, grant.threadId, grant.turnId);
  }

  private async executeTool(
    grant: CapabilityTokenGrant,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (
      [
        "append_context_entry",
        "replace_context_section",
        "review_context_proposals",
        "curate_shared_context",
      ].includes(toolName)
    ) {
      if (grant.role !== "coordinator")
        throw new OrchestratorError("FORBIDDEN", "Only the coordinator can change shared context");
      if (this.resolveEffectiveTrustLevel(grant) !== "trusted")
        throw new OrchestratorError(
          "FORBIDDEN",
          "Shared Context mutations are forbidden on untrusted turns",
        );
    }
    switch (toolName) {
      case "curate_shared_context":
        return this.handleCurateContext(grant, args);
      case "update_work_requests": {
        this.requireCoordinatorCaller(grant, toolName);
        const trustLevel = this.resolveEffectiveTrustLevel(grant);
        if (trustLevel !== "trusted")
          throw new OrchestratorError("FORBIDDEN", "Only trusted turns may update work requests");
        if (!Array.isArray(args.updates) || !args.updates.every(isWorkRequestUpdate))
          throw new OrchestratorError("INVALID_INPUT", "Expected an array of updates");
        const result = await this.commandQueue.enqueue({
          source: "external",
          command: {
            type: "UpdateWorkRequests",
            projectId: grant.projectId,
            coordinatorThreadId: grant.threadId,
            coordinatorTurnId: this.resolveCoordinatorTurnId(grant),
            trustLevel,
            updates: args.updates,
          },
        });
        return {
          workRequests: result.events.flatMap((e) =>
            e.eventType === "WorkRequestUpserted" ? [e.payload.workRequest] : [],
          ),
          prompts: result.events.flatMap((e) =>
            e.eventType === "CoordinatorPromptIntakeUpserted" ? [e.payload.intake] : [],
          ),
        };
      }
      case "spawn_worker":
        return this.handleSpawnWorker(grant, args);
      case "fork_arena":
        return this.handleForkArena(grant, args);
      case "list_workers":
        return this.handleListWorkers(grant, args);
      case "inspect_worker":
        return this.handleInspectWorker(grant, args);
      case "steer_worker":
        return this.handleSteerWorker(grant, args);
      case "cancel_worker":
        return this.handleCancelWorker(grant, args);
      case "archive_worker":
        return this.handleArchiveWorker(grant, args);
      case "git_summary":
        return this.handleGitSummary(grant, args);
      case "read_repo_file":
        return this.handleReadRepoFile(grant, args);
      case "git_diff":
        return this.handleGitDiff(grant, args);
      case "list_files":
        return this.handleListFiles(grant, args);
      case "search_files":
        return this.handleSearchFiles(grant, args);
      case "read_shared_context":
        return this.handleReadSharedContext(grant, args);
      case "append_context_entry":
        return this.handleAppendContextEntry(grant, args);
      case "replace_context_section":
        return this.handleReplaceContextSection(grant, args);
      case "review_context_proposals":
        return this.handleReviewContextProposals(grant, args);
      case "submit_plan":
        return this.handleSubmitPlan(grant, args);
      case "propose_plan_patch":
        return this.handleProposePlanPatch(grant, args);
      case "escalate_decision":
        return this.handleEscalateDecision(grant, args);
      case "run_integration_train":
        return this.handleRunIntegrationTrain(grant, args);
      case "get_routing_config":
        return this.handleGetRoutingConfig(grant);
      case "propose_routing_update":
        return this.handleProposeRoutingUpdate(grant, args);
      case "propose_goal":
      case "propose_subscription":
      case "schedule_followup": {
        this.requireCoordinatorCaller(grant, toolName);
        if (this.resolveEffectiveTrustLevel(grant) !== "trusted")
          throw new OrchestratorError("FORBIDDEN", "Trusted Coordinator required");
        const decisionId = this.nextId();
        await this.commandQueue.enqueue({
          source: "external",
          command: {
            type: "CoordinatorRequest",
            tool: toolName,
            projectId: grant.projectId,
            threadId: grant.threadId,
            args,
            decisionId,
          },
        });
        return toolName === "schedule_followup" ? { ok: true } : { decisionId, status: "pending" };
      }
      case "resolve_turn": {
        this.requireCoordinatorCaller(grant, "resolve_turn");
        const turn = this.commandQueue.getActiveTurnForThread(grant.threadId);
        if (!turn || turn.triggerKind === "user" || (grant.turnId && turn.id !== grant.turnId))
          throw new OrchestratorError(
            "INVALID_STATE",
            "resolve_turn requires an active non-user Coordinator turn",
          );
        const { outcome } = args;
        const headline = optionalString(args, "headline"),
          reasonCode = optionalString(args, "reasonCode");
        if (
          (outcome !== "silent" && outcome !== "briefing") ||
          (headline?.length ?? 0) > 200 ||
          (reasonCode?.length ?? 0) > 80
        )
          throw new OrchestratorError("INVALID_STATE", "Invalid resolve_turn arguments");
        await this.commandQueue.enqueue({
          source: "external",
          command: {
            type: "DeclareTurnDisposition",
            projectId: grant.projectId,
            threadId: grant.threadId,
            turnId: turn.id,
            outcome,
            ...(headline ? { headline } : {}),
            ...(reasonCode ? { reasonCode } : {}),
          },
        });
        return { outcome, turnId: turn.id };
      }
      case "watch_github_pr":
        return this.handleWatchGithubPr(grant, args);
      case "finish":
        return this.handleWorkerFinish(grant, args);
      case "checkpoint":
        return this.handleWorkerCheckpoint(grant, args);
      case "propose_context_update":
        return this.handleProposeContextUpdate(grant, args);
      case "submit_review":
        return this.handleSubmitReview(grant, args);
      case "present_interactive":
        return this.handlePresentHtml(grant, args, true);
      case "present_html":
        return this.handlePresentHtml(grant, args);
      case "attach_artifact":
        return this.handleAttachArtifact(grant, args);
      default:
        throw new OrchestratorError("FORBIDDEN", `Unknown MCP tool "${toolName}"`);
    }
  }

  private resolveGrantWorkerIntentRole(grant: CapabilityTokenGrant): WorkerIntentRole | undefined {
    if (grant.workerIntentRole !== undefined) {
      return grant.workerIntentRole;
    }
    if (grant.role !== "worker") {
      return undefined;
    }
    const state = this.commandQueue.getState();
    const thread = state.threads[grant.threadId];
    if (thread?.routing?.slot === "explore") return "explore";
    if (thread?.routing?.slot === "review") {
      return "review";
    }
    if (thread?.planId && thread.planNodeId) {
      const node = state.executionPlanNodes[thread.planId]?.find(
        (n) => n.nodeId === thread.planNodeId,
      );
      if (node?.stage === "audit") {
        return "review";
      }
    }
    return undefined;
  }

  private resolveCoordinatorTurnId(grant: CapabilityTokenGrant): string {
    if (grant.turnId) {
      return grant.turnId;
    }
    const activeTurn = this.commandQueue.getActiveTurnForThread(grant.threadId);
    return activeTurn?.id ?? `mcp-turn-${this.nextId()}`;
  }

  private autoBindReviewTarget(
    projectId: string,
    repoId: string | null,
    baseBranch: string | null,
  ): string | undefined {
    if (!baseBranch) {
      return undefined;
    }
    const normalized = normalizeBranchName(baseBranch);
    if (!normalized) {
      return undefined;
    }
    const state = this.commandQueue.getState();
    for (const tid of this.commandQueue.getThreadIdsForProject(projectId)) {
      const wt = state.worktrees[tid];
      if (!wt?.branchName || wt.repoId !== repoId) {
        continue;
      }
      if (normalizeBranchName(wt.branchName) === normalized) {
        return tid;
      }
    }
    return undefined;
  }

  private collectAuthorFamilies(projectId: string, targetThreadId: string): ModelFamily[] {
    const state = this.commandQueue.getState();
    const target = state.threads[targetThreadId];
    if (!target || target.projectId !== projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `reviewOf thread "${targetThreadId}" not found in project ${projectId}`,
      );
    }
    const families = new Set<ModelFamily>(target.usedFamilies ?? []);
    families.add(inferModelFamily(target.preferredEngine, target.preferredModel));
    if (target.routing) {
      families.add(target.routing.family);
    }
    for (const session of this.mainDb.listEngineSessions(targetThreadId)) {
      families.add(inferModelFamily(session.engine, session.model ?? null));
    }
    return Array.from(families);
  }

  private collectRetryLineage(projectId: string, retryOfThreadId: string): RetryLineageInfo {
    const state = this.commandQueue.getState();
    const prevThread = state.threads[retryOfThreadId];
    if (!prevThread || prevThread.projectId !== projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `retryOf thread "${retryOfThreadId}" not found in project ${projectId}`,
      );
    }
    const latestTurn = this.commandQueue.getLatestTurnForThread(retryOfThreadId);
    let failureKind: RetryLineageInfo["failureKind"] = "none";
    if (latestTurn?.status === "failed") {
      failureKind = retryFailureKind(latestTurn.errorKind);
    } else if (prevThread.status === "failed" || prevThread.status === "blocked") {
      failureKind = "quality";
    }
    return {
      threadId: retryOfThreadId,
      heldSlot: prevThread.routing?.slot ?? null,
      failureKind,
    };
  }

  private async handleSpawnWorker(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const taskTitle = requireNonEmptyString(args, "taskTitle");
    const prompt = requireNonEmptyString(args, "prompt");
    if (args.engine !== undefined || args.model !== undefined || args.effort !== undefined) {
      throw new Error(
        'Direct "engine", "model", and "effort" overrides are removed from spawn_worker; declare "role", "workClass", or explicit "profile" instead',
      );
    }

    const rawRole = optionalString(args, "role") ?? "implement";
    if (!VALID_WORKER_INTENT_ROLES.has(rawRole as WorkerIntentRole)) {
      throw new Error(`Invalid argument "role": "${rawRole}"`);
    }
    const role = rawRole as WorkerIntentRole;

    const rawWorkClass = optionalString(args, "workClass");
    let workClass: WorkerWorkClass = "standard";
    if (rawWorkClass !== undefined) {
      if (!VALID_WORK_CLASSES.has(rawWorkClass as WorkerWorkClass)) {
        throw new Error(`Invalid argument "workClass": "${rawWorkClass}"`);
      }
      workClass = rawWorkClass as WorkerWorkClass;
    }
    if (role !== "implement" && workClass !== "standard") {
      throw new Error('Argument "workClass" is only valid when role="implement"');
    }

    const workClassReason = optionalString(args, "workClassReason")?.trim() ?? null;
    if (workClass !== "standard" && (!workClassReason || workClassReason.length === 0)) {
      throw new Error(`Argument "workClassReason" is required when workClass="${workClass}"`);
    }

    const rawTargetPaths = args.targetPaths;
    let targetPaths: string[] | undefined;
    if (rawTargetPaths !== undefined && rawTargetPaths !== null) {
      if (!Array.isArray(rawTargetPaths) || rawTargetPaths.some((p) => typeof p !== "string")) {
        throw new Error('Invalid argument "targetPaths": expected string[]');
      }
      targetPaths = rawTargetPaths.map((p) => p.trim()).filter((p) => p.length > 0);
    }

    const profileId = optionalString(args, "profile")?.trim() || null;
    const rawBaseBranch = optionalString(args, "baseBranch") ?? null;
    const baseBranch = rawBaseBranch !== null ? rawBaseBranch.trim() : null;
    if (
      rawBaseBranch !== null &&
      (!baseBranch || baseBranch.startsWith("-") || normalizeBranchName(baseBranch).length === 0)
    ) {
      throw new Error('Invalid argument "baseBranch": expected non-empty branch name');
    }

    const requestedReviewOf = optionalString(args, "reviewOf")?.trim() || null;
    if (requestedReviewOf !== null && role !== "review")
      throw new Error('Argument "reviewOf" is only valid when role="review"');
    const retryOfThreadId = optionalString(args, "retryOf")?.trim() || null;

    const stateSnapshot = this.commandQueue.getState();
    const project = stateSnapshot.projects[grant.projectId];
    if (!project) {
      throw new OrchestratorError("NOT_FOUND", `Project ${grant.projectId} not found`);
    }

    if (args.workspace !== undefined && typeof args.workspace !== "boolean") {
      throw new Error("workspace must be a boolean");
    }
    if (args.workspace === true && args.repoId != null)
      throw new Error("Choose workspace or repoId");
    const requestedId =
      args.workspace === true || args.repoId === null ? null : optionalString(args, "repoId");
    let inherited: string | null | undefined;
    for (const id of [requestedReviewOf, retryOfThreadId]) {
      if (!id) continue;
      const source = stateSnapshot.threads[id];
      if (!source || source.projectId !== grant.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${id} not found in project ${grant.projectId}`,
        );
      }
      const target = this.commandQueue.getRepositoryForThread(source, stateSnapshot)?.id ?? null;
      if (
        (inherited !== undefined && target !== inherited) ||
        (requestedId !== undefined && target !== requestedId)
      ) {
        throw new Error("Review and retry Workers must use the original target");
      }
      inherited = target;
    }
    const selectedRepo = this.commandQueue.selectRepository(
      grant.projectId,
      requestedId === undefined ? inherited : requestedId,
      stateSnapshot,
    );
    if (selectedRepo?.kind === "folder" && baseBranch)
      throw new OrchestratorError("INVALID_STATE", "A local folder does not have a base branch.");
    const repoId = selectedRepo?.id ?? null;
    if (repoId === null && baseBranch) throw new Error("A base branch requires a repository");
    const coordinatorTurnId = this.resolveCoordinatorTurnId(grant);
    const promptHash = sha256Hex(prompt);
    const rawIds = args.additionalWriteRepoIds;
    if (
      rawIds !== undefined &&
      (!Array.isArray(rawIds) ||
        (rawIds.length > 0 && (role === "review" || role === "explore")) ||
        rawIds.some(
          (id) =>
            typeof id !== "string" ||
            stateSnapshot.repositories[id]?.projectId !== grant.projectId ||
            stateSnapshot.repositories[id]?.kind !== "folder",
        ))
    )
      throw new OrchestratorError("INVALID_INPUT", "Expected folder IDs");
    const additionalWriteRepoIds =
      rawIds === undefined ? [] : [...new Set<string>(rawIds)].filter((id) => id !== repoId).sort();
    const baseIntent = buildNormalizedSpawnIntentKey({
      repoId,
      role,
      workClass,
      workClassReason,
      ...(targetPaths ? { targetPaths } : {}),
      profileId,
      baseBranch: baseBranch ? normalizeBranchName(baseBranch) : null,
      reviewOfThreadId: requestedReviewOf,
      retryOfThreadId,
    });
    const target = workRequestTarget(args);
    const dedupIntentKey = Object.keys(target).length
      ? JSON.stringify([baseIntent, additionalWriteRepoIds, target])
      : additionalWriteRepoIds.length
        ? JSON.stringify([baseIntent, additionalWriteRepoIds])
        : baseIntent;
    const dedupKey = buildSpawnDedupKey(
      grant.projectId,
      coordinatorTurnId,
      taskTitle,
      promptHash,
      dedupIntentKey,
    );

    const formatExistingWorker = (
      existingBefore: NonNullable<(typeof stateSnapshot.spawnDedupKeys)[string]>,
      snap: typeof stateSnapshot,
    ) => {
      const existingThread = snap.threads[existingBefore.workerThreadId];
      return {
        ...requestLink(snap, "threadIds", existingBefore.workerThreadId),
        workerThreadId: existingBefore.workerThreadId,
        repoId: existingThread?.repoId ?? null,
        taskId: existingBefore.taskId,
        status: existingBefore.status,
        deduplicated: true,
        readOnly: existingThread?.readOnly === true,
        ...(existingBefore.permissionId ? { permissionId: existingBefore.permissionId } : {}),
        ...(existingThread?.routing ? { routing: existingThread.routing } : {}),
      };
    };

    if (this.canSpawnWorker && !this.canSpawnWorker()) {
      throw new CommandQueueError(
        "daemon_draining",
        "Daemon is draining; cannot spawn new workers",
      );
    }
    const existingBefore = stateSnapshot.spawnDedupKeys[dedupKey];
    if (existingBefore) {
      return formatExistingWorker(existingBefore, stateSnapshot);
    }

    const maxAttempts = 3;
    let latestResult: Awaited<ReturnType<CommandQueue["enqueue"]>> | undefined;
    let resolvedReadOnly = role === "review" || role === "explore";
    let resolvedRouting: ReturnType<typeof resolveWorkerRoute> | null = null;
    const workerThreadId = this.nextId();
    const taskId = this.nextId();
    const initialTurnId = this.nextId();
    const initialUserMessageId = this.nextId();
    const permissionId = this.nextId();
    const createdAt = this.now();

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const currentSnapshot = attempt === 0 ? stateSnapshot : this.commandQueue.getState();
      const currentDedup = currentSnapshot.spawnDedupKeys[dedupKey];
      if (currentDedup) {
        return formatExistingWorker(currentDedup, currentSnapshot);
      }
      const currentProject = currentSnapshot.projects[grant.projectId];
      if (!currentProject) {
        throw new OrchestratorError("NOT_FOUND", `Project ${grant.projectId} not found`);
      }

      const reviewOfThreadId =
        requestedReviewOf ??
        (role === "review"
          ? (this.autoBindReviewTarget(grant.projectId, repoId, baseBranch) ?? null)
          : null);
      const authorFamilies =
        role === "review" && reviewOfThreadId
          ? this.collectAuthorFamilies(grant.projectId, reviewOfThreadId)
          : [];
      const retryOf =
        retryOfThreadId !== null
          ? this.collectRetryLineage(grant.projectId, retryOfThreadId)
          : null;

      const routeResult = resolveWorkerRoute({
        role,
        workClass,
        workClassReason,
        ...(targetPaths ? { targetPaths } : {}),
        profileId,
        reviewOfThreadId,
        retryOf,
        authorFamilies,
        preset: currentProject.routingPreset ?? "balanced",
        defaultWorkerEngine: currentProject.defaultWorkerEngine,
        requireIndependentReview: currentProject.requireIndependentReview ?? true,
        ...(currentProject.slotProfileOverrides
          ? { slotProfileOverrides: currentProject.slotProfileOverrides }
          : {}),
        ...(currentProject.slotRouteOverrides
          ? { slotRouteOverrides: currentProject.slotRouteOverrides }
          : {}),
        ...(this.advertisedModelsProvider
          ? { advertisedModels: this.advertisedModelsProvider() }
          : {}),
        engineCircuits: currentSnapshot.engineCircuits,
        ...(this.installedEnginesProvider
          ? { installedEngines: this.installedEnginesProvider() }
          : {}),
        nowMs: this.now(),
      });

      if (!routeResult.ok) {
        throw new OrchestratorError(routeResult.code, routeResult.message, {
          skipped: routeResult.skipped,
          ...(routeResult.validProfiles ? { validProfiles: routeResult.validProfiles } : {}),
        });
      }

      resolvedRouting = routeResult;
      resolvedReadOnly = routeResult.readOnly;
      const { readOnly } = routeResult;
      const routing = {
        ...routeResult.routing,
        ...(role === "review" && reviewOfThreadId && selectedRepo && selectedRepo.kind !== "folder"
          ? await resolveReviewTarget(
              this.commandQueue,
              this.gitWorktree,
              selectedRepo,
              reviewOfThreadId,
            )
          : {}),
      };

      try {
        latestResult = await this.commandQueue.enqueue({
          source: "external",
          command: {
            type: "SpawnWorkerFromMcp",
            ...target,
            ...(additionalWriteRepoIds.length ? { additionalWriteRepoIds } : {}),
            repoId,
            projectId: grant.projectId,
            coordinatorThreadId: grant.threadId,
            coordinatorTurnId,
            callerRole: grant.role,
            trustLevel: grant.trustLevel,
            workerThreadId,
            taskId,
            initialTurnId,
            initialUserMessageId,
            taskTitle,
            prompt,
            promptHash,
            dedupIntentKey,
            engine: routing.engine,
            model: routing.model,
            effort: routing.effort,
            baseBranch,
            origin: "spawned",
            permissionId,
            ...(readOnly
              ? {
                  readOnly: true,
                  requiresDetachedWorktree: repoId !== null && selectedRepo?.kind !== "folder",
                }
              : {}),
            routing,
          },
          beforeCommitHook: (nextState, committedEvents) => {
            if (committedEvents.length === 0) {
              return;
            }
            const entryAfter = nextState.spawnDedupKeys[dedupKey];
            const wId = entryAfter?.workerThreadId ?? workerThreadId;
            const tId = entryAfter?.taskId ?? taskId;
            const st = entryAfter?.status ?? nextState.threads[wId]?.status ?? "running";
            if (st === "queued" || st === "awaiting_permission") {
              this.mainDb.upsertPendingWorkerLaunch({
                workerThreadId: wId,
                projectId: grant.projectId,
                taskId: tId,
                prompt,
                baseBranch: baseBranch ?? null,
                fromCommit: routing.reviewTargetSha ?? null,
                reason: st === "awaiting_permission" ? "untrusted_approval" : "queued",
                permissionId:
                  st === "awaiting_permission" ? (entryAfter?.permissionId ?? null) : null,
                btwMetaJson: null,
                createdAt,
              });
            }
          },
        });
        break;
      } catch (err) {
        if (
          err instanceof OrchestratorError &&
          err.code === "STALE_REVIEW_AUTHOR_HISTORY" &&
          attempt + 1 < maxAttempts
        ) {
          continue;
        }
        throw err;
      }
    }

    if (!latestResult || !resolvedRouting?.ok) {
      throw new OrchestratorError("NO_ROUTE", "Unable to resolve a route for spawn_worker.");
    }

    const entry = latestResult.state.spawnDedupKeys[dedupKey];
    const finalWorkerId = entry?.workerThreadId ?? workerThreadId;
    const finalTaskId = entry?.taskId ?? taskId;
    const finalStatus =
      entry?.status ?? latestResult.state.threads[finalWorkerId]?.status ?? "running";
    const finalPermId = entry?.permissionId ?? null;
    const finalThread = latestResult.state.threads[finalWorkerId];
    const finalRouting = finalThread?.routing ?? resolvedRouting.routing;
    const finalReadOnly = finalThread?.readOnly ?? resolvedReadOnly;
    const deduplicated = latestResult.events.length === 0;

    if (!deduplicated && (finalStatus === "queued" || finalStatus === "awaiting_permission")) {
      this.onWorkerPendingLaunch?.({
        projectId: grant.projectId,
        workerThreadId: finalWorkerId,
        taskId: finalTaskId,
        prompt,
        baseBranch,
        fromCommit: finalRouting.reviewTargetSha ?? null,
        reason: finalStatus === "awaiting_permission" ? "untrusted_approval" : "queued",
        permissionId: finalPermId,
      });
    }

    return {
      ...requestLink(latestResult.state, "threadIds", finalWorkerId),
      workerThreadId: finalWorkerId,
      repoId,
      taskId: finalTaskId,
      status: finalStatus,
      deduplicated,
      readOnly: finalReadOnly,
      routing: finalRouting,
      ...(finalPermId ? { permissionId: finalPermId } : {}),
    };
  }

  private async handleForkArena(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestTrustLevel = grant.trustLevel;
    const requestTurnId = grant.turnId;
    if (
      this.resolveEffectiveTrustLevel(grant) === "trusted" &&
      this.commandQueue.getActiveTurnForThread(grant.threadId)?.triggerKind === "subscription"
    )
      throw new OrchestratorError(
        "INVALID_STATE",
        "Background turns may start only one Worker at a time",
      );
    const taskTitle = requireNonEmptyString(args, "taskTitle");
    const prompt = requireNonEmptyString(args, "prompt");
    const rawBaseBranch = optionalString(args, "baseBranch") ?? null;
    const baseBranch = rawBaseBranch !== null ? normalizeBranchName(rawBaseBranch) : null;
    if (
      rawBaseBranch !== null &&
      (!baseBranch || baseBranch.length === 0 || baseBranch.startsWith("-"))
    ) {
      throw new Error('Invalid argument "baseBranch": expected non-empty branch name');
    }
    const rawEngines = args["engines"];

    if (!Array.isArray(rawEngines) || rawEngines.length === 0) {
      throw new Error('Invalid argument "engines": expected non-empty array of engine IDs');
    }
    const engines: EngineId[] = [];
    for (const item of rawEngines) {
      if (typeof item !== "string" || !VALID_ENGINES.has(item as EngineId)) {
        throw new Error(`Invalid engine in "engines": ${String(item)}`);
      }
      engines.push(item as EngineId);
    }

    const state = this.commandQueue.getState();
    const sourceThread = state.threads[grant.threadId];
    const requestedRepoId = optionalString(args, "repoId");
    const workspace = optionalBoolean(args, "workspace");
    if (workspace && requestedRepoId !== undefined)
      throw new Error("Choose either workspace or repoId");
    const repos = this.commandQueue
      .getRepositoriesForProject(grant.projectId)
      .filter((r) => r.kind !== "folder");
    const repo = workspace
      ? undefined
      : requestedRepoId === undefined
        ? (repos.find((r) => r.isPrimary) ?? repos[0])
        : this.commandQueue.selectRepository(grant.projectId, requestedRepoId, state);
    if (repo?.kind === "folder")
      throw new OrchestratorError(
        "INVALID_STATE",
        "Local folders do not support Compare. Choose a Git repository.",
      );
    if (!repo && baseBranch !== null) throw new Error("Workspace Compare cannot use a base branch");
    const sourceRepo = sourceThread
      ? this.commandQueue.getRepositoryForThread(sourceThread, state)
      : undefined;
    const useSource = repo && sourceThread && sourceRepo?.id === repo.id;
    const hasExplicitBaseBranch = baseBranch !== null;
    let effectiveBaseBranch = baseBranch ?? repo?.defaultBaseBranch ?? "main";
    const coordinatorTurnId = requestTurnId ?? this.resolveCoordinatorTurnId(grant);
    const buildForkDedupKey = (canonicalRef: string): string =>
      sha256Hex(
        JSON.stringify({
          kind: "fork_arena",
          ...workRequestTarget(args),
          repoId: repo?.id ?? null,
          projectId: grant.projectId,
          turnId: coordinatorTurnId,
          taskTitle,
          prompt,
          engines,
          explicitBaseBranch: hasExplicitBaseBranch,
          canonicalBaseRef: canonicalRef,
        }),
      );
    const formatExistingFork = (
      existing: (typeof state.arenas)[string],
      latestState: typeof state,
    ) => ({
      ...requestLink(latestState, "arenaIds", existing.id),
      arenaGroupId: existing.id,
      workerThreadIds: existing.workerThreadIds,
      baseCommit: existing.baseCommit,
      contextVersion: existing.contextVersion,
      deduplicated: true,
      tasks: existing.workerThreadIds.map((wid, idx) => {
        const eng = existing.engines[idx] ?? engines[idx] ?? "claude";
        const assignedTask = this.commandQueue.getAssignedTaskForThread(wid, grant.projectId);
        const st = latestState.threads[wid]?.status ?? "running";
        return { workerThreadId: wid, taskId: assignedTask?.id ?? wid, engine: eng, status: st };
      }),
    });

    const trimmedRawBase = rawBaseBranch?.trim() ?? "";
    if (
      hasExplicitBaseBranch &&
      (trimmedRawBase.startsWith("refs/heads/") || trimmedRawBase.startsWith("refs/remotes/"))
    ) {
      const preKey = buildForkDedupKey(trimmedRawBase);
      const preMatch = this.commandQueue.findArenaByDedupKey(grant.projectId, preKey);
      if (preMatch) {
        return formatExistingFork(preMatch, state);
      }
    }

    const preGitSourceSeq = hasExplicitBaseBranch ? 0 : this.mainDb.readLatestSeq(grant.projectId);
    const preGitSharedContextState = hasExplicitBaseBranch
      ? null
      : this.mainDb.readSharedContextState(grant.projectId);

    let baseCommit = "";
    let baseRemoteRef: string | null = null;
    if (hasExplicitBaseBranch && rawBaseBranch !== null) {
      if (repo && existsSync(repo.rootPath)) {
        try {
          const target = await this.gitWorktree.resolveBranchStartTarget(
            repo.rootPath,
            rawBaseBranch,
          );
          baseCommit = target.commit;
          effectiveBaseBranch = target.baseBranch;
          baseRemoteRef = target.remoteTrackingRef;
        } catch (err) {
          const fallbackKeys =
            trimmedRawBase.startsWith("refs/heads/") || trimmedRawBase.startsWith("refs/remotes/")
              ? [buildForkDedupKey(trimmedRawBase)]
              : [
                  buildForkDedupKey(`refs/heads/${effectiveBaseBranch}`),
                  buildForkDedupKey(`refs/remotes/${effectiveBaseBranch}`),
                ];
          const latestOnErr = this.commandQueue.getState();
          let existingOnErr: (typeof latestOnErr.arenas)[string] | undefined;
          for (const key of fallbackKeys) {
            existingOnErr = this.commandQueue.findArenaByDedupKey(grant.projectId, key);
            if (existingOnErr) break;
          }
          if (existingOnErr) {
            return formatExistingFork(existingOnErr, latestOnErr);
          }
          const msg = err instanceof Error ? err.message : String(err);
          throw new OrchestratorError(
            "INVALID_STATE",
            `Failed to resolve explicit baseBranch ${JSON.stringify(effectiveBaseBranch)}: ${msg}`,
          );
        }
      }
    } else if (repo && existsSync(repo.rootPath)) {
      const candidates = useSource
        ? [sourceThread.latestCheckpointRef, state.worktrees[grant.threadId]?.baseCommit]
        : [];
      for (const candidate of candidates) {
        if (!candidate || candidate.trim().length === 0) {
          continue;
        }
        const resolved = await this.gitWorktree
          .resolveCommit(repo.rootPath, candidate)
          .catch(() => null);
        if (resolved) {
          baseCommit = resolved;
          break;
        }
      }
      if (!baseCommit) {
        try {
          const target = await this.gitWorktree.resolveBranchStartTarget(
            repo.rootPath,
            effectiveBaseBranch,
          );
          baseCommit = target.commit;
          effectiveBaseBranch = target.baseBranch;
          baseRemoteRef = target.remoteTrackingRef;
        } catch {
          baseCommit =
            (await this.gitWorktree.resolveCommit(repo.rootPath, "HEAD").catch(() => null)) ?? "";
        }
      }
    } else {
      baseCommit = useSource
        ? (sourceThread.latestCheckpointRef ?? state.worktrees[grant.threadId]?.baseCommit ?? "")
        : "";
    }

    if (repo && !baseCommit)
      throw new OrchestratorError("INVALID_STATE", "Cannot resolve Git Compare base commit");
    const canonicalBaseRef = baseRemoteRef ?? `refs/heads/${effectiveBaseBranch}`;
    const arenaDedupKey = buildForkDedupKey(canonicalBaseRef);

    if (this.canSpawnWorker && !this.canSpawnWorker()) {
      throw new CommandQueueError(
        "daemon_draining",
        "Daemon is draining; cannot start a new Arena",
      );
    }
    const latestStateAfterGit = this.commandQueue.getState();
    const existingBefore = this.commandQueue.findArenaByDedupKey(grant.projectId, arenaDedupKey);
    if (existingBefore) {
      return formatExistingFork(existingBefore, latestStateAfterGit);
    }

    const arenaCreatedAt = this.now();
    const sourceSeq = hasExplicitBaseBranch
      ? this.mainDb.readLatestSeq(grant.projectId)
      : preGitSourceSeq;
    const sharedContextState =
      preGitSharedContextState ?? this.mainDb.readSharedContextState(grant.projectId);
    const contextVersion = sharedContextState.version;
    const contextSnapshotSha256 =
      sharedContextState.snapshotText !== null
        ? this.mainDb.putBlob(sharedContextState.snapshotText, "text/markdown", arenaCreatedAt)
            .sha256
        : null;

    const arenaGroupId = this.nextId();
    const workerThreadIds = engines.map(() => this.nextId());
    const initialTurnIds = engines.map(() => this.nextId());
    const initialUserMessageIds = engines.map(() => this.nextId());
    const taskIds = engines.map(() => this.nextId());
    const permissionId = this.nextId();

    const res = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "StartArena",
        coordinatorTurnId,
        ...workRequestTarget(args),
        repoId: repo?.id ?? null,
        projectId: grant.projectId,
        arenaGroupId,
        sourceThreadId: grant.threadId,
        sourceSeq,
        title: taskTitle,
        prompt,
        baseCommit,
        contextVersion,
        contextSnapshotSha256,
        engines,
        workerThreadIds,
        initialTurnIds,
        initialUserMessageIds,
        taskIds,
        ...(repo ? { baseBranch: effectiveBaseBranch } : {}),
        ...(baseRemoteRef ? { baseRemoteRef } : {}),
        dedupKey: arenaDedupKey,
        trustLevel: requestTrustLevel,
        permissionId,
        ...(requestTurnId ? { sourceTurnId: requestTurnId } : {}),
      },
      beforeCommitHook: (nextState, committedEvents) => {
        if (committedEvents.length === 0) {
          return;
        }
        const directArena = nextState.arenas[arenaGroupId];
        const createdArena =
          directArena?.projectId === grant.projectId && directArena.dedupKey === arenaDedupKey
            ? directArena
            : (Object.values(nextState.arenas).find(
                (a) => a.projectId === grant.projectId && a.dedupKey === arenaDedupKey,
              ) ?? directArena);
        const persistedWorkerIds = createdArena?.workerThreadIds ?? workerThreadIds;
        for (let idx = 0; idx < persistedWorkerIds.length; idx += 1) {
          const wId = persistedWorkerIds[idx] as string;
          const st = nextState.threads[wId]?.status;
          if (st === "queued" || st === "awaiting_permission") {
            const expectedTaskId = taskIds[idx];
            const expectedTask =
              expectedTaskId !== undefined ? nextState.tasks[expectedTaskId] : undefined;
            const assignedTask =
              expectedTask?.projectId === grant.projectId && expectedTask.assignedThreadId === wId
                ? expectedTask
                : Object.values(nextState.tasks).find(
                    (t) => t.projectId === grant.projectId && t.assignedThreadId === wId,
                  );
            this.mainDb.upsertPendingWorkerLaunch({
              workerThreadId: wId,
              projectId: grant.projectId,
              taskId: assignedTask?.id ?? (taskIds[idx] as string) ?? wId,
              prompt,
              baseBranch: repo ? effectiveBaseBranch : null,
              ...(baseRemoteRef ? { baseRemoteRef } : {}),
              fromCommit: baseCommit || null,
              reason: st === "awaiting_permission" ? "untrusted_approval" : "queued",
              permissionId: st === "awaiting_permission" ? permissionId : null,
              btwMetaJson: null,
              createdAt: arenaCreatedAt,
            });
          }
        }
      },
    });

    const deduplicated = res.events.length === 0;
    const resolvedArena =
      this.commandQueue.findArenaByDedupKey(grant.projectId, arenaDedupKey) ??
      res.state.arenas[arenaGroupId];
    const finalArenaId = resolvedArena?.id ?? arenaGroupId;
    const finalWorkerIds = resolvedArena?.workerThreadIds ?? workerThreadIds;

    const tasks: Array<{
      readonly workerThreadId: string;
      readonly taskId: string;
      readonly engine: EngineId;
      readonly status: ThreadStatus;
    }> = finalWorkerIds.map((workerThreadId, idx) => {
      const engine = (resolvedArena?.engines[idx] ?? engines[idx] ?? "claude") as EngineId;
      const candidateTask = this.commandQueue.getAssignedTaskForThread(workerThreadId);
      const assignedTask =
        candidateTask && candidateTask.projectId === grant.projectId ? candidateTask : undefined;
      const taskId = assignedTask?.id ?? (taskIds[idx] as string) ?? workerThreadId;
      const status = res.state.threads[workerThreadId]?.status ?? "running";

      if (!deduplicated && (status === "queued" || status === "awaiting_permission")) {
        this.onWorkerPendingLaunch?.({
          projectId: grant.projectId,
          workerThreadId,
          taskId,
          prompt,
          baseBranch: repo ? effectiveBaseBranch : null,
          ...(baseRemoteRef ? { baseRemoteRef } : {}),
          fromCommit: baseCommit || null,
          reason: status === "awaiting_permission" ? "untrusted_approval" : "queued",
          permissionId: status === "awaiting_permission" ? permissionId : null,
        });
      }

      return { workerThreadId, taskId, engine, status };
    });

    return {
      ...requestLink(res.state, "arenaIds", finalArenaId),
      arenaGroupId: finalArenaId,
      workerThreadIds: finalWorkerIds,
      baseCommit: resolvedArena?.baseCommit ?? baseCommit,
      contextVersion: resolvedArena?.contextVersion ?? contextVersion,
      deduplicated,
      tasks,
    };
  }

  private handleListWorkers(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const statusFilter = optionalString(args, "statusFilter");
    const state = this.commandQueue.getState();
    const matchingThreads: NonNullable<(typeof state.threads)[string]>[] = [];
    for (const tid of this.commandQueue.getThreadIdsForProject(grant.projectId)) {
      const t = state.threads[tid];
      if (t?.role !== "worker") {
        continue;
      }
      if (statusFilter && t.status !== statusFilter) {
        continue;
      }
      matchingThreads.push(t);
    }
    if (matchingThreads.length > 1) {
      matchingThreads.sort((a, b) => a.createdAt - b.createdAt);
    }
    const workers = matchingThreads.map((t) => ({
      workerThreadId: t.id,
      repoId: t.repoId ?? null,
      title: t.title,
      engine: t.preferredEngine,
      status: t.status,
      revision: t.revision,
      arenaGroupId: t.arenaGroupId,
      latestCheckpointSummary: t.latestCheckpointSummary,
      finishSummary: t.finishSummary,
      conflictThreadIds: t.conflictThreadIds,
      hasConflicts: t.conflictThreadIds.length > 0,
    }));

    return {
      workers,
      repositories: this.commandQueue.describeProjectFolders(grant.projectId),
    };
  }

  private async resolveReviewTree(
    state: ReturnType<CommandQueue["getState"]>,
    threadId: string,
    provided?: string,
  ): Promise<string | null> {
    const thread = state.threads[threadId];
    const repo = thread?.repoId ? state.repositories[thread.repoId] : undefined;
    if (repo?.kind === "folder") return null;
    if (!repo || repo.projectId !== thread?.projectId) return provided || null;
    const worktree = state.worktrees[threadId] ?? this.mainDb.getThreadWorktree(threadId, repo.id);
    const path = worktree?.repoId === repo.id ? worktree.worktreePath : undefined;
    if (provided) {
      return (
        (await this.gitWorktree.resolveTreeHash(
          path && existsSync(path) ? path : repo.rootPath,
          provided,
        )) ?? provided
      );
    }
    if (thread.latestCheckpointRef) {
      const tree = await this.gitWorktree.resolveTreeHash(
        repo.rootPath,
        thread.latestCheckpointRef,
      );
      if (tree) return tree;
    }
    return path ? this.gitWorktree.resolveTreeHash(path, "HEAD") : null;
  }

  private async handleInspectWorker(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const workerThreadId = requireNonEmptyString(args, "workerThreadId");
    const includeDiffStat = args["includeDiffStat"] === true;

    const state = this.commandQueue.getState();
    const worker = state.threads[workerThreadId];
    if (!worker || worker.projectId !== grant.projectId || worker.role !== "worker") {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Worker thread ${workerThreadId} not found in project ${grant.projectId}`,
      );
    }

    const recentMessages = this.mainDb.listRecentMessageExcerptsForThread(workerThreadId, 5, 400);

    let diffStat: { readonly stat: string; readonly changedFiles: readonly string[] } | undefined;
    if (includeDiffStat) {
      const worktree =
        state.worktrees[workerThreadId] ?? this.mainDb.getThreadWorktree(workerThreadId);
      const repo = worker.repoId ? state.repositories[worker.repoId] : undefined;
      if (
        repo &&
        repo.kind !== "folder" &&
        (!worktree || worktree.repoId === repo.id) &&
        existsSync(repo.rootPath)
      ) {
        const baseCommit = worktree?.baseCommit ?? repo.defaultBaseBranch;
        const headRef = worker.latestCheckpointRef ?? worktree?.branchName ?? "HEAD";
        try {
          diffStat = await this.gitWorktree.getDiffStat({
            repoPath: repo.rootPath,
            baseCommit,
            headRef,
          });
        } catch {
          diffStat = { stat: "", changedFiles: [] };
        }
      }
    }

    const mediaArtifacts = this.mainDb
      .listMediaArtifactsByThread(workerThreadId, undefined, 50)
      .map((artifact) => ({
        id: artifact.id,
        kind: artifact.kind,
        relativePath: artifact.relativePath,
        label: artifact.label ?? null,
        mimeType: artifact.mimeType,
        byteLength: artifact.byteLength,
        width: artifact.width ?? null,
        height: artifact.height ?? null,
        durationMs: artifact.durationMs ?? null,
        trustLevel: artifact.trustLevel,
        availability: artifact.availability,
        source: artifact.source,
        createdAt: artifact.createdAt,
      }));

    return {
      workerThreadId: worker.id,
      repoId: worker.repoId ?? null,
      title: worker.title,
      engine: worker.preferredEngine,
      status: worker.status,
      revision: worker.revision,
      finishSummary: worker.finishSummary,
      finishNextSteps: worker.finishNextSteps,
      latestCheckpointSummary: worker.latestCheckpointSummary,
      latestCheckpointRef: worker.latestCheckpointRef,
      targetTreeHash: await this.resolveReviewTree(state, workerThreadId),
      conflictThreadIds: worker.conflictThreadIds,
      recentMessages,
      mediaArtifacts,
      ...(diffStat !== undefined ? { diffStat } : {}),
    };
  }

  private async handleSteerWorker(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const workerThreadId = requireNonEmptyString(args, "workerThreadId");
    const feedbackPrompt = requireNonEmptyString(args, "feedbackPrompt");

    const state = this.commandQueue.getState();
    const worker = state.threads[workerThreadId];
    if (!worker || worker.projectId !== grant.projectId || worker.role !== "worker") {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Worker thread ${workerThreadId} not found in project ${grant.projectId}`,
      );
    }

    const pendingRepairDecision = Object.values(state.decisions).find(
      (dec) =>
        dec.status === "pending" &&
        dec.kind === "repair_exhausted" &&
        dec.threadId === workerThreadId,
    );
    if (pendingRepairDecision) {
      throw new OrchestratorError(
        "REPAIR_DECISION_PENDING",
        `Cannot steer worker ${workerThreadId} while pending repair_exhausted decision ${pendingRepairDecision.id} requires human resolution`,
        { decisionId: pendingRepairDecision.id },
      );
    }

    const turnId = this.nextId();
    const userMessageId = this.nextId();

    try {
      await this.commandQueue.enqueue({
        source: "external",
        command: {
          type: "SteerWorker",
          ...workRequestTarget(args),
          coordinatorTurnId: this.resolveCoordinatorTurnId(grant),
          projectId: grant.projectId,
          workerThreadId,
          turnId,
          userMessageId,
          feedbackPrompt,
          coordinatorThreadId: grant.threadId,
        },
      });
    } catch (err) {
      if (
        err instanceof OrchestratorError &&
        err.code === "FORBIDDEN" &&
        err.details?.["reason"] === "REPAIR_DECISION_PENDING"
      ) {
        throw new OrchestratorError("REPAIR_DECISION_PENDING", err.message, err.details);
      }
      throw err;
    }

    const candidateTask = this.commandQueue.getAssignedTaskForThread(workerThreadId);
    const assignedTask =
      candidateTask && candidateTask.projectId === grant.projectId ? candidateTask : undefined;
    if (assignedTask && assignedTask.status === "review") {
      await this.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "UpdateTaskStatus",
          projectId: grant.projectId,
          taskId: assignedTask.id,
          status: "in_progress",
        },
      });
    }

    return {
      ...requestLink(this.commandQueue.getState(), "threadIds", workerThreadId),
      workerThreadId,
      turnId,
      status: "running",
    };
  }

  private async handleCancelWorker(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const workerThreadId = requireNonEmptyString(args, "workerThreadId");
    const reason = requireNonEmptyString(args, "reason");

    const state = this.commandQueue.getState();
    const worker = state.threads[workerThreadId];
    if (!worker || worker.projectId !== grant.projectId || worker.role !== "worker") {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Worker thread ${workerThreadId} not found in project ${grant.projectId}`,
      );
    }

    const activeTurn = this.commandQueue.getActiveTurnForThread(workerThreadId);
    if (!activeTurn) {
      return {
        workerThreadId,
        cancelled: false,
        turnId: null,
        reason,
      };
    }

    await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "CancelTurn",
        projectId: grant.projectId,
        threadId: workerThreadId,
        turnId: activeTurn.id,
        reason,
      },
    });

    return {
      workerThreadId,
      cancelled: true,
      turnId: activeTurn.id,
      reason,
    };
  }

  private async handleArchiveWorker(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (grant.role !== "coordinator") {
      throw new OrchestratorError(
        "FORBIDDEN",
        'Tool "archive_worker" is restricted to Coordinator',
      );
    }
    if (this.resolveEffectiveTrustLevel(grant) !== "trusted") {
      throw new OrchestratorError(
        "FORBIDDEN",
        'Tool "archive_worker" is blocked on untrusted Coordinator turns',
      );
    }

    const allCompleted = optionalBoolean(args, "allCompleted") === true;
    const rawIds = optionalString(args, "workerThreadId");
    if (
      args.taskOutcome !== undefined &&
      (args.taskOutcome !== "merged" || allCompleted || !rawIds?.trim() || rawIds.includes(","))
    )
      throw new OrchestratorError(
        "INVALID_INPUT",
        "taskOutcome requires one explicit workerThreadId and merged",
      );
    const state = this.commandQueue.getState();

    const targetIds: string[] = [];
    const seen = new Set<string>();
    const addId = (id: string): void => {
      const trimmed = id.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        targetIds.push(trimmed);
      }
    };

    const skippedUnmergedThreadIds: string[] = [];
    if (allCompleted) {
      const activeArenaWorkerIds = new Set<string>();
      for (const arena of Object.values(state.arenas)) {
        if (
          arena.projectId === grant.projectId &&
          (arena.status === "running" || arena.status === "ready")
        ) {
          for (const wid of arena.workerThreadIds) {
            activeArenaWorkerIds.add(wid);
          }
        }
      }
      for (const tid of this.commandQueue.getThreadIdsForProject(grant.projectId)) {
        const th = state.threads[tid];
        if (
          th &&
          th.role === "worker" &&
          th.status === "completed" &&
          !activeArenaWorkerIds.has(th.id)
        ) {
          if (hasInflightVerificationForThread(state, th.id)) {
            skippedUnmergedThreadIds.push(th.id);
            continue;
          }
          const safeToAutoArchive =
            isWorkerThreadAdopted(state, grant.projectId, th) ||
            th.readOnly === true ||
            // リポジトリ未割当の Worker は専用ディレクトリにしか成果が残らない。
            (th.repoId != null && !state.worktrees[th.id] && !th.requiresWorktree);
          if (safeToAutoArchive) {
            addId(th.id);
          } else {
            skippedUnmergedThreadIds.push(th.id);
          }
        }
      }
    }

    if (rawIds) {
      for (const part of rawIds.split(",")) {
        addId(part);
      }
    }

    if (targetIds.length === 0) {
      return {
        archivedThreadIds: [],
        count: 0,
        skippedUnmergedThreadIds,
        preservedBranchThreadIds: [],
        message:
          skippedUnmergedThreadIds.length > 0
            ? "No eligible completed Workers to archive. Unadopted workspaces and Workers with pending verification were skipped."
            : "No eligible workers to archive.",
      };
    }

    const res = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ArchiveWorkers",
        ...(args.taskOutcome === "merged"
          ? { taskOutcome: "merged" as const, trustLevel: "trusted" as const }
          : {}),
        projectId: grant.projectId,
        threadIds: targetIds,
      },
    });

    const archivedThreadIds = res.events
      .filter(
        (ev): ev is Extract<typeof ev, { eventType: "ThreadStatusChanged" }> =>
          ev.eventType === "ThreadStatusChanged" && ev.payload.status === "archived",
      )
      .map((ev) => ev.payload.threadId);
    const preservedBranchThreadIds = res.outboxEffects
      .filter(
        (fx): fx is Extract<typeof fx, { effectType: "REMOVE_WORKTREE" }> =>
          fx.effectType === "REMOVE_WORKTREE" && fx.payload.preserveBranch === true,
      )
      .map((fx) => fx.payload.threadId);
    const worktreeRemovalsQueued = res.outboxEffects.filter(
      (fx) => fx.effectType === "REMOVE_WORKTREE",
    ).length;

    return {
      archivedThreadIds,
      count: archivedThreadIds.length,
      worktreeRemovalsQueued,
      skippedUnmergedThreadIds,
      preservedBranchThreadIds,
    };
  }

  private inspectionRepo(grant: CapabilityTokenGrant, requested?: string) {
    const caller = this.commandQueue.getState().threads[grant.threadId];
    if (requested === undefined && caller?.role === "worker")
      return this.commandQueue.getRepositoryForThread(caller);
    const id = requested ?? caller?.repoId;
    if (id == null) return this.commandQueue.getPrimaryRepositoryForProject(grant.projectId);
    const repo = this.commandQueue.selectRepository(grant.projectId, id);
    if (!repo) throw new OrchestratorError("NOT_FOUND", "Unknown repository");
    return repo;
  }
  private async handleGitSummary(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (grant.role !== "chat") this.requireRepositoryReader(grant, "git_summary");
    const refRange = optionalString(args, "refRange");
    const rawMaxCommits = args["maxCommits"];
    const maxCommits =
      typeof rawMaxCommits === "number" && Number.isFinite(rawMaxCommits)
        ? rawMaxCommits
        : undefined;

    const requestedRepoId = optionalString(args, "repoId");
    const repo = this.inspectionRepo(grant, requestedRepoId);
    if (repo?.kind === "folder")
      throw new OrchestratorError(
        "INVALID_STATE",
        `Folder "${repo.rootPath}" is attached as a local folder without Git; use list_files or search_files instead`,
      );
    if (!repo || !existsSync(repo.rootPath)) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Connected repository not found for project ${grant.projectId}`,
      );
    }

    const summary = await this.gitWorktree.getGitSummary({
      repoPath: repo.rootPath,
      ...(refRange !== undefined ? { refRange } : {}),
      ...(maxCommits !== undefined ? { maxCommits } : {}),
    });

    return {
      log: summary.log,
      diffStat: summary.diffStat,
      statusShort: summary.statusShort,
    };
  }

  private async handleGitDiff(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireRepositoryReader(grant, "git_diff");
    const baseRef = requireNonEmptyString(args, "baseRef");
    const targetRef = optionalString(args, "targetRef");
    const pathFilter = optionalString(args, "path");
    const statOnly = optionalBoolean(args, "statOnly");
    const maxBytes = optionalBoundedInt(args, "maxBytes", 1024, 262_144, 65_536);
    const requestedRepoId = optionalString(args, "repoId");

    const state = this.commandQueue.getState();
    const callerThread = state.threads[grant.threadId];
    const repo = this.inspectionRepo(grant, requestedRepoId);
    if (repo?.kind === "folder")
      throw new OrchestratorError(
        "INVALID_STATE",
        `Folder "${repo.rootPath}" is attached as a local folder without Git; use list_files or search_files instead`,
      );
    if (!repo || !existsSync(repo.rootPath)) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Connected repository not found for project ${grant.projectId}`,
      );
    }

    const isReviewer =
      grant.role === "worker" && this.resolveGrantWorkerIntentRole(grant) === "review";
    let effectiveTargetRef = targetRef;
    if (isReviewer && targetRef === undefined) {
      const reviewTargetId = callerThread?.routing?.reviewOfThreadId;
      const reviewTarget = reviewTargetId ? state.threads[reviewTargetId] : undefined;
      if (callerThread?.routing?.reviewTargetSha && callerThread.repoId === repo.id) {
        effectiveTargetRef = callerThread.routing.reviewTargetSha;
      } else if (
        reviewTarget &&
        reviewTarget.projectId === grant.projectId &&
        reviewTarget.repoId === repo.id
      ) {
        effectiveTargetRef =
          reviewTarget.latestCheckpointRef ??
          state.worktrees[reviewTarget.id]?.branchName ??
          undefined;
      }
      if (!effectiveTargetRef?.trim()) {
        throw new OrchestratorError(
          "INVALID_STATE",
          'Cannot resolve review target. Pass an explicit "targetRef" to git_diff.',
        );
      }
    }

    const callerWorktree = state.worktrees[grant.threadId];
    const own =
      callerWorktree?.repoId === repo.id &&
      existsSync(callerWorktree.worktreePath) &&
      (await realpath(callerWorktree.worktreePath)) !== (await realpath(repo.rootPath))
        ? callerWorktree
        : null;
    const routing = callerThread?.repoId === repo.id ? callerThread.routing : undefined;
    const resolveRef = async (ref: string) => {
      if (ref === "HEAD") {
        const head =
          routing?.reviewTargetSha ??
          (own ? await this.gitWorktree.resolveCommit(own.worktreePath, "HEAD") : null) ??
          (repo.defaultBaseBranch !== "HEAD"
            ? await this.gitWorktree.resolveBranchStartCommit(repo.rootPath, repo.defaultBaseBranch)
            : null);
        if (!head) throw new Error("No assigned HEAD or base branch");
        return head;
      }
      return this.gitWorktree.resolveInspectionRevision(
        repo.rootPath,
        ref,
        [routing?.reviewTargetSha, routing?.reviewTargetTreeHash, own?.baseCommit].filter(
          (v): v is string => !!v,
        ),
        (id) => state.threads[id]?.projectId === grant.projectId,
      );
    };
    const diffRepoPath = repo.rootPath;
    const result = await this.gitWorktree.getGitDiff({
      repoPath: diffRepoPath,
      baseRef: await resolveRef(baseRef),
      targetRef: await resolveRef(effectiveTargetRef ?? "HEAD"),
      ...(pathFilter !== undefined ? { path: pathFilter } : {}),
      ...(statOnly !== undefined ? { statOnly } : {}),
      maxBytes,
    });
    return {
      baseSha: result.baseSha,
      targetSha: result.targetSha,
      targetTreeHash: await this.gitWorktree.resolveTreeHash(diffRepoPath, result.targetSha),
      diff: result.diff,
      truncated: result.truncated,
      byteLength: result.byteLength,
    };
  }

  private async resolveReadableTarget(
    grant: CapabilityTokenGrant,
    requestedRepoId: string | undefined,
    rawSubpath: string | undefined,
  ): Promise<{
    readonly repoId: string | null;
    readonly realRoot: string;
    readonly normalizedSubpath: string | null;
    readonly realTarget: string;
    readonly isFile: boolean;
  }> {
    const repo = this.inspectionRepo(grant, requestedRepoId);

    let rawRoot: string | undefined;
    if (repo) {
      const state = this.commandQueue.getState();
      const worktree =
        state.worktrees[grant.threadId] ?? this.mainDb.getThreadWorktree(grant.threadId, repo.id);
      rawRoot =
        worktree && worktree.repoId === repo.id && existsSync(worktree.worktreePath)
          ? worktree.worktreePath
          : repo.rootPath;
    } else {
      rawRoot =
        this.resolveWorkspaceDir?.(grant.threadId) ??
        this.resolveDefaultWorkerWorkspaceRootSync(grant.threadId, grant.role, grant.projectId) ??
        undefined;
    }

    if (
      !rawRoot ||
      !existsSync(rawRoot) ||
      (repo?.kind === "folder" && !isCurrentLocalFolder(repo))
    ) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Readable repository or workspace not found for project ${grant.projectId}`,
      );
    }

    const realRoot = await resolveCanonicalRoot(rawRoot, { rejectSymlinkRoot: true });
    if (!realRoot) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Readable root directory is unavailable or symlinked for project ${grant.projectId}`,
      );
    }

    const trimmedSubpath = rawSubpath?.trim().replace(/\/+$/, "") ?? "";
    if (trimmedSubpath === "" || trimmedSubpath === ".") {
      return {
        repoId: repo?.id ?? null,
        realRoot,
        normalizedSubpath: null,
        realTarget: realRoot,
        isFile: false,
      };
    }

    const normalizedSubpath = normalizeVerifiedRelativePath(trimmedSubpath);
    if (!normalizedSubpath) {
      if (trimmedSubpath.split("/").some(isControlKeyName)) {
        throw new OrchestratorError("FORBIDDEN", SECRET_PATH_DENIAL);
      }
      throw new Error(
        `Invalid argument "path": expected repository-relative path without traversal`,
      );
    }

    if (isSecretRepositoryPath(normalizedSubpath))
      throw new OrchestratorError("FORBIDDEN", SECRET_PATH_DENIAL);
    const candidate = join(realRoot, normalizedSubpath);
    if (!isPathStrictlyInside(candidate, realRoot)) {
      throw new OrchestratorError("FORBIDDEN", `Path escapes root directory: ${normalizedSubpath}`);
    }

    let targetStat: Awaited<ReturnType<typeof lstat>>;
    let realTarget: string;
    try {
      targetStat = await lstat(candidate);
      realTarget = await realpath(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new OrchestratorError("NOT_FOUND", `Path not found: ${normalizedSubpath}`);
      }
      throw err;
    }

    if (
      targetStat.isSymbolicLink() ||
      realTarget !== candidate ||
      !isPathStrictlyInside(realTarget, realRoot)
    ) {
      throw new OrchestratorError(
        "FORBIDDEN",
        `Refusing symlinked path or ancestor: ${normalizedSubpath}`,
      );
    }

    if (!targetStat.isDirectory() && !targetStat.isFile()) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Path "${normalizedSubpath}" is neither a regular file nor a directory`,
      );
    }

    return {
      repoId: repo?.id ?? null,
      realRoot,
      normalizedSubpath,
      realTarget,
      isFile: targetStat.isFile(),
    };
  }

  private async handleReadRepoFile(grant: CapabilityTokenGrant, args: Record<string, unknown>) {
    this.requireRepositoryReader(grant, "read_repo_file");
    const path = normalizeVerifiedRelativePath(typeof args.path === "string" ? args.path : "");
    if (!path || isSecretRepositoryPath(path))
      throw new OrchestratorError("FORBIDDEN", SECRET_PATH_DENIAL);
    const startLine = args.startLine === undefined ? 1 : args.startLine;
    const end = args.endLine === undefined ? Number.MAX_SAFE_INTEGER : args.endLine;
    if (
      typeof startLine !== "number" ||
      typeof end !== "number" ||
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(end) ||
      startLine < 1 ||
      end < startLine
    )
      throw new Error("Invalid line range");
    const state = this.commandQueue.getState(),
      caller = state.threads[grant.threadId];
    const requested = optionalString(args, "repoId");
    const repo = this.inspectionRepo(grant, requested);
    if (args.ref === null) throw new Error("Invalid ref");
    let ref = optionalString(args, "ref");
    const wt = repo ? this.mainDb.getThreadWorktree(grant.threadId, repo.id) : undefined;
    const route = caller?.repoId === repo?.id ? caller?.routing : undefined;
    let content: string;
    let resolvedCommitSha: string | null = null,
      blobOid: string | null = null;
    const own =
      repo &&
      wt &&
      existsSync(wt.worktreePath) &&
      (await realpath(wt.worktreePath)) !== (await realpath(repo.rootPath))
        ? wt.worktreePath
        : null;
    if (repo && repo.kind !== "folder" && (ref !== undefined || route?.reviewTargetSha || !own)) {
      ref ??= route?.reviewTargetSha ?? "HEAD";
      const revision =
        ref !== "HEAD"
          ? ref
          : (route?.reviewTargetSha ??
            (own ? await this.gitWorktree.resolveCommit(own, "HEAD") : null) ??
            (repo.defaultBaseBranch === "HEAD"
              ? null
              : await this.gitWorktree.resolveBranchStartCommit(
                  repo.rootPath,
                  repo.defaultBaseBranch,
                )));
      if (!revision) throw new Error("No assigned HEAD or base branch");
      ({ content, resolvedCommitSha, blobOid } = await this.gitWorktree.readRepositoryBlob(
        repo.rootPath,
        path,
        revision,
        [
          route?.reviewTargetSha,
          route?.reviewTargetTreeHash,
          wt?.baseCommit,
          ref === "HEAD" ? revision : null,
        ].filter((v): v is string => !!v),
        (tid) => state.threads[tid]?.projectId === grant.projectId,
      ));
    } else {
      if (ref !== undefined) throw new Error("ref requires a Git repository");
      const root =
        repo?.kind === "folder"
          ? isCurrentLocalFolder(repo)
            ? repo.rootPath
            : undefined
          : (wt?.worktreePath ??
            this.resolveWorkspaceDir?.(grant.threadId) ??
            this.resolveDefaultWorkerWorkspaceRootSync(
              grant.threadId,
              grant.role,
              grant.projectId,
            ));
      const rootDir = root && (await resolveCanonicalRoot(root, { rejectSymlinkRoot: true }));
      if (!rootDir) throw new Error("Workspace unavailable");
      const file = await openVerifiedFile({
        rootDir,
        relativePath: path,
        maxBytes: 32 * 1024 * 1024,
        minBytes: 0,
        requireCanonicalRoot: true,
      });
      if (!file.ok) throw new Error("File unavailable");
      try {
        content = await file.handle.readFile("utf8");
      } finally {
        await file.handle.close();
      }
    }
    if (content.includes("\0")) throw new Error("Binary file");
    // 改行が多いファイルでも、要求範囲外の行を配列に展開しない。
    let totalLines = 0;
    const requestedLast = Math.min(end, startLine + 799);
    let from = content.length,
      to = content.length;
    for (let offset = 0; offset < content.length; ) {
      totalLines++;
      if (totalLines === startLine) from = offset;
      const newline = content.indexOf("\n", offset);
      if (newline < 0) break;
      if (
        totalLines === requestedLast ||
        (newline === content.length - 1 && totalLines < requestedLast)
      )
        to = newline;
      offset = newline + 1;
    }
    const last = Math.min(totalLines, requestedLast);
    const slice = content.slice(from, to);
    const bytes = Buffer.from(slice);
    let limit = Math.min(bytes.length, 131072);
    while (limit < bytes.length && ((bytes[limit] ?? 0) & 192) === 128) limit--;
    const result = bytes.toString("utf8", 0, limit);
    return {
      repoId: repo?.id ?? null,
      path,
      ref: ref ?? null,
      resolvedCommitSha,
      blobOid,
      startLine,
      endLine: last < startLine ? last : startLine + result.split("\n").length - 1,
      totalLines,
      truncated: limit < bytes.length || last < Math.min(totalLines, end),
      content: result,
    };
  }

  private async handleListFiles(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireRepositoryReader(grant, "list_files");
    const requestedRepoId = optionalString(args, "repoId");
    const rawSubpath = optionalString(args, "path");
    const maxDepth = optionalBoundedInt(
      args,
      "maxDepth",
      1,
      LIST_FILES_MAX_DEPTH,
      LIST_FILES_DEFAULT_MAX_DEPTH,
    );
    const maxEntries = optionalBoundedInt(
      args,
      "maxEntries",
      1,
      LIST_FILES_MAX_ENTRIES,
      LIST_FILES_DEFAULT_MAX_ENTRIES,
    );
    const includeHidden = optionalBoolean(args, "includeHidden") ?? false;

    const target = await this.resolveReadableTarget(grant, requestedRepoId, rawSubpath);
    if (!includeHidden && target.normalizedSubpath && hasHiddenSegment(target.normalizedSubpath)) {
      throw new OrchestratorError(
        "FORBIDDEN",
        `Hidden path requires includeHidden: true: ${target.normalizedSubpath}`,
      );
    }
    if (target.isFile) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Path "${target.normalizedSubpath}" is a file; expected a directory`,
      );
    }

    const traversed = await traverseDirectoryNoSymlinks(target.realTarget, {
      maxDepth,
      maxEntries: Math.min(maxEntries * 4, 4000),
      timeoutMs: LIST_FILES_TIMEOUT_MS,
      excludeDirNames: DEFAULT_READ_EXCLUDE_DIRS,
      excludeHiddenDirs: !includeHidden,
      truncateOnMaxDepth: true,
    });

    const files: string[] = [];
    let hitEntryCap = false;
    for (const entry of traversed.files) {
      const fullRel = target.normalizedSubpath
        ? `${target.normalizedSubpath}/${entry.relativePath}`
        : entry.relativePath;
      if (isSecretRepositoryPath(fullRel) || (!includeHidden && hasHiddenSegment(fullRel))) {
        continue;
      }
      if (files.length >= maxEntries) {
        hitEntryCap = true;
        break;
      }
      files.push(fullRel);
    }

    return {
      repoId: target.repoId,
      rootPath: target.realRoot,
      path: target.normalizedSubpath ?? ".",
      files,
      count: files.length,
      truncated: traversed.truncated || hitEntryCap,
    };
  }

  private async handleSearchFiles(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireRepositoryReader(grant, "search_files");
    const query = requireNonEmptyString(args, "query");
    if (query.length > SEARCH_FILES_MAX_QUERY_LENGTH) {
      throw new Error(
        `Invalid argument "query": length must not exceed ${SEARCH_FILES_MAX_QUERY_LENGTH} characters`,
      );
    }
    const requestedRepoId = optionalString(args, "repoId");
    const rawSubpath = optionalString(args, "path");
    const caseSensitive = optionalBoolean(args, "caseSensitive") ?? false;
    const maxResults = optionalBoundedInt(
      args,
      "maxResults",
      1,
      SEARCH_FILES_MAX_RESULTS,
      SEARCH_FILES_DEFAULT_MAX_RESULTS,
    );
    const includeHidden = optionalBoolean(args, "includeHidden") ?? false;

    const target = await this.resolveReadableTarget(grant, requestedRepoId, rawSubpath);
    if (!includeHidden && target.normalizedSubpath && hasHiddenSegment(target.normalizedSubpath)) {
      throw new OrchestratorError(
        "FORBIDDEN",
        `Hidden path requires includeHidden: true: ${target.normalizedSubpath}`,
      );
    }
    const deadline = Date.now() + SEARCH_FILES_TOTAL_TIMEOUT_MS;
    const needle = caseSensitive ? query : query.toLowerCase();

    const candidateRelPaths: string[] = [];
    let truncated = false;
    if (target.isFile && target.normalizedSubpath) {
      candidateRelPaths.push(target.normalizedSubpath);
    } else {
      const traversed = await traverseDirectoryNoSymlinks(target.realTarget, {
        maxDepth: LIST_FILES_MAX_DEPTH,
        maxEntries: 2000,
        timeoutMs: SEARCH_FILES_TRAVERSAL_TIMEOUT_MS,
        excludeDirNames: DEFAULT_READ_EXCLUDE_DIRS,
        excludeHiddenDirs: !includeHidden,
        truncateOnMaxDepth: true,
      });
      truncated = traversed.truncated;
      for (const entry of traversed.files) {
        const fullRel = target.normalizedSubpath
          ? `${target.normalizedSubpath}/${entry.relativePath}`
          : entry.relativePath;
        if (isSecretRepositoryPath(fullRel) || (!includeHidden && hasHiddenSegment(fullRel))) {
          continue;
        }
        candidateRelPaths.push(fullRel);
      }
    }

    const matches: Array<{ readonly file: string; readonly line: number; readonly text: string }> =
      [];
    let searchedFiles = 0;
    let skippedFiles = 0;
    type SkipReason = "too_large" | "binary" | "unreadable";
    const skippedFileDetails: { file: string; reason: SkipReason }[] = [];
    function recordSkip(file: string, reason: SkipReason) {
      skippedFiles += 1;
      if (skippedFileDetails.length < MAX_SKIPPED_FILE_DETAILS)
        skippedFileDetails.push({ file, reason });
    }

    for (const relPath of candidateRelPaths) {
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      const opened = await openVerifiedFile({
        rootDir: target.realRoot,
        relativePath: relPath,
        maxBytes: SEARCH_FILES_MAX_FILE_BYTES,
        minBytes: 1,
        requireCanonicalRoot: true,
      });
      if (!opened.ok) {
        recordSkip(relPath, opened.reason === "too_large" ? "too_large" : "unreadable");
        continue;
      }
      let buf: Buffer;
      try {
        buf = await opened.handle.readFile();
      } catch {
        recordSkip(relPath, "unreadable");
        continue;
      } finally {
        await opened.handle.close().catch(() => undefined);
      }

      const probeLen = Math.min(buf.length, SEARCH_FILES_BINARY_PROBE_BYTES);
      if (buf.subarray(0, probeLen).includes(0)) {
        recordSkip(relPath, "binary");
        continue;
      }

      searchedFiles += 1;
      const text = buf.toString("utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        const haystack = caseSensitive ? line : line.toLowerCase();
        if (haystack.includes(needle)) {
          matches.push({
            file: relPath,
            line: i + 1,
            text:
              line.length > SEARCH_FILES_MAX_LINE_CHARS
                ? `${line.slice(0, SEARCH_FILES_MAX_LINE_CHARS)}…`
                : line,
          });
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
        }
      }
    }

    return {
      repoId: target.repoId,
      rootPath: target.realRoot,
      path: target.normalizedSubpath ?? ".",
      query,
      matches,
      searchedFiles,
      skippedFiles,
      ...(skippedFiles > 0 ? { skippedFileDetails } : {}),
      truncated,
    };
  }

  private handleReadSharedContext(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const docName = requireNonEmptyString(args, "docName") as SharedContextDocName;
    if (!VALID_CONTEXT_DOCS.has(docName)) {
      throw new Error(`Invalid docName "${docName}"`);
    }

    const shared = this.mainDb.readSharedContext(grant.projectId, docName);
    const doc = shared.docs[docName];

    if (docName === "goal" || docName === "architecture") {
      return {
        docName,
        version: doc?.version ?? 0,
        overallVersion: shared.overallVersion,
        sections: doc?.sections ?? [],
        ...(shared.group?.architecture ? { group: shared.group.architecture } : {}),
      };
    }

    const entries = shared.entries.filter((e) => e.docName === docName);
    return {
      docName,
      version: doc?.version ?? 0,
      overallVersion: shared.overallVersion,
      entries,
      ...(shared.group?.discoveries ? { group: shared.group.discoveries } : {}),
    };
  }

  private async handleAppendContextEntry(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (grant.role !== "coordinator")
      throw new OrchestratorError("FORBIDDEN", "Only the coordinator can change shared context");
    const docName = requireNonEmptyString(args, "docName") as SharedContextEntryDocName;
    if (!VALID_ENTRY_DOCS.has(docName)) {
      throw new Error(`Invalid docName "${docName}": expected "decisions" or "discoveries"`);
    }
    const title = requireNonEmptyString(args, "title");
    const body = requireNonEmptyString(args, "body");
    const entryId = this.nextId();

    const res = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "AppendContextEntry",
        projectId: grant.projectId,
        entryId,
        docName,
        authorRole: grant.role,
        sourceThreadId: grant.threadId,
        title,
        body,
      },
    });

    const shared = res.state.sharedContextByProject[grant.projectId];
    return {
      entryId,
      docName,
      docVersion: shared?.docs[docName]?.version ?? 1,
      contextVersion: shared?.overallVersion ?? 1,
    };
  }

  private async handleReplaceContextSection(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (grant.role !== "coordinator")
      throw new OrchestratorError("FORBIDDEN", "Only the coordinator can change shared context");
    const docName = requireNonEmptyString(args, "docName");
    if (docName !== "architecture") {
      throw new OrchestratorError(
        "FORBIDDEN",
        "Only architecture may be proposed. Goal is user-only.",
      );
    }
    const sectionId = requireNonEmptyString(args, "sectionId");
    const heading = requireNonEmptyString(args, "heading");
    const body = requireNonEmptyString(args, "body");
    const expectedVersion = args["expectedVersion"];
    if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion)) {
      throw new Error('Invalid argument "expectedVersion": expected integer');
    }

    return this.handleCurateContext(
      grant,
      { summary: heading, sectionUpserts: [{ sectionId, heading, body }] },
      expectedVersion,
    );
  }

  private async handleCurateContext(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
    expectedArchVersion?: number,
  ) {
    function items(key: string): Record<string, unknown>[] {
      const value = args[key];
      if (value === undefined) return [];
      if (
        !Array.isArray(value) ||
        !value.every((v) => v && typeof v === "object" && !Array.isArray(v))
      )
        throw new OrchestratorError("INVALID_STATE", `Invalid ${key}`);
      return value;
    }
    const summary = requireNonEmptyString(args, "summary");
    const sectionUpserts = items("sectionUpserts").map((s) => ({
      sectionId: requireNonEmptyString(s, "sectionId"),
      heading: requireNonEmptyString(s, "heading"),
      body: requireNonEmptyString(s, "body"),
    }));
    const entryRetirements = items("entryRetirements").map(
      (r): SharedContextCurationEntryRetirement => {
        const reason = requireNonEmptyString(r, "reason");
        if (
          reason !== "absorbed" &&
          reason !== "superseded" &&
          reason !== "implemented" &&
          reason !== "obsolete"
        )
          throw new OrchestratorError("INVALID_STATE", "Unknown retirement reason");
        return {
          entryId: requireNonEmptyString(r, "entryId"),
          reason,
          absorbedInto: r["absorbedInto"] == null ? null : requireNonEmptyString(r, "absorbedInto"),
        };
      },
    );
    const proposalId = this.nextId();
    const res = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ProposeContextCuration",
        projectId: grant.projectId,
        proposerThreadId: grant.threadId,
        proposalId,
        summary,
        sectionUpserts,
        entryRetirements,
        ...(expectedArchVersion !== undefined ? { expectedArchVersion } : {}),
      },
    });
    const shared = res.state.sharedContextByProject[grant.projectId];
    return {
      proposalId,
      status: "pending",
      version: shared?.docs.architecture?.version ?? 0,
      contextVersion: shared?.overallVersion ?? 0,
    };
  }

  private async handleReviewContextProposals(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (grant.role !== "coordinator")
      throw new OrchestratorError("FORBIDDEN", "Only the coordinator can change shared context");
    const proposalId = requireNonEmptyString(args, "proposalId");
    const decision = requireNonEmptyString(args, "decision");
    if (decision !== "accept" && decision !== "reject") {
      throw new Error(`Invalid decision "${decision}": expected "accept" or "reject"`);
    }

    const res = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ReviewContextProposal",
        projectId: grant.projectId,
        proposalId,
        decision,
        reviewerRole: grant.role,
        reviewerThreadId: grant.threadId,
      },
    });

    const shared = res.state.sharedContextByProject[grant.projectId];
    return {
      proposalId,
      decision,
      status: decision === "accept" ? "accepted" : "rejected",
      contextVersion: shared?.overallVersion ?? 0,
    };
  }

  private async handleWorkerFinish(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const status = requireNonEmptyString(args, "status") as WorkerFinishStatus;
    if (!VALID_FINISH_STATUSES.has(status)) {
      throw new Error(`Invalid finish status "${status}"`);
    }
    const summary = requireNonEmptyString(args, "summary");
    const nextSteps = optionalString(args, "nextSteps") ?? null;

    await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "RecordWorkerFinished",
        projectId: grant.projectId,
        workerThreadId: grant.threadId,
        turnId: grant.turnId,
        status,
        summary,
        nextSteps,
      },
    });

    this.onWorkerFinishCalled?.(grant.threadId, grant.turnId, status);

    return {
      ok: true,
      workerThreadId: grant.threadId,
      status,
      summary,
      ...(nextSteps !== null ? { nextSteps } : {}),
    };
  }

  private async handleWorkerCheckpoint(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const summary = requireNonEmptyString(args, "summary");
    const nextSteps = requireNonEmptyString(args, "nextSteps");

    await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "RecordWorkerCheckpoint",
        projectId: grant.projectId,
        workerThreadId: grant.threadId,
        turnId: grant.turnId,
        summary,
        nextSteps,
      },
    });

    return {
      ok: true,
      workerThreadId: grant.threadId,
      summary,
      nextSteps,
    };
  }

  private async handleProposeContextUpdate(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const thread = this.commandQueue.getState().threads[grant.threadId];
    if (thread?.readOnly === true) {
      throw new OrchestratorError("FORBIDDEN", "Read-only threads cannot propose context updates");
    }
    const targetDoc = requireNonEmptyString(args, "targetDoc") as SharedContextProposalTargetDoc;
    if (!VALID_PROPOSAL_DOCS.has(targetDoc)) {
      throw new Error(
        `Invalid targetDoc "${targetDoc}": expected "architecture", "decisions", or "discoveries"`,
      );
    }
    const title = requireNonEmptyString(args, "title");
    const body = requireNonEmptyString(args, "body");
    const proposalId = this.nextId();

    await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ProposeContextUpdate",
        trustLevel: this.resolveEffectiveTrustLevel(grant),
        projectId: grant.projectId,
        proposalId,
        workerThreadId: grant.threadId,
        targetDoc,
        title,
        body,
      },
    });

    return {
      ok: true,
      proposalId,
      targetDoc,
      status: "pending",
    };
  }

  private async handleSubmitReview(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.resolveGrantWorkerIntentRole(grant) !== "review") {
      throw new OrchestratorError(
        "FORBIDDEN",
        'Tool "submit_review" is only allowed for review workers',
      );
    }
    const targetThreadId = requireNonEmptyString(args, "targetThreadId");
    const rawVerdict = requireNonEmptyString(args, "verdict") as ReviewVerdictKind;
    if (!VALID_REVIEW_VERDICTS.has(rawVerdict)) {
      throw new Error(
        `Invalid verdict "${rawVerdict}": expected "approve", "request_changes", or "comment"`,
      );
    }
    const summary = requireNonEmptyString(args, "summary");
    const rawFindingsJson = optionalString(args, "findingsJson");
    let findings: ReviewFinding[] = [];
    if (rawFindingsJson !== undefined && rawFindingsJson.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawFindingsJson);
      } catch {
        throw new Error('Invalid argument "findingsJson": must be valid JSON array');
      }
      if (!Array.isArray(parsed)) {
        throw new Error('Invalid argument "findingsJson": expected a JSON array');
      }
      findings = parsed.map((item, idx) => {
        if (!isPlainRecord(item)) {
          throw new Error(`Invalid finding at index ${idx}: expected object`);
        }
        const severity = item["severity"];
        if (
          typeof severity !== "string" ||
          !VALID_FINDING_SEVERITIES.has(severity as ReviewFinding["severity"])
        ) {
          throw new Error(`Invalid finding severity at index ${idx}: ${String(severity)}`);
        }
        const message = item["message"];
        if (typeof message !== "string" || message.trim().length === 0) {
          throw new Error(`Invalid finding message at index ${idx}: expected non-empty string`);
        }
        const file = typeof item["file"] === "string" ? item["file"] : undefined;
        const line =
          typeof item["line"] === "number" && Number.isInteger(item["line"])
            ? item["line"]
            : undefined;
        const suggestion = typeof item["suggestion"] === "string" ? item["suggestion"] : undefined;
        return {
          severity: severity as ReviewFinding["severity"],
          message,
          ...(file !== undefined ? { file } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(suggestion !== undefined ? { suggestion } : {}),
        };
      });
    }

    const state = this.commandQueue.getState();
    const reviewerThread = state.threads[grant.threadId];
    const targetThread = state.threads[targetThreadId];
    if (!reviewerThread || reviewerThread.projectId !== grant.projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Reviewer thread ${grant.threadId} not found in project ${grant.projectId}`,
      );
    }
    if (!targetThread || targetThread.projectId !== grant.projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Target thread ${targetThreadId} not found in project ${grant.projectId}`,
      );
    }

    const route = reviewerThread.routing;
    const explicit = optionalString(args, "targetTreeHash");
    if (route?.reviewOfThreadId && route.reviewOfThreadId !== targetThreadId)
      throw new OrchestratorError("FORBIDDEN", "Review target mismatch");
    if (
      route?.reviewTargetTreeHash &&
      explicit !== undefined &&
      explicit !== route.reviewTargetTreeHash
    )
      throw new OrchestratorError("INVALID_STATE", "STALE_REVIEW_TREE");
    const targetTreeHash =
      route?.reviewTargetTreeHash ??
      (await this.resolveReviewTree(state, targetThreadId, explicit?.trim()));
    if (!targetTreeHash) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot resolve targetTreeHash for ${targetThreadId} from latestCheckpointRef or worktree HEAD`,
      );
    }
    const reviewerFamily =
      reviewerThread.routing?.family ??
      inferModelFamily(reviewerThread.preferredEngine, reviewerThread.preferredModel);
    const authorFamilies = this.collectAuthorFamilies(grant.projectId, targetThreadId);
    const independence = authorFamilies.includes(reviewerFamily) ? "degraded" : "independent";
    const verdictId = this.nextId();

    await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "RecordReviewVerdict",
        projectId: grant.projectId,
        repoId: targetThread.repoId ?? null,
        verdictId,
        reviewerThreadId: grant.threadId,
        targetThreadId,
        targetTreeHash,
        verdict: rawVerdict,
        independence,
        reviewerFamily,
        summary,
        findings,
      },
    });

    return {
      ok: true,
      verdictId,
      targetThreadId,
      targetTreeHash,
      verdict: rawVerdict,
      independence,
      reviewerFamily,
    };
  }

  private resolveDefaultWorkerWorkspaceRootSync(
    threadId: string,
    role: ThreadRole,
    projectId: string,
  ): string | null {
    const baseDataDir = this.mediaCasStore?.dataDir ?? this.dataDir;
    if (!baseDataDir) {
      return null;
    }
    const root = resolve(baseDataDir);
    const thread = this.commandQueue.getState().threads[threadId];
    if (thread?.origin === "arena" && thread.repoId === null)
      return join(root, "workspaces", projectId, threadId);
    if (role === "chat" || projectId === CHAT_SCOPE) {
      return join(root, "chats", threadId, "workspace");
    }
    return join(
      root,
      "projects",
      projectId,
      ...(role === "coordinator" ? ["workspace"] : ["workers", threadId]),
    );
  }

  private async handlePresentHtml(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
    interactive = false,
  ) {
    const { projectId, threadId } = grant;
    const thread = this.commandQueue.getState().threads[threadId];
    const turn = this.commandQueue.getActiveTurnForThread(threadId);
    if (
      !this.dataDir ||
      !thread ||
      thread.projectId !== projectId ||
      thread.role !== grant.role ||
      this.resolveGrantWorkerIntentRole(grant) === "review"
    ) {
      throw new OrchestratorError("FORBIDDEN", "このスレッドには HTML を保存できません");
    }
    if (
      !turn ||
      (grant.turnId !== null && turn.id !== grant.turnId) ||
      (turn.status !== "streaming" && turn.status !== "dispatched")
    ) {
      throw new OrchestratorError("INVALID_STATE", "実行中のターンが必要です");
    }

    const schema = interactive ? normalizeSurfaceFields(args["fieldsJson"]) : undefined;
    const surfaceId = interactive
      ? args["surfaceId"] === undefined
        ? this.nextId()
        : args["surfaceId"]
      : undefined;
    if (surfaceId !== undefined && !isSurfaceId(surfaceId)) throw new Error("surfaceId が不正です");
    const title = normalizeHtmlArtifactTitle(args["title"]);
    if (!title)
      throw new Error(`タイトルは 1〜${HTML_ARTIFACT_MAX_TITLE_CHARS} 文字にしてください`);
    const html = args["html"];
    if (typeof html !== "string") throw new Error("HTML の文字列が必要です");
    const size = htmlByteLength(html);
    const turnId = turn.id;
    const untrusted =
      turn.trustLevel !== "trusted" || this.resolveEffectiveTrustLevel(grant) !== "trusted";
    const checkLimits = (additional: 0 | 1) => {
      const usage = this.mainDb.htmlArtifactUsage(threadId, turnId);
      if (usage.count + additional > HTML_ARTIFACT_MAX_PER_TURN)
        throw new Error(`HTML は 1 ターンに ${HTML_ARTIFACT_MAX_PER_TURN} 件までです`);
      if (usage.bytes + additional * size > HTML_ARTIFACT_MAX_BYTES_PER_THREAD)
        throw new Error("HTML は 1 スレッド合計 20 MiB までです");
    };
    checkLimits(1);
    const store = this.commandQueue.getHtmlArtifactStore(this.dataDir);
    return store.save(html, async (sha256, byteLength) => {
      const artifactId = this.nextId();
      const result = await this.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordHtmlArtifact",
          ...(surfaceId ? { surfaceId } : {}),
          projectId,
          threadId,
          turnId,
          artifactId,
          title,
          byteLength,
          sha256,
          untrusted,
        },
        // 同時呼び出しによる超過は投影後、同じトランザクション内でロールバックする。
        beforeCommitHook: () => {
          if (this.tokens.get(grant.token) !== grant || (grant.turnId && grant.turnId !== turnId))
            throw new OrchestratorError("FORBIDDEN", "セッションが終了しました");
          checkLimits(0);
          if (schema && surfaceId)
            this.mainDb.installSurfaceSchema(
              { threadId, projectId, surfaceId },
              artifactId,
              schema,
            );
        },
      });
      const presented = result.events.find((e) => e.eventType === "HtmlArtifactPresented");
      return {
        artifactId,
        title,
        byteLength,
        ...(surfaceId ? { surfaceId, revision: presented?.payload.item.revision } : {}),
      };
    });
  }

  private async handleAttachArtifact(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (grant.role !== "worker" || this.resolveGrantWorkerIntentRole(grant) === "review") {
      throw new OrchestratorError(
        "FORBIDDEN",
        'Tool "attach_artifact" is not allowed for review workers',
      );
    }

    const rawPath = args["path"];
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      return {
        ok: false,
        errorCode: "INVALID_REQUEST",
        message: 'Invalid argument "path": expected non-empty workspace-relative path',
      };
    }
    const normalizedRelPath = normalizeVerifiedRelativePath(rawPath);
    if (!normalizedRelPath) {
      if (rawPath.split("/").some(isControlKeyName)) {
        throw new OrchestratorError("FORBIDDEN", SECRET_PATH_DENIAL);
      }
      return {
        ok: false,
        errorCode: "INVALID_REQUEST",
        message: `Invalid workspace-relative path: ${JSON.stringify(rawPath)}`,
      };
    }
    const label = optionalString(args, "label") ?? null;

    // Synchronously snapshot turnId, projectId, repoId, trustLevel, and workspaceRoot BEFORE first await.
    const state = this.commandQueue.getState();
    const thread = state.threads[grant.threadId];
    if (!thread || thread.projectId !== grant.projectId) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        message: `Worker thread ${grant.threadId} not found in project ${grant.projectId}`,
      };
    }

    const activeTurn = this.commandQueue.getActiveTurnForThread(grant.threadId);
    const turnId = grant.turnId ?? activeTurn?.id ?? null;
    if (!turnId) {
      return {
        ok: false,
        errorCode: "INVALID_REQUEST",
        message: "Cannot attach artifact without an active turn",
      };
    }

    const turn = state.turns[turnId];
    const trustLevel: TrustLevel = turn?.trustLevel ?? grant.trustLevel ?? "trusted";
    const commandProjectId = grant.projectId;
    const artifactProjectId = commandProjectId === CHAT_SCOPE ? null : commandProjectId;
    const repoId = thread.repoId ?? null;

    const worktree =
      state.worktrees[grant.threadId] ??
      this.mainDb.getThreadWorktree(grant.threadId, repoId ?? undefined);
    const workspaceRoot =
      worktree?.worktreePath ??
      this.resolveWorkspaceDir?.(grant.threadId) ??
      this.resolveDefaultWorkerWorkspaceRootSync(grant.threadId, thread.role, commandProjectId);

    if (!workspaceRoot) {
      return {
        ok: false,
        errorCode: "INTERNAL",
        message: `Unable to resolve workspace directory for thread ${grant.threadId}`,
      };
    }
    if (!this.mediaCasStore) {
      return {
        ok: false,
        errorCode: "INTERNAL",
        message: "MediaCasStore is not configured on UdsMcpServer",
      };
    }

    const existingTurnArtifacts = new Map<string, MediaArtifact>();
    for (const art of this.mainDb.listMediaArtifactsByThread(grant.threadId, undefined, 200)) {
      if (art.source.kind === "turn" && art.source.turnId === turnId) {
        existingTurnArtifacts.set(art.id, art);
      }
    }
    for (const art of Object.values(state.mediaArtifacts)) {
      if (
        art.threadId === grant.threadId &&
        art.source.kind === "turn" &&
        art.source.turnId === turnId
      ) {
        existingTurnArtifacts.set(art.id, art);
      }
    }

    const existingCount = existingTurnArtifacts.size;
    let existingBytes = 0;
    for (const art of existingTurnArtifacts.values()) {
      existingBytes += art.byteLength;
    }

    let inFlight = this.inFlightTurnMedia.get(turnId);
    if (!inFlight) {
      inFlight = { count: 0, bytes: 0 };
      this.inFlightTurnMedia.set(turnId, inFlight);
    }

    if (existingCount + inFlight.count >= MAX_ARTIFACTS_PER_SOURCE) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `Turn ${turnId} already reached MAX_ARTIFACTS_PER_SOURCE (${MAX_ARTIFACTS_PER_SOURCE})`,
      };
    }
    if (existingBytes + inFlight.bytes >= MAX_SOURCE_TOTAL_ARTIFACT_BYTES) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `Turn ${turnId} already reached MAX_SOURCE_TOTAL_ARTIFACT_BYTES (${MAX_SOURCE_TOTAL_ARTIFACT_BYTES} bytes)`,
      };
    }

    inFlight.count += 1;
    let reservedBytes = 0;

    try {
      const ingested = await this.mediaCasStore.ingestFromWorkspace({
        rootDir: workspaceRoot,
        relativePath: normalizedRelPath,
        onSizeKnown: (statSize) => {
          const totalBytes = existingBytes + (inFlight?.bytes ?? 0) + statSize;
          if (totalBytes > MAX_SOURCE_TOTAL_ARTIFACT_BYTES) {
            return `Turn ${turnId} total media bytes (${totalBytes}) exceeds MAX_SOURCE_TOTAL_ARTIFACT_BYTES (${MAX_SOURCE_TOTAL_ARTIFACT_BYTES})`;
          }
          if (inFlight) {
            inFlight.bytes += statSize;
            reservedBytes = statSize;
          }
          return null;
        },
      });

      if (!ingested.ok) {
        return {
          ok: false,
          errorCode: ingested.errorCode,
          message: ingested.message,
        };
      }

      try {
        const artifact: MediaArtifact = {
          id: this.nextId(),
          projectId: artifactProjectId,
          repoId,
          threadId: grant.threadId,
          source: { kind: "turn", turnId },
          kind: ingested.kind,
          relativePath: ingested.relativePath,
          ...(label !== null ? { label } : {}),
          mimeType: ingested.mimeType,
          byteLength: ingested.byteLength,
          sha256: ingested.sha256,
          width: ingested.width,
          height: ingested.height,
          durationMs: null,
          trustLevel,
          availability: "available",
          createdAt: this.now(),
        };

        await this.commandQueue.enqueue({
          source: "external",
          command: {
            type: "RecordMediaArtifacts",
            projectId: commandProjectId,
            threadId: grant.threadId,
            artifacts: [artifact],
          },
        });

        return {
          ok: true,
          artifactId: artifact.id,
          kind: artifact.kind,
          mimeType: artifact.mimeType,
          byteLength: artifact.byteLength,
          sha256: artifact.sha256,
          trustLevel: artifact.trustLevel,
          ...(artifact.width !== null && artifact.height !== null
            ? { width: artifact.width, height: artifact.height }
            : {}),
        };
      } catch (err) {
        await this.mediaCasStore.releaseAndRollbackUncommitted(
          ingested.sha256,
          ingested.releaseLease,
        );
        return {
          ok: false,
          errorCode: "INTERNAL",
          message: err instanceof Error ? err.message : String(err),
        };
      } finally {
        ingested.releaseLease();
      }
    } finally {
      inFlight.count = Math.max(0, inFlight.count - 1);
      inFlight.bytes = Math.max(0, inFlight.bytes - reservedBytes);
      if (inFlight.count === 0 && inFlight.bytes === 0) {
        this.inFlightTurnMedia.delete(turnId);
      }
    }
  }

  private requireCoordinatorCaller(grant: CapabilityTokenGrant, toolName: string): void {
    if (grant.role !== "coordinator") {
      throw new OrchestratorError("FORBIDDEN", `Only coordinator threads may invoke "${toolName}"`);
    }
  }

  private requireRepositoryReader(grant: CapabilityTokenGrant, toolName: string): void {
    if (grant.role === "coordinator") {
      return;
    }
    const intent = this.resolveGrantWorkerIntentRole(grant);
    if (grant.role === "worker" && (intent === "review" || intent === "explore")) {
      return;
    }
    throw new OrchestratorError(
      "FORBIDDEN",
      `Only coordinator, explore or review workers may invoke "${toolName}"`,
    );
  }

  private async handleSubmitPlan(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireCoordinatorCaller(grant, "submit_plan");
    const title = requireNonEmptyString(args, "title");
    const goal = requireNonEmptyString(args, "goal");
    const rawTemplate = optionalString(args, "template");
    if (
      rawTemplate !== undefined &&
      !VALID_PLAN_TEMPLATES.has(rawTemplate as ExecutionPlanTemplate)
    ) {
      throw new OrchestratorError("INVALID_STATE", `Invalid argument "template": ${rawTemplate}`);
    }
    const rawPlanVersion = args.planVersion;
    if (rawPlanVersion !== undefined && rawPlanVersion !== 1 && rawPlanVersion !== 2) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid argument "planVersion": expected 1 or 2`,
      );
    }
    const nodes = parsePlanNodesJson(requireNonEmptyString(args, "nodesJson"), "nodesJson");
    const allowedRepoIds = optionalStringArray(args, "allowedRepoIds");

    const planId = this.nextId();
    const decisionId = this.nextId();

    const result = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "SubmitExecutionPlan",
        coordinatorTurnId: this.resolveCoordinatorTurnId(grant),
        ...workRequestTarget(args),
        projectId: grant.projectId,
        planId,
        coordinatorThreadId: grant.threadId,
        title,
        goal,
        ...(rawTemplate !== undefined ? { template: rawTemplate as ExecutionPlanTemplate } : {}),
        ...(rawPlanVersion !== undefined ? { planVersion: rawPlanVersion } : {}),
        nodes,
        ...(allowedRepoIds !== undefined ? { allowedRepoIds } : {}),
        decisionId,
        trustLevel: grant.trustLevel,
      },
    });

    const plan = result.state.executionPlans[planId];
    return {
      ...requestLink(result.state, "planIds", planId),
      ok: true,
      planId,
      decisionId,
      status: plan?.status ?? "awaiting_approval",
      revision: plan?.revision ?? 0,
      nodeCount: nodes.length,
    };
  }

  private async handleProposePlanPatch(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireCoordinatorCaller(grant, "propose_plan_patch");
    const planId = requireNonEmptyString(args, "planId");
    const expectedRevision = args.expectedRevision;
    if (
      typeof expectedRevision !== "number" ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Invalid argument "expectedRevision": expected non-negative integer`,
      );
    }
    const reason = requireNonEmptyString(args, "reason");
    const addNodesJson = optionalString(args, "addNodesJson");
    const addNodes =
      addNodesJson !== undefined ? parsePlanNodesJson(addNodesJson, "addNodesJson") : undefined;
    const cancelNodeIds = optionalStringArray(args, "cancelNodeIds");
    const decisionId = this.nextId();

    const result = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ProposePlanPatch",
        projectId: grant.projectId,
        planId,
        coordinatorThreadId: grant.threadId,
        expectedRevision,
        reason,
        ...(addNodes !== undefined ? { addNodes } : {}),
        ...(cancelNodeIds !== undefined ? { cancelNodeIds } : {}),
        decisionId,
        trustLevel: grant.trustLevel,
      },
    });

    const plan = result.state.executionPlans[planId];
    return {
      ok: true,
      planId,
      decisionId,
      revision: plan?.revision ?? expectedRevision,
      status: plan?.status ?? "running",
    };
  }

  private async handleEscalateDecision(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireCoordinatorCaller(grant, "escalate_decision");
    const question = requireNonEmptyString(args, "question");
    const options = parseDecisionOptionsJson(requireNonEmptyString(args, "optionsJson"));
    const recommendedOptionId = optionalString(args, "recommendedOptionId");
    const blockedThreadIds = requireStringArray(args, "blockedThreadIds");
    const blockedNodeIds = optionalStringArray(args, "blockedNodeIds");
    const decisionId = this.nextId();

    const result = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "EscalateDecision",
        projectId: grant.projectId,
        decisionId,
        coordinatorThreadId: grant.threadId,
        question,
        options,
        ...(recommendedOptionId !== undefined ? { recommendedOptionId } : {}),
        blockedThreadIds,
        ...(blockedNodeIds !== undefined ? { blockedNodeIds } : {}),
        trustLevel: grant.trustLevel,
      },
    });

    const decision = result.state.decisions[decisionId];
    return {
      ok: true,
      decisionId,
      blockedThreadIds: decision?.blockingScope.blockedThreadIds ?? blockedThreadIds,
      continuingCount: decision?.blockingScope.continuingCount ?? 0,
    };
  }

  private async handleRunIntegrationTrain(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireCoordinatorCaller(grant, "run_integration_train");
    const repoId = optionalString(args, "repoId");
    const threadIds = requireStringArray(args, "threadIds");
    const planId = optionalString(args, "planId");
    const targetNodeId = optionalString(args, "targetNodeId");
    const trainId = this.nextId();

    const result = await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "RunIntegrationTrain",
        projectId: grant.projectId,
        ...(repoId !== undefined ? { repoId } : {}),
        threadIds,
        ...(planId !== undefined ? { planId } : {}),
        ...(targetNodeId !== undefined ? { targetNodeId } : {}),
        trainId,
      },
    });

    const train = result.state.integrationTrains[trainId];
    return {
      ok: true,
      trainId,
      status: train?.status ?? "queued",
      threadIds,
    };
  }

  private requireProject(grant: CapabilityTokenGrant): Project {
    const project = this.commandQueue.getState().projects[grant.projectId];
    if (!project) {
      throw new OrchestratorError("NOT_FOUND", `Project ${grant.projectId} not found`);
    }
    return project;
  }

  /** 取得済みの情報だけで答える。CLI の起動やモデル一覧の取得は始めない。 */
  private handleGetRoutingConfig(grant: CapabilityTokenGrant): Record<string, unknown> {
    this.requireCoordinatorCaller(grant, "get_routing_config");
    const project = this.requireProject(grant);
    const state = this.commandQueue.getState();
    const installed = this.installedEnginesProvider?.() ?? {};
    const catalog = this.modelCatalogProvider?.() ?? {};
    const preset = project.routingPreset ?? "balanced";
    const requireIndependentReview = project.requireIndependentReview ?? true;
    return {
      routingPreset: preset,
      defaultWorkerEngine: project.defaultWorkerEngine,
      requireIndependentReview,
      slotRouteOverrides: project.slotRouteOverrides ?? {},
      slots: previewProjectRoutingSlots({
        preset,
        defaultWorkerEngine: project.defaultWorkerEngine,
        requireIndependentReview,
        ...(project.slotProfileOverrides
          ? { slotProfileOverrides: project.slotProfileOverrides }
          : {}),
        ...(project.slotRouteOverrides ? { slotRouteOverrides: project.slotRouteOverrides } : {}),
        advertisedModels: this.advertisedModelsProvider?.() ?? {},
        engineCircuits: state.engineCircuits,
        installedEngines: installed,
        nowMs: this.now(),
      }),
      engines: ALL_ENGINE_IDS.map((engine) => {
        const group = catalog[engine];
        return {
          engine,
          // 検出結果がないエンジンは、未インストールと区別して null を返す。
          installed: installed[engine] ?? null,
          modelsFetched: group !== undefined,
          routingAuthoritative: group?.routingAuthoritative === true,
          defaultModel: group?.defaultModel ?? null,
          models: (group?.models ?? []).map(({ id, label, efforts }) => ({
            id,
            label,
            ...(efforts ? { efforts } : {}),
          })),
          ...(group?.efforts ? { efforts: group.efforts } : {}),
        };
      }),
      recentOutcomes: summarizeRecentRoutingOutcomes(
        Object.values(state.routingOutcomes),
        project.id,
      ),
    };
  }

  private async handleProposeRoutingUpdate(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireCoordinatorCaller(grant, "propose_routing_update");
    const trustLevel = this.resolveEffectiveTrustLevel(grant);
    if (trustLevel !== "trusted") {
      throw new OrchestratorError(
        "FORBIDDEN",
        "Routing updates cannot be proposed on untrusted turns",
      );
    }
    const updates = args["updates"];
    const parsed = parseRoutingUpdatePatch({
      ...args,
      // null を送れないクライアントのため、target の省略も固定の解除として受け付ける。
      updates: Array.isArray(updates)
        ? updates.map((entry: unknown) =>
            isPlainRecord(entry) && entry["target"] === undefined
              ? { ...entry, target: null }
              : entry,
          )
        : updates,
    });
    if (!parsed.ok) {
      throw new OrchestratorError("INVALID_STATE", `Invalid routing update: ${parsed.error}`);
    }
    const patch = parsed.value;
    const installed = this.installedEnginesProvider?.() ?? {};
    const advertised = this.advertisedModelsProvider?.() ?? {};
    for (const { slot, target } of patch.updates) {
      if (!target) continue;
      const { engine } = target;
      if (installed[engine] === false) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Engine "${engine}" for slot "${slot}" is not installed on this host`,
          { slot, engine },
        );
      }
      const model = target.model ?? null;
      if (!isModelAdvertised({ engine, model }, advertised)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Model "${model}" for slot "${slot}" is not offered by ${engine}`,
          { slot, engine, model, availableModels: advertised[engine] ?? [] },
        );
      }
    }

    const decisionId = this.nextId();
    await this.commandQueue.enqueue({
      source: "external",
      command: {
        type: "ProposeRoutingUpdateFromMcp",
        projectId: grant.projectId,
        decisionId,
        coordinatorThreadId: grant.threadId,
        callerRole: grant.role,
        trustLevel,
        patch,
      },
    });
    return {
      decisionId,
      status: "pending",
      updatesCount: patch.updates.length,
      summary: patch.summary,
    };
  }

  private async resolveWatchedRepoSlug(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<string> {
    const explicit = optionalString(args, "repo")?.trim();
    if (explicit !== undefined) {
      if (!isValidGithubRepoSlug(explicit)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          'Invalid argument "repo": expected owner/name',
        );
      }
      return explicit;
    }
    const repoId = optionalString(args, "repoId");
    const repo =
      repoId === undefined
        ? this.commandQueue.getPrimaryRepositoryForProject(grant.projectId)
        : this.commandQueue.selectRepository(grant.projectId, repoId);
    const originUrl =
      repo && repo.kind !== "folder" && existsSync(repo.rootPath)
        ? await this.gitWorktree.getOriginUrl(repo.rootPath)
        : null;
    const target = originUrl ? parseGitHubRepoTarget(originUrl) : null;
    if (target?.host !== "github.com" || !isValidGithubRepoSlug(target.ownerRepo)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        "Could not find a github.com origin remote for the connected repository; pass repo as owner/name",
      );
    }
    return target.ownerRepo;
  }

  /** Runs changes to the watch of one PR in call order, so each call sees the previous result. */
  private async withPrWatchLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.prWatchLocks.get(key);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.prWatchLocks.set(key, tail);
    try {
      await previous;
      return await run();
    } finally {
      release();
      if (this.prWatchLocks.get(key) === tail) this.prWatchLocks.delete(key);
    }
  }

  private async handleWatchGithubPr(
    grant: CapabilityTokenGrant,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.requireCoordinatorCaller(grant, "watch_github_pr");
    if (this.resolveEffectiveTrustLevel(grant) !== "trusted") {
      throw new OrchestratorError(
        "FORBIDDEN",
        "GitHub PR watches cannot be changed on untrusted turns",
      );
    }
    if (optionalBoolean(args, "pruneStopped")) {
      const deletedCount = await pruneStoppedPrWatches(this.commandQueue, grant.projectId);
      return { status: "pruned", deletedCount };
    }
    const prNumber = optionalBoundedInt(args, "prNumber", 1, GITHUB_PR_NUMBER_MAX, 0);
    if (prNumber === 0) {
      throw new OrchestratorError("INVALID_STATE", 'Missing argument "prNumber"');
    }
    const pollIntervalSeconds = optionalBoundedInt(args, "pollIntervalSeconds", 15, 300, 30);
    const expiresInMinutes = optionalBoundedInt(
      args,
      "expiresInMinutes",
      GITHUB_PR_WATCH_MIN_TTL_MS / 60_000,
      GITHUB_PR_WATCH_MAX_TTL_MS / 60_000,
      GITHUB_PR_WATCH_DEFAULT_TTL_MS / 60_000,
    );
    const watchChecks = optionalBoolean(args, "watchChecks") ?? true;
    const watchReviewsAndComments = optionalBoolean(args, "watchReviewsAndComments") ?? true;
    const watchStateChange = optionalBoolean(args, "watchStateChange") ?? true;
    const cancel = optionalBoolean(args, "cancel") ?? false;
    const headSha = optionalString(args, "headSha")?.trim().toLowerCase();
    if (headSha !== undefined && !isGitOid(headSha)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        'Invalid argument "headSha": expected a full commit SHA',
      );
    }
    if (!cancel && !watchChecks && !watchReviewsAndComments && !watchStateChange) {
      throw new OrchestratorError("INVALID_STATE", "Enable at least one signal to watch");
    }
    const { projectId } = grant;
    const coordinatorTurnId = this.resolveCoordinatorTurnId(grant);
    const repo = await this.resolveWatchedRepoSlug(grant, args);
    const repoKey = repo.toLowerCase();
    return this.withPrWatchLock(`${projectId}\0${repoKey}\0${prNumber}`, async () => {
      const watchesThisPr = ({ projectId: owner, config }: SubscriptionRecord) =>
        owner === projectId &&
        config.source === "github_pr" &&
        config.repo.toLowerCase() === repoKey &&
        getGithubPrOneShotWatch(config)?.prNumber === prNumber;
      const matches = Object.values(this.commandQueue.getState().subscriptions).filter(
        watchesThisPr,
      );
      const active = matches.filter(({ enabled }) => enabled);
      const existing = active[0] ?? matches[0];
      const disable = async (watches: readonly SubscriptionRecord[]) => {
        for (const { id } of watches) {
          await this.commandQueue.enqueue({
            source: "external",
            command: { type: "UpdateSubscription", projectId, subscriptionId: id, enabled: false },
          });
        }
      };
      if (cancel) {
        await disable(active);
        return { status: active.length > 0 ? "cancelled" : "not_watching", repo, prNumber };
      }

      const config: GithubPrSubscriptionConfig = {
        source: "github_pr",
        repo,
        events: [],
        pollIntervalSeconds,
        oneShot: {
          prNumber,
          watchChecks,
          watchReviewsAndComments,
          watchStateChange,
          ...(headSha !== undefined ? { expectedHeadOid: headSha } : {}),
          expiresAt: this.now() + expiresInMinutes * 60_000,
        },
      };
      // One ID per PR, so other clients creating the same watch collide instead of adding a poller.
      let subscriptionId =
        existing?.id ??
        `pr-watch-${sha256Hex(JSON.stringify([projectId, repoKey, prNumber])).slice(0, 32)}`;
      const shared = {
        projectId,
        coordinatorTurnId,
        ...workRequestTarget(args),
        name: `PR watch ${repo}#${prNumber}`,
        config,
        enabled: true,
      };
      const create = () =>
        this.commandQueue.enqueue({
          source: "external",
          command: { type: "CreateSubscription", ...shared, subscriptionId },
        });
      const update = () =>
        this.commandQueue.enqueue({
          source: "external",
          command: { type: "UpdateSubscription", ...shared, subscriptionId },
        });
      const result = existing
        ? await update()
        : await create().catch((err: unknown) => {
            if (!(err instanceof OrchestratorError) || err.code !== "ALREADY_EXISTS") throw err;
            const holder = this.commandQueue.getState().subscriptions[subscriptionId];
            if (holder && watchesThisPr(holder)) return update();
            // Another subscription holds the ID; leave it alone.
            subscriptionId = `pr-watch-${this.nextId().toLowerCase()}`;
            return create();
          });
      await disable(active.slice(1));
      const linked = result.events.findLast((e) => e.eventType === "WorkRequestUpserted");
      return {
        ...(linked ? { workRequestId: linked.payload.workRequest.id } : {}),
        status: "watching",
        subscriptionId,
        repo,
        prNumber,
        replaced: active.length > 0,
        pollIntervalSeconds,
        expiresAt: config.oneShot?.expiresAt,
      };
    });
  }
}
