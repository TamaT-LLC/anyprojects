import { createHash } from "node:crypto";
import type {
  ArenaGroup,
  ArenaStatus,
  BtwChipItem,
  CircuitBreakerState,
  CoordinatorInboxItem,
  CoordinatorPromptIntake,
  CoordinatorViolation,
  Decision,
  DecisionKind,
  DecisionStatus,
  Elicitation,
  EngineCircuitStatus,
  EngineConsumptionSummary,
  EngineId,
  EngineLimitKind,
  EngineSessionStatus,
  ExecutionPlan,
  ExecutionPlanNode,
  FailoverSuggestion,
  FailoverSuggestionStatus,
  HtmlArtifactSummary,
  IdempotencyClass,
  InboxItemKind,
  InboxItemStatus,
  IntegrationTrain,
  IntegrationTrainStatus,
  LibraryItem,
  LibraryState,
  MaxRepairAttempts,
  MediaArtifact,
  MessageItem,
  ModelConsumptionRow,
  ModelFamily,
  OutboxEffectType,
  OutboxStatus,
  PairedDeviceRecord,
  Permission,
  PrivilegedCommandSummary,
  PrivilegedSessionView,
  Project,
  ProjectRepository,
  ProjectThreadSummary,
  PromptAttachment,
  PullRequestInfo,
  PushPlatform,
  PushPrivacyMode,
  PushSubscriptionFilter,
  RepositoryVerificationSpec,
  ReviewVerdict,
  RoutingOutcome,
  RoutingPreset,
  RoutingSlot,
  SafeModeState,
  SharedContextAuthorRole,
  SharedContextCurationProposal,
  SharedContextCurationRecord,
  SharedContextDoc,
  SharedContextDocName,
  SharedContextEntry,
  SharedContextEntryDocName,
  SharedContextProposal,
  SharedContextProposalStatus,
  SharedContextProposalTargetDoc,
  SharedContextSection,
  SharedContextState,
  SlotRouteOverrides,
  SubscriptionRecord,
  TaskItem,
  TaskStatus,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ThreadTimelinePagination,
  ThreadWorktreeInfo,
  TimelineItem,
  ToolCallItem,
  TrustLevel,
  Turn,
  VerificationRun,
  VerificationRunStatus,
  WorkerRoutingMetadata,
  WorkRequest,
  WorkRequestView,
  WorkspaceProjectionSnapshot,
  WorkspaceVerificationRun,
  WorkspaceVerificationStatus,
} from "@anyprojects/contracts";
import {
  ALL_ROUTING_SLOTS,
  CHAT_SCOPE,
  carryCompatibleSurfaceValues,
  DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET,
  DEFAULT_SHARED_CONTEXT_DECISIONS_CHAR_BUDGET,
  DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
  DEFAULT_TIMELINE_PAGE_LIMIT,
  type ElicitationFormSchema,
  inferModelFamily,
  isHidden,
  isPermissionMode,
  isSurfaceValues,
  isTrashExpired,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  MAX_TIMELINE_PAGE_LIMIT,
  parseSlotRouteOverrides,
  type SurfaceDraft,
  type SurfaceDraftReply,
  type SurfaceDraftRequest,
  type SurfaceTarget,
  slotRouteOverridesFromProfiles,
  TRASH_RETENTION_MS,
} from "@anyprojects/contracts";
import Database from "better-sqlite3";
import {
  isTurnActive,
  MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS,
  type OrchestratorState,
  type PendingFailoverHandover,
  recordSubscriptionDedupeKey,
  type SubscriptionDedupeState,
} from "../orchestrator/state-machine.js";
import { workRequestViews } from "../orchestrator/work-request-view.js";
import type { DeviceTokenRow } from "../remote/pairing.js";
import {
  type ActivePushSubscriptionRecord,
  type CompanionSettingsRecord,
  DEFAULT_COMPANION_SETTINGS,
  mapActivePushSubscriptionRow,
  mapCompanionSettingsRow,
  mapDeviceTokenRow,
  mapPairedDeviceRecordRow,
  mapPermissionPhase5Fields,
  mapPushSubscriptionRow,
  mapSubscriptionRow,
  type PushSubscriptionRecord,
  type RawActivePushSubscriptionRow,
  type RawCompanionSettingsRow,
  type RawDeviceTokenRow,
  type RawPairedDeviceRecordRow,
  type RawPushSubscriptionRow,
  type RawSubscriptionDedupeRow,
  type RawSubscriptionRow,
} from "./phase5-rows.js";
import { migratePhase7Schema } from "./phase7-migration.js";
import {
  mapDecisionRow,
  mapElicitationRow,
  mapExecutionPlanNodeRow,
  mapExecutionPlanRow,
  mapIntegrationTrainRow,
  mapMediaArtifactRow,
  mapReviewVerdictRow,
  mapRoutingOutcomeRow,
  mapVerificationRunRow,
  mapVerificationSpecRow,
  mapWorkspaceVerificationRunRow,
  type RawDecisionRow,
  type RawElicitationRow,
  type RawExecutionPlanNodeRow,
  type RawExecutionPlanRow,
  type RawIntegrationTrainRow,
  type RawMediaArtifactRow,
  type RawRepositoryVerificationSpecRow,
  type RawReviewVerdictRow,
  type RawRoutingOutcomeRow,
  type RawVerificationRunRow,
  type RawWorkspaceVerificationRunRow,
} from "./phase7-rows.js";
import {
  BLOB_INDEXES_SQL,
  ENGINE_SESSIONS_SQL,
  LIBRARY_COLUMNS,
  MAIN_DB_INDEXES_SQL,
  MAIN_DB_SCHEMA_SQL,
  REQUIRED_SCHEMA_COUNT_SQL,
} from "./schema.js";

const LATEST_TURN_ORDER = "COALESCE(ordinal, -1) DESC, started_at DESC, rowid DESC";
export const PRUNE_ORPHANED_BLOBS_SQL = `DELETE FROM blobs
       WHERE rowid IN (
         SELECT b.rowid
         FROM blobs b
         WHERE b.created_at < ?
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.preamble_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.output_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM verification_runs vr WHERE vr.log_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM workspace_verification_runs wvr WHERE wvr.log_blob_sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM arenas a WHERE a.context_snapshot_sha256 = b.sha256)
         ORDER BY b.created_at ASC
         LIMIT ?
       )`;

export const EXPIRE_TOOL_OUTPUTS_SQL = `UPDATE tool_calls SET output_blob_sha256 = NULL WHERE rowid IN (
      SELECT c.rowid FROM threads t CROSS JOIN tool_calls c INDEXED BY idx_tool_calls_retention ON c.thread_id=t.id
      WHERE c.output_blob_sha256 IS NOT NULL AND
      ((t.status='archived' AND t.updated_at < ?) OR (t.library_status='trashed' AND t.library_changed_at <= ?)
       OR t.project_id IN (SELECT id FROM projects WHERE library_status='trashed' AND library_changed_at <= ?)
       OR t.arena_group_id IN (SELECT id FROM arenas WHERE library_status='trashed' AND library_changed_at <= ?))
      AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id=t.id AND status IN ('requested','dispatched','streaming'))
      LIMIT ?)`;

const MAIN_DB_SCHEMA_VERSION = 28;
function canFastSubstringMatchJson(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Reject control chars (< 0x20), double-quote (0x22), backslash (0x5c),
    // and unpaired UTF-16 surrogates (0xD800-0xDFFF) which JSON.stringify escapes.
    if (code < 0x20 || code === 0x22 || code === 0x5c) {
      return false;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      if (code <= 0xdbff && i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      return false;
    }
  }
  return true;
}

/**
 * Compares two strings in SQLite `BINARY` (UTF-8 byte) order.
 * Below 0xD800, UTF-16 code-unit order matches UTF-8 byte order; for surrogates or
 * U+E000..U+FFFF at the first difference, compare UTF-8 bytes directly so U+E000 < U+10000.
 */
function compareSqliteBinary(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      if (ca < 0xd800 && cb < 0xd800) {
        return ca - cb;
      }
      return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    }
  }
  return a.length - b.length;
}

function shouldPreferWorktreeCandidate(
  existingRepoId: string | undefined,
  existingIsPrimary: boolean,
  candidateRepoId: string,
  candidateIsPrimary: boolean,
): boolean {
  if (existingRepoId === undefined) {
    return true;
  }
  if (candidateIsPrimary !== existingIsPrimary) {
    return candidateIsPrimary;
  }
  return compareSqliteBinary(candidateRepoId, existingRepoId) < 0;
}

function selectPreferredWorktrees(
  rows: ReadonlyArray<RawWorktreeRow & { _is_primary: number }>,
): Record<string, ThreadWorktreeInfo> {
  const worktrees: Record<string, ThreadWorktreeInfo> = {};
  const worktreeIsPrimary = new Set<string>();
  for (const row of rows) {
    const isPrimary = row._is_primary !== 0;
    const existing = worktrees[row.thread_id];
    const existingPrimary = worktreeIsPrimary.has(row.thread_id);
    if (shouldPreferWorktreeCandidate(existing?.repoId, existingPrimary, row.repo_id, isPrimary)) {
      worktrees[row.thread_id] = {
        threadId: row.thread_id,
        repoId: row.repo_id,
        worktreePath: row.worktree_path,
        branchName: row.branch_name,
        baseBranch: row.base_branch,
        ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
        baseCommit: row.base_commit,
      };
      if (isPrimary) {
        worktreeIsPrimary.add(row.thread_id);
      }
    }
  }
  return worktrees;
}

function latestReplySql(th: string): string {
  return `CASE WHEN ${th}.status <> 'archived' AND substr(${th}.id, 1, 7) <> 'triage:' THEN (
    SELECT json_object('latestReplyAt', COALESCE(tu.ended_at, tu.started_at), 'latestReplyTurnId', tu.id)
    FROM turns tu
    WHERE tu.thread_id = ${th}.id AND tu.status = 'completed'
      AND (${th}.role = 'chat'
        OR (${th}.role = 'coordinator' AND COALESCE(json_extract(tu.attention_json, '$.disposition'), '') <> 'silent')
        OR (${th}.role = 'worker' AND tu.trigger_kind = 'user'
          AND COALESCE(${th}.read_only, 0) = 0 AND ${th}.origin <> 'arena' AND ${th}.arena_group_id IS NULL
          AND (tu.ordinal > 1 OR (COALESCE(${th}.scheduled_by, '') <> 'coordinator'
            AND ${th}.routing_json IS NULL AND ${th}.plan_id IS NULL
            AND NOT (${th}.origin = 'spawned' AND ${th}.parent_thread_id IS NOT NULL)))))
      AND EXISTS (
        SELECT 1 FROM messages m WHERE m.turn_id = tu.id
          AND m.role = 'assistant' AND m.status = 'complete'
          AND trim(m.text, char(9,10,11,12,13,32,12288)) <> ''
      )
    ORDER BY COALESCE(tu.ended_at, tu.started_at) DESC, tu.rowid DESC LIMIT 1
  ) END AS latest_reply`;
}

function buildInterruptedByRestartSql(threadAlias: string): string {
  const col = threadAlias ? `${threadAlias}.` : "";
  return `CASE WHEN ${col}status = 'idle' AND EXISTS (
    SELECT 1 FROM turns lt
    WHERE lt.thread_id = ${col}id
      AND lt.id = (
        SELECT t2.id FROM turns t2
        WHERE t2.thread_id = ${col}id
        ORDER BY t2.started_at DESC, t2.rowid DESC
        LIMIT 1
      )
      AND lt.status = 'interrupted'
      AND lt.error_detail IN ('graceful_shutdown', 'daemon_restarted')
  ) THEN 1 ELSE 0 END AS interrupted_by_restart`;
}

function selectPreferredWorktreeBranches(
  rows: ReadonlyArray<{
    thread_id: string;
    repo_id: string;
    branch_name: string | null;
    is_primary: number;
  }>,
): Map<string, string | null> {
  const worktreeBranches = new Map<string, string | null>();
  const selectedRepoIds = new Map<string, string>();
  const worktreeIsPrimary = new Set<string>();
  for (const row of rows) {
    const isPrimary = row.is_primary !== 0;
    const existingRepoId = selectedRepoIds.get(row.thread_id);
    const existingPrimary = worktreeIsPrimary.has(row.thread_id);
    if (shouldPreferWorktreeCandidate(existingRepoId, existingPrimary, row.repo_id, isPrimary)) {
      selectedRepoIds.set(row.thread_id, row.repo_id);
      worktreeBranches.set(
        row.thread_id,
        row.branch_name && row.branch_name.length > 0 ? row.branch_name : null,
      );
      if (isPrimary) {
        worktreeIsPrimary.add(row.thread_id);
      }
    }
  }
  return worktreeBranches;
}

function countConflictIds(raw: string): number {
  if (raw === "[]" || raw.length <= 2) {
    return 0;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return 0;
    }
    let count = 0;
    for (const v of parsed) {
      if (typeof v === "string") {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

export interface StoredEventRow {
  readonly seq: number;
  readonly eventId: string;
  readonly projectId: string;
  readonly repoId: string | null;
  readonly aggregateKind: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly commandId: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface OutboxRow {
  readonly id: string;
  readonly projectId: string;
  readonly effectType: OutboxEffectType;
  readonly idempotencyClass: IdempotencyClass;
  readonly payloadJson: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly createdSeq: number;
  readonly updatedAt: number;
}

export interface ProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly threadId: string;
  readonly engine: EngineId | string;
  readonly recordedAt: number;
}

export interface ThreadWorktreeRow {
  readonly threadId: string;
  readonly repoId: string;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly baseBranch: string;
  readonly baseRemoteRef?: string | null;
  readonly baseCommit: string;
}

export interface EngineSessionRow {
  readonly id: string;
  readonly threadId: string;
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly acpSessionId: string | null;
  readonly generation: number;
  readonly syncedThroughSeq: number;
  readonly contractVersionInjected: number | null;
  readonly contextVersionInjected: number | null;
  readonly cliVersion: string;
  readonly status: EngineSessionStatus;
  readonly createdAt: number;
}

function clipContext(text: string, limit: number) {
  return text.slice(0, Math.max(0, limit)).replace(/[\uD800-\uDBFF]$/u, "");
}

function budgetDecisions(entries: readonly SharedContextEntryRow[], delta = false) {
  const selected: string[] = [];
  let remaining = DEFAULT_SHARED_CONTEXT_DECISIONS_CHAR_BUDGET;
  for (const e of [...entries].reverse()) {
    const line = delta
      ? `- [decisions v${e.versionAdded}] ${e.title}: ${e.body}`
      : `- [v${e.versionAdded} id:${e.id}] ${e.title}: ${e.body}`;
    if (line.length > remaining) {
      if (!selected.length) {
        const suffix = '… [truncated; read_shared_context({ docName: "decisions" })]';
        selected.push(clipContext(line, remaining - suffix.length) + suffix);
      }
      break;
    }
    remaining -= line.length + 1;
    selected.push(line);
  }
  const omitted = entries.length - selected.length;
  selected.reverse();
  if (omitted) {
    const labels = entries
      .slice(Math.max(0, omitted - 3), omitted)
      .map((e) => `${clipContext(e.title, 48)} [${clipContext(e.id, 40)}]`)
      .join(", ")
      .replace(/\s+/g, " ");
    selected.push(
      `(… +${omitted} decisions omitted: ${labels} — call read_shared_context({ docName: "decisions" }) for full history)`,
    );
  }
  return selected.join("\n");
}

export interface SharedContextEntryRow {
  readonly id: string;
  readonly docName: SharedContextEntryDocName;
  readonly title: string;
  readonly body: string;
  readonly versionAdded: number;
}

export interface SharedContextPromptSummary {
  readonly lastRewriteVersion: number;
  readonly architectureSections: number;
  readonly hasPendingCuration: boolean;
  readonly version: number;
  readonly snapshotText: string | null;
  readonly entries: readonly SharedContextEntryRow[];
}

export interface PendingWorkerLaunchRow {
  readonly workerThreadId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly prompt: string;
  readonly baseBranch: string | null;
  readonly baseRemoteRef?: string | null;
  readonly fromCommit: string | null;
  readonly reason: "queued" | "untrusted_approval";
  readonly permissionId: string | null;
  readonly btwMetaJson: string | null;
  readonly createdAt: number;
}

export interface InflightTurnRecord {
  readonly turn: Turn;
  readonly projectId: string;
}

export interface PendingPermissionRecord {
  readonly permission: Permission;
  readonly projectId: string;
}

export interface PendingElicitationRecord {
  readonly elicitation: Elicitation;
  readonly projectId: string;
}

export interface BlobRecord {
  readonly sha256: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly content: Buffer;
  readonly createdAt: number;
}

interface LibraryRow {
  library_status: LibraryState["status"];
  library_changed_at: number;
  library_version: number;
}

export function libraryFields(row: LibraryRow | Record<string, unknown>): {
  library?: LibraryState;
} {
  if (!row.library_version) return {};
  return {
    library: {
      status: row.library_status as LibraryState["status"],
      changedAt: Number(row.library_changed_at),
      version: Number(row.library_version),
    },
  };
}

const VISIBLE_THREAD_JOIN = `LEFT JOIN projects p ON p.id = th.project_id AND p.library_status = 'active'`;
const VISIBLE_THREAD_WHERE = `th.library_status = 'active' AND (th.project_id IS NULL OR p.id IS NOT NULL)`;

interface RawProjectRow extends LibraryRow {
  id: string;
  name: string;
  default_coordinator_engine: string;
  default_worker_engine: string;
  auto_failover_enabled: number;
  max_concurrent_workers: number;
  max_autonomous_turns: number;
  worktree_setup_script: string | null;
  routing_preset?: string | null;
  require_independent_review?: number | null;
  slot_profile_overrides_json?: string | null;
  slot_route_overrides_json?: string | null;
  auto_repair_enabled?: number | null;
  permission_mode?: string;
  max_repair_attempts?: number | null;
  created_at: number;
  updated_at: number;
}

interface RawRepoRow {
  id: string;
  project_id: string;
  root_path: string;
  shared_write: number;
  checkout_identity: string | null;
  kind: string;
  default_base_branch: string;
  is_primary: number;
  attached: number;
}

interface RawThreadRow extends LibraryRow {
  repo_id: string | null;
  id: string;
  project_id: string | null;
  chat_context_start?: number;
  role: Thread["role"];
  origin: Thread["origin"];
  arena_group_id: string | null;
  parent_thread_id: string | null;
  fork_from_seq: number | null;
  title: string;
  preferred_engine: EngineId;
  preferred_model: string | null;
  preferred_effort: string | null;
  status: Thread["status"];
  permission_mode?: string | null;
  read_only?: number;
  requires_worktree: number;
  requires_detached_worktree?: number;
  routing_json?: string | null;
  additional_write_repo_ids_json?: string | null;
  used_families_json?: string | null;
  remind_at: number | null;
  remind_note?: string | null;
  scheduled_by?: string | null;
  finish_summary: string | null;
  finish_next_steps: string | null;
  latest_checkpoint_summary: string | null;
  latest_checkpoint_ref: string | null;
  conflict_thread_ids_json: string;
  repair_attempts_since_user?: number | null;
  pending_verification_turn_id?: string | null;
  plan_id?: string | null;
  plan_node_id?: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface RawThreadSummaryRow extends LibraryRow {
  repo_id: string | null;
  additional_write_repo_ids_json: string | null;
  arena_group_id: string | null;
  preferred_model: string | null;
  routing_json: string | null;
  execution_model: string | null;
  id: string;
  project_id: string | null;
  role: Thread["role"];
  origin: Thread["origin"];
  title: string;
  preferred_engine: EngineId;
  status: Thread["status"];
  read_only?: number;
  remind_at: number | null;
  conflict_thread_ids_json: string;
  updated_at: number;
  latest_reply: string | null;
  interrupted_by_restart?: number;
}

interface RawTurnRow {
  attention_json: string | null;
  id: string;
  thread_id: string;
  engine_session_id: string | null;
  trigger_kind: Turn["triggerKind"];
  trust_level: Turn["trustLevel"];
  status: Turn["status"];
  ordinal?: number | null;
  preamble_blob_sha256: string | null;
  start_checkpoint_ref: string | null;
  end_checkpoint_ref: string | null;
  error_kind: string | null;
  error_detail: string | null;
  started_at: number;
  ended_at: number | null;
  execution_engine: Turn["executionEngine"];
  execution_model: string | null;
  execution_effort: string | null;
}

interface RawMessageRow {
  model: string | null;
  attachments_json: string | null;
  id: string;
  thread_id: string;
  turn_id: string;
  role: MessageItem["role"];
  status: MessageItem["status"];
  text: string;
  ordinal: number;
  created_at: number;
}

interface RawToolCallRow {
  id: string;
  thread_id: string;
  turn_id: string;
  acp_tool_call_id: string;
  tool_name: string;
  tool_kind: string;
  status: ToolCallItem["status"];
  input_summary: string;
  failure_attribution_json: string | null;
  output_summary: string | null;
  output_blob_sha256: string | null;
  ordinal: number;
  created_at: number;
}

interface RawPermissionRow {
  privileged: number;
  id: string;
  thread_id: string;
  turn_id: string;
  engine_generation: number;
  acp_request_id: string;
  tool_name: string;
  tool_kind: string;
  input_summary: string;
  status: Permission["status"];
  created_at: number;
  resolved_at: number | null;
  trust_level?: string | null;
  origin?: string | null;
  subscription_id?: string | null;
  escalation_reason_json?: string | null;
}

interface RawEventRow {
  seq: number;
  event_id: string;
  project_id: string;
  repo_id: string | null;
  aggregate_kind: string;
  aggregate_id: string;
  event_type: string;
  event_version: number;
  command_id: string;
  payload_json: string;
  created_at: number;
}

interface RawOutboxRow {
  id: string;
  project_id: string;
  effect_type: OutboxEffectType;
  idempotency_class: IdempotencyClass;
  payload_json: string;
  status: OutboxStatus;
  attempts: number;
  last_error: string | null;
  created_seq: number;
  updated_at: number;
}

interface RawProcessRow {
  pid: number;
  pgid: number;
  start_time: string;
  thread_id: string;
  engine: string;
  recorded_at: number;
}

interface RawWorktreeRow {
  thread_id: string;
  repo_id: string;
  worktree_path: string;
  branch_name: string | null;
  base_branch: string;
  base_remote_ref?: string | null;
  base_commit: string;
}

interface RawEngineSessionRow {
  id: string;
  thread_id: string;
  engine: EngineId;
  model?: string | null;
  acp_session_id: string | null;
  generation: number;
  synced_through_seq: number;
  contract_version_injected: number | null;
  context_version_injected: number | null;
  cli_version: string;
  status: EngineSessionStatus;
  created_at: number;
}

interface RawSharedContextDocRow {
  project_id: string;
  doc_name: string;
  version: number;
  sections_json: string;
  updated_at: number;
}

interface RawSharedContextEntryRow {
  status: "active" | "retired";
  retired_reason: SharedContextEntry["retiredReason"];
  absorbed_into: string | null;
  retired_at_version: number | null;
  id: string;
  project_id: string;
  doc_name: string;
  author_role: string;
  source_thread_id: string | null;
  title: string;
  body: string;
  version_added: number;
  created_at: number;
}

interface RawInboxRow {
  trigger_json: string | null;
  id: string;
  thread_id: string;
  kind: string;
  ref_id: string;
  ref_rev: number;
  wakes: number;
  trust_level: string;
  status: string;
  delivered_turn_id: string | null;
  created_seq: number;
  summary?: string | null;
}

interface RawTaskRow {
  id: string;
  project_id: string;
  title: string;
  assigned_thread_id: string | null;
  arena_group_id: string | null;
  status: TaskStatus;
  created_at: number;
  updated_at: number;
}

interface RawSharedContextProposalRow {
  id: string;
  project_id: string;
  worker_thread_id: string;
  target_doc: SharedContextProposalTargetDoc;
  title: string;
  body: string;
  status: SharedContextProposalStatus;
  created_at: number;
}

interface RawBlobRow {
  sha256: string;
  byte_length: number;
  mime_type: string;
  content: Buffer;
  created_at: number;
}

interface RawArenaRow extends LibraryRow {
  repo_id: string | null;
  id: string;
  project_id: string;
  title: string;
  prompt: string;
  base_commit: string;
  context_version: number;
  context_snapshot_sha256?: string | null;
  source_thread_id: string;
  source_seq: number;
  engines_json: string;
  worker_thread_ids_json: string;
  status: ArenaStatus;
  winner_thread_id: string | null;
  dedup_key?: string | null;
  created_at: number;
  updated_at: number;
}

interface RawEngineCircuitRow {
  engine: EngineId;
  state: CircuitBreakerState;
  consecutive_quota_errors: number;
  opened_at: number | null;
  cooldown_until: number | null;
  last_error: string | null;
  limit_kind?: EngineLimitKind | null;
  provider_resets_at?: number | null;
}

export interface TurnTokenUsageRecord {
  readonly turnId: string;
  readonly engine: EngineId;
  readonly model: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly totalTokens: number;
  readonly recordedAt: number;
}

interface RawFailoverSuggestionRow {
  id: string;
  project_id: string;
  thread_id: string;
  failed_engine: EngineId;
  suggested_engine: EngineId | null;
  reason: string;
  status: FailoverSuggestionStatus;
  trust_level?: TrustLevel | null;
  created_at: number;
  resolved_at: number | null;
}

interface RawPendingWorkerLaunchRow {
  worker_thread_id: string;
  project_id: string;
  task_id: string;
  prompt: string;
  base_branch: string | null;
  base_remote_ref?: string | null;
  from_commit: string | null;
  reason: "queued" | "untrusted_approval";
  permission_id: string | null;
  btw_meta_json: string | null;
  created_at: number;
}

interface RawBtwChipRow {
  id: string;
  project_id: string;
  thread_id: string;
  worker_thread_id: string;
  title: string;
  read_only: number;
  engine: EngineId | null;
  status: ThreadStatus | null;
  ordinal: number;
  created_at: number;
}

const VALID_ROUTING_SLOTS = new Set<string>(ALL_ROUTING_SLOTS);

function parseSlotProfileOverrides(
  raw: string | null | undefined,
): Partial<Record<RoutingSlot, string>> | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const out: Partial<Record<RoutingSlot, string>> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (VALID_ROUTING_SLOTS.has(key) && typeof value === "string" && value.length > 0) {
        out[key as RoutingSlot] = value;
        count += 1;
      }
    }
    return count > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function parseStoredSlotRouteOverrides(
  raw: string | null | undefined,
): SlotRouteOverrides | undefined {
  if (!raw) return undefined;
  try {
    return parseSlotRouteOverrides(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** v23: 承認済みの `profileId` 指定を `slotRouteOverrides` へ写す。変換済みの行は変更しない。 */
function backfillSlotRouteOverrides(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT * FROM projects
       WHERE slot_route_overrides_json IS NULL AND slot_profile_overrides_json IS NOT NULL`,
    )
    .all() as {
    id: string;
    slot_profile_overrides_json: string;
    created_at: number;
    updated_at?: number;
  }[];
  const update = db.prepare("UPDATE projects SET slot_route_overrides_json = ? WHERE id = ?");
  for (const row of rows) {
    const routes = slotRouteOverridesFromProfiles(
      parseSlotProfileOverrides(row.slot_profile_overrides_json),
      "recommendation",
      row.updated_at ?? row.created_at,
    );
    if (routes) update.run(JSON.stringify(routes), row.id);
  }
}

function mapProject(row: RawProjectRow): Project {
  const slotProfileOverrides = parseSlotProfileOverrides(row.slot_profile_overrides_json);
  const slotRouteOverrides = parseStoredSlotRouteOverrides(row.slot_route_overrides_json);
  return {
    ...libraryFields(row),
    id: row.id,
    name: row.name,
    defaultCoordinatorEngine: row.default_coordinator_engine as EngineId,
    defaultWorkerEngine: row.default_worker_engine as EngineId,
    autoFailoverEnabled: row.auto_failover_enabled !== 0,
    maxConcurrentWorkers: row.max_concurrent_workers,
    maxAutonomousTurns: row.max_autonomous_turns,
    worktreeSetupScript: row.worktree_setup_script,
    routingPreset: (row.routing_preset as RoutingPreset | null | undefined) ?? "balanced",
    requireIndependentReview:
      row.require_independent_review !== undefined && row.require_independent_review !== null
        ? row.require_independent_review !== 0
        : true,
    ...(slotProfileOverrides !== undefined ? { slotProfileOverrides } : {}),
    ...(slotRouteOverrides !== undefined ? { slotRouteOverrides } : {}),
    autoRepairEnabled:
      row.auto_repair_enabled !== undefined && row.auto_repair_enabled !== null
        ? row.auto_repair_enabled !== 0
        : false,
    permissionMode: isPermissionMode(row.permission_mode) ? row.permission_mode : "standard",
    maxRepairAttempts: (row.max_repair_attempts === 1 ||
    row.max_repair_attempts === 2 ||
    row.max_repair_attempts === 3
      ? row.max_repair_attempts
      : 2) as MaxRepairAttempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRepo(row: RawRepoRow): ProjectRepository {
  return {
    id: row.id,
    projectId: row.project_id,
    rootPath: row.root_path,
    kind: row.kind === "folder" ? "folder" : "git",
    ...(row.shared_write ? { sharedWrite: true } : {}),
    ...(row.checkout_identity ? { checkoutIdentity: row.checkout_identity } : {}),
    defaultBaseBranch: row.default_base_branch,
    isPrimary: row.is_primary !== 0,
  };
}

function parseUsedFamiliesJson(raw: unknown): ModelFamily[] | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const families = parsed.filter(
      (v): v is ModelFamily => v === "anthropic" || v === "openai" || v === "google" || v === "xai",
    );
    return families.length > 0 ? families : null;
  } catch {
    return null;
  }
}

function mapThread(row: RawThreadRow): Thread {
  let conflictThreadIds: string[] = [];
  if (row.conflict_thread_ids_json !== "[]" && row.conflict_thread_ids_json.length > 2) {
    try {
      const parsed: unknown = JSON.parse(row.conflict_thread_ids_json);
      if (Array.isArray(parsed)) {
        conflictThreadIds = parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      conflictThreadIds = [];
    }
  }
  let routing: WorkerRoutingMetadata | null = null;
  if (typeof row.routing_json === "string" && row.routing_json.length > 0) {
    try {
      const parsedRouting = JSON.parse(row.routing_json) as WorkerRoutingMetadata;
      if (
        parsedRouting &&
        typeof parsedRouting === "object" &&
        typeof parsedRouting.profileId === "string"
      ) {
        routing = parsedRouting;
      }
    } catch {
      routing = null;
    }
  }
  const usedFamilies = parseUsedFamiliesJson(row.used_families_json);
  return {
    ...libraryFields(row),
    id: row.id,
    projectId: row.project_id ?? CHAT_SCOPE,
    ...(row.role === "chat" ? { repoId: null, chatContextStart: row.chat_context_start ?? 0 } : {}),
    role: row.role,
    origin: row.origin,
    arenaGroupId: row.arena_group_id,
    parentThreadId: row.parent_thread_id,
    forkFromSeq: row.fork_from_seq,
    title: row.title,
    preferredEngine: row.preferred_engine,
    preferredModel: row.preferred_model,
    preferredEffort: row.preferred_effort,
    status: row.status,
    ...(row.role === "worker" ? { repoId: row.repo_id } : {}),
    permissionMode: isPermissionMode(row.permission_mode) ? row.permission_mode : null,
    ...(row.additional_write_repo_ids_json
      ? { additionalWriteRepoIds: parseStringArray(row.additional_write_repo_ids_json) }
      : {}),
    ...(row.read_only !== undefined && row.read_only !== 0 ? { readOnly: true } : {}),
    ...(row.requires_worktree ? { requiresWorktree: true } : {}),
    ...(row.requires_detached_worktree !== undefined && row.requires_detached_worktree !== 0
      ? { requiresDetachedWorktree: true }
      : {}),
    ...(routing !== null ? { routing } : {}),
    ...(usedFamilies !== null ? { usedFamilies } : {}),
    remindAt: row.remind_at,
    ...(row.scheduled_by === "coordinator"
      ? { scheduledBy: "coordinator" as const }
      : row.scheduled_by === "user"
        ? { scheduledBy: "user" as const }
        : {}),
    ...(row.remind_note !== undefined ? { remindNote: row.remind_note } : {}),
    finishSummary: row.finish_summary,
    finishNextSteps: row.finish_next_steps,
    latestCheckpointSummary: row.latest_checkpoint_summary,
    latestCheckpointRef: row.latest_checkpoint_ref,
    conflictThreadIds,
    repairAttemptsSinceUser: row.repair_attempts_since_user ?? 0,
    pendingVerificationTurnId: row.pending_verification_turn_id ?? null,
    planId: row.plan_id ?? null,
    planNodeId: row.plan_node_id ?? null,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTurn(row: RawTurnRow): Turn {
  return {
    id: row.id,
    threadId: row.thread_id,
    engineSessionId: row.engine_session_id,
    triggerKind: row.trigger_kind,
    trustLevel: row.trust_level,
    status: row.status,
    ...(row.ordinal !== null && row.ordinal !== undefined ? { ordinal: row.ordinal } : {}),
    preambleBlobSha256: row.preamble_blob_sha256,
    startCheckpointRef: row.start_checkpoint_ref,
    endCheckpointRef: row.end_checkpoint_ref,
    ...(row.attention_json ? JSON.parse(row.attention_json) : {}),
    errorKind: row.error_kind,
    errorDetail: row.error_detail,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    ...(row.execution_engine
      ? {
          executionEngine: row.execution_engine,
          executionModel: row.execution_model,
          executionEffort: row.execution_effort,
        }
      : {}),
  };
}

function mapMessage(row: RawMessageRow): MessageItem {
  return {
    kind: "message",
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    role: row.role,
    ...(row.model ? { model: row.model } : {}),
    ...(row.attachments_json ? { attachments: JSON.parse(row.attachments_json) } : {}),
    status: row.status,
    text: row.text,
    ordinal: row.ordinal,
    createdAt: row.created_at,
  };
}

interface RawHtmlArtifactRow {
  kind: "html" | "interactive";
  surface_id: string | null;
  revision: number | null;
  submitted_revision: number | null;
  schema_json: string | null;
  id: string;
  project_id: string;
  thread_id: string;
  turn_id: string;
  ordinal: number;
  title: string;
  byte_length: number;
  sha256: string;
  untrusted: number;
  created_at: number;
}

function mapHtmlArtifact(row: RawHtmlArtifactRow): HtmlArtifactSummary {
  return {
    kind: row.kind,
    ...(row.surface_id && row.revision
      ? { surfaceId: row.surface_id, revision: row.revision }
      : {}),
    ...(row.submitted_revision ? { submittedRevision: row.submitted_revision } : {}),
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    ordinal: row.ordinal,
    title: row.title,
    byteLength: row.byte_length,
    sha256: row.sha256,
    untrusted: row.untrusted !== 0,
    createdAt: row.created_at,
  };
}

function mapToolCall(row: RawToolCallRow): ToolCallItem {
  return {
    kind: "toolCall",
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    acpToolCallId: row.acp_tool_call_id,
    toolName: row.tool_name,
    toolKind: row.tool_kind,
    status: row.status,
    inputSummary: row.input_summary,
    failureAttribution: row.failure_attribution_json
      ? JSON.parse(row.failure_attribution_json)
      : null,
    outputSummary: row.output_summary,
    outputBlobSha256: row.output_blob_sha256,
    ordinal: row.ordinal,
    createdAt: row.created_at,
  };
}

function mapPermission(row: RawPermissionRow): Permission {
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    engineGeneration: row.engine_generation,
    acpRequestId: row.acp_request_id,
    toolName: row.tool_name,
    toolKind: row.tool_kind,
    inputSummary: row.input_summary,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    ...(row.privileged === 1 ? { privileged: true } : {}),
    ...mapPermissionPhase5Fields(row),
  };
}

function mapOutbox(row: RawOutboxRow): OutboxRow {
  return {
    id: row.id,
    projectId: row.project_id,
    effectType: row.effect_type,
    idempotencyClass: row.idempotency_class,
    payloadJson: row.payload_json,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    createdSeq: row.created_seq,
    updatedAt: row.updated_at,
  };
}

function mapEngineSession(row: RawEngineSessionRow): EngineSessionRow {
  return {
    id: row.id,
    threadId: row.thread_id,
    engine: row.engine,
    model: row.model ?? null,
    acpSessionId: row.acp_session_id,
    generation: row.generation,
    syncedThroughSeq: row.synced_through_seq,
    contractVersionInjected: row.contract_version_injected,
    contextVersionInjected: row.context_version_injected,
    cliVersion: row.cli_version,
    status: row.status,
    createdAt: row.created_at,
  };
}

function mapTask(row: RawTaskRow): TaskItem {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    assignedThreadId: row.assigned_thread_id,
    arenaGroupId: row.arena_group_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseSharedContextSections(sectionsJson: string): SharedContextSection[] {
  try {
    const parsed: unknown = JSON.parse(sectionsJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: SharedContextSection[] = [];
    for (const raw of parsed) {
      if (raw && typeof raw === "object") {
        const rec = raw as Record<string, unknown>;
        const sectionId = typeof rec["sectionId"] === "string" ? rec["sectionId"] : "";
        const heading = typeof rec["heading"] === "string" ? rec["heading"] : "";
        const body = typeof rec["body"] === "string" ? rec["body"] : "";
        if (sectionId || heading || body) {
          out.push({
            sectionId: sectionId || heading || "section",
            heading,
            body,
            ...(typeof rec["curationId"] === "string" ? { curationId: rec["curationId"] } : {}),
          });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function mapInboxRow(row: RawInboxRow, projectId?: string, summary?: string): CoordinatorInboxItem {
  const effectiveSummary =
    summary ??
    (typeof row.summary === "string" && row.summary.length > 0 ? row.summary : undefined);
  return {
    id: row.id,
    ...(projectId !== undefined ? { projectId } : {}),
    threadId: row.thread_id,
    kind: row.kind as InboxItemKind,
    refId: row.ref_id,
    refRev: row.ref_rev,
    wakes: row.wakes !== 0,
    trustLevel: (row.trust_level === "untrusted" ? "untrusted" : "trusted") as TrustLevel,
    status: row.status as InboxItemStatus,
    deliveredTurnId: row.delivered_turn_id,
    createdSeq: row.created_seq,
    ...(row.trigger_json ? JSON.parse(row.trigger_json) : {}),
    ...(effectiveSummary !== undefined ? { summary: effectiveSummary } : {}),
  };
}

function parseJsonRecord(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
    return [];
  } catch {
    return [];
  }
}

function mapArenaRow(row: RawArenaRow): ArenaGroup {
  return {
    ...libraryFields(row),
    ...(row.repo_id !== null || row.base_commit === "" ? { repoId: row.repo_id } : {}),
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    prompt: row.prompt,
    baseCommit: row.base_commit,
    contextVersion: row.context_version,
    ...(row.context_snapshot_sha256 ? { contextSnapshotSha256: row.context_snapshot_sha256 } : {}),
    sourceThreadId: row.source_thread_id,
    sourceSeq: row.source_seq,
    engines: parseStringArray(row.engines_json) as EngineId[],
    workerThreadIds: parseStringArray(row.worker_thread_ids_json),
    status: row.status,
    winnerThreadId: row.winner_thread_id,
    ...(row.dedup_key ? { dedupKey: row.dedup_key } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEngineCircuitRow(row: RawEngineCircuitRow): EngineCircuitStatus {
  const limitKind =
    row.limit_kind === "quota" || row.limit_kind === "rate_limit" || row.limit_kind === "overloaded"
      ? row.limit_kind
      : null;
  return {
    engine: row.engine,
    state: row.state,
    consecutiveQuotaErrors: row.consecutive_quota_errors,
    openedAt: row.opened_at,
    cooldownUntil: row.cooldown_until,
    lastError: row.last_error,
    ...(limitKind !== null ? { limitKind } : {}),
    ...(typeof row.provider_resets_at === "number"
      ? { providerResetsAt: row.provider_resets_at }
      : {}),
  };
}

function mapFailoverSuggestionRow(row: RawFailoverSuggestionRow): FailoverSuggestion {
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id,
    failedEngine: row.failed_engine,
    suggestedEngine: row.suggested_engine,
    reason: row.reason,
    status: row.status,
    ...(row.trust_level === "trusted" || row.trust_level === "untrusted"
      ? { trustLevel: row.trust_level }
      : {}),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function mapBtwChipRow(row: RawBtwChipRow): BtwChipItem {
  return {
    kind: "btwChip",
    id: row.id,
    threadId: row.thread_id,
    workerThreadId: row.worker_thread_id,
    title: row.title,
    ...(row.read_only !== 0 ? { readOnly: true } : { readOnly: false }),
    ...(row.engine !== null ? { engine: row.engine } : {}),
    ...(row.status !== null ? { status: row.status } : {}),
    ordinal: row.ordinal,
  };
}

function ensureColumns(
  db: Database.Database,
  table: string,
  columns: ReadonlyArray<readonly [string, string]>,
): Set<string> {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  const added = new Set<string>();
  for (const [column, columnDef] of columns) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
      added.add(column);
    }
  }
  return added;
}

export interface ReadWorkspaceSnapshotOptions {
  readonly excludeArchivedHistory?: boolean;
  readonly includeThreadIds?: ReadonlySet<string>;
  /**
   * Maximum number of trailing timeline items per thread included in the snapshot.
   * Defaults to `DEFAULT_SNAPSHOT_TIMELINE_LIMIT`. Pass `null` to disable bounding.
   */
  readonly timelineLimitPerThread?: number | null;
}

export interface ThreadTimelinePageResult {
  readonly itemIds: string[];
  readonly items: Record<string, TimelineItem>;
  readonly turns: Record<string, Turn>;
  readonly elicitations: Record<string, Elicitation>;
  readonly permissions: Record<string, Permission>;
  readonly hasMore: boolean;
  readonly oldestOrdinal: number | null;
}

export interface ThreadHistoryResult {
  readonly timeline: string[];
  readonly items: Record<string, TimelineItem>;
  readonly turns: Record<string, Turn>;
  readonly elicitations: Record<string, Elicitation>;
  readonly permissions: Record<string, Permission>;
  readonly hasMore: boolean;
  readonly oldestOrdinal: number | null;
}

const MAX_SNAPSHOT_RESOLVED_PERMISSIONS = 50;
const MAX_SNAPSHOT_SETTLED_ELICITATIONS = 50;
const MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS = 20;

export interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface MainDbMaintenanceOptions {
  readonly now?: number;
  readonly blobMaxAgeMs?: number;
  readonly receiptMaxAgeMs?: number;
  readonly receiptKeepRecent?: number;
  readonly outboxMaxAgeMs?: number;
  readonly batchLimit?: number;
}

export interface MainDbMaintenanceResult {
  readonly prunedBlobs: number;
  readonly prunedReceipts: number;
  readonly prunedOutbox: number;
  readonly walCheckpoint: WalCheckpointResult | null;
}

const DEFAULT_BLOB_ORPHAN_GRACE_MS = 24 * 60 * 60_000;
const DEFAULT_COMMAND_RECEIPT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_COMMAND_RECEIPT_KEEP_RECENT = 1_000;
const DEFAULT_OUTBOX_COMPLETED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAINTENANCE_BATCH_LIMIT = 1_000;
const DEVICE_TOKEN_ACTIVE_CACHE_TTL_MS = 5_000;
const MAX_DEVICE_TOKEN_ACTIVE_CACHE_ENTRIES = 256;

export class MainDb {
  readonly writer: Database.Database;
  readonly reader: Database.Database;
  readonly hasDedicatedReader: boolean;
  readonly dbPath: string;
  private closed = false;
  private readonly readerStmts = new Map<string, Database.Statement>();
  private readonly writerStmts = new Map<string, Database.Statement>();
  private readonly engineSessionSyncStmts = new Map<number, Database.Statement>();
  private readonly deviceTokenActiveCache = new Map<
    string,
    {
      readonly revokedAt: number | null;
      readonly expiresAt: number | null;
      readonly cachedAt: number;
    }
  >();
  private readonly txReadOrchestratorState: Database.Transaction<() => OrchestratorState>;
  private readonly txReadSidebar: Database.Transaction<
    (now: number) => {
      readonly projects: Record<string, Project>;
      readonly libraryItems: LibraryItem[];
      readonly threadSummaries: Record<string, ProjectThreadSummary>;
    }
  >;
  private readonly txReadWorkspaceSnapshot: Database.Transaction<
    (
      projectId: string,
      liveInflightText?: ReadonlyMap<string, string>,
      safeMode?: SafeModeState,
      options?: ReadWorkspaceSnapshotOptions,
    ) => { readonly seq: number; readonly state: WorkspaceProjectionSnapshot }
  >;
  private readonly txReadThreadHistory: Database.Transaction<
    (threadId: string, liveInflightText?: ReadonlyMap<string, string>) => ThreadHistoryResult | null
  >;
  private readonly txReadThreadTimelinePage: Database.Transaction<
    (
      projectId: string,
      threadId: string,
      beforeOrdinal: number,
      limit: number,
      liveInflightText?: ReadonlyMap<string, string>,
    ) => ThreadTimelinePageResult | null
  >;
  private readonly txReadAllThreadSummaries: Database.Transaction<
    () => Record<string, ProjectThreadSummary>
  >;
  private readonly txReadThreadSummariesByIds: Database.Transaction<
    (uniqueIds: readonly string[]) => ProjectThreadSummary[]
  >;
  private readonly txReadSharedContext: Database.Transaction<
    (projectId: string) => SharedContextState
  >;
  private readonly txReadSharedContextState: Database.Transaction<
    (projectId: string) => SharedContextPromptSummary
  >;
  private readonly txRevokeDeviceToken: Database.Transaction<
    (id: string, revokedAt: number) => void
  >;

  listActivePrivilegedCommands(): PrivilegedCommandSummary[] {
    const rows = this.prepareRead(
      "SELECT project_id,summary_json FROM privileged_commands WHERE status IN ('awaiting_approval','approved','started')",
    ).all() as { project_id: string; summary_json: string }[];
    return rows.map((row) => ({ ...JSON.parse(row.summary_json), projectId: row.project_id }));
  }
  readPrivilegedCommand(operationId: string): PrivilegedSessionView | undefined {
    const row = this.prepareRead("SELECT * FROM privileged_commands WHERE operation_id=?").get(
      operationId,
    ) as
      | {
          project_id: string;
          summary_json: string;
          stdout_summary: string | null;
          stderr_summary: string | null;
        }
      | undefined;
    if (!row) return;
    return {
      ...JSON.parse(row.summary_json),
      projectId: row.project_id,
      ...(row.stdout_summary !== null ? { stdoutSummary: row.stdout_summary } : {}),
      ...(row.stderr_summary !== null ? { stderrSummary: row.stderr_summary } : {}),
    };
  }
  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.writer = new Database(dbPath);
    if (this.writer.pragma("page_count", { simple: true }) === 0)
      this.writer.pragma("auto_vacuum = INCREMENTAL");
    if (dbPath !== ":memory:") {
      this.writer.pragma("journal_mode = WAL");
      this.writer.pragma("mmap_size = 33554432");
      this.writer.pragma("journal_size_limit = 33554432");
    }
    this.writer.pragma("synchronous = NORMAL");
    this.writer.pragma("foreign_keys = ON");
    this.writer.pragma("busy_timeout = 5000");
    this.writer.pragma("temp_store = MEMORY");
    this.writer.pragma("cache_size = -8000");

    const currentSchemaVersion = Number(this.writer.pragma("user_version", { simple: true }) ?? 0);
    const hasRequiredSchema =
      currentSchemaVersion >= MAIN_DB_SCHEMA_VERSION &&
      Number(
        (this.writer.prepare(REQUIRED_SCHEMA_COUNT_SQL).get() as { cnt: number } | undefined)
          ?.cnt ?? 0,
      ) === 104 &&
      this.writer
        .prepare("SELECT 1 FROM pragma_table_info('pending_v21_wakeups') WHERE name='project_id'")
        .get() !== undefined;
    if (!hasRequiredSchema) {
      this.writer.exec(MAIN_DB_SCHEMA_SQL);
      migratePhase7Schema(this.writer);
      const libraryEntries = Object.entries(LIBRARY_COLUMNS) as Array<[string, string]>;
      this.writer.transaction(() => {
        ensureColumns(this.writer, "tool_calls", [["failure_attribution_json", "TEXT"]]);
        ensureColumns(this.writer, "shared_context_entries", [
          ["status", "TEXT NOT NULL DEFAULT 'active'"],
          ["retired_reason", "TEXT"],
          ["absorbed_into", "TEXT"],
          ["retired_at_version", "INTEGER"],
        ]);
        ensureColumns(this.writer, "html_artifacts", [
          ["kind", "TEXT NOT NULL DEFAULT 'html' CHECK (kind IN ('html','interactive'))"],
          ["surface_id", "TEXT"],
          ["revision", "INTEGER"],
          ["schema_json", "TEXT"],
          ["submitted_revision", "INTEGER"],
        ]);
        this.writer.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_html_artifacts_surface_rev ON html_artifacts(thread_id,surface_id,revision) WHERE surface_id IS NOT NULL",
        );
        ensureColumns(this.writer, "messages", [
          ["attachments_json", "TEXT"],
          ["model", "TEXT"],
        ]);
        ensureColumns(this.writer, "projects", [
          ["max_autonomous_turns", "INTEGER NOT NULL DEFAULT 0"],
          ...libraryEntries,
          ["routing_preset", "TEXT NOT NULL DEFAULT 'balanced'"],
          ["require_independent_review", "INTEGER NOT NULL DEFAULT 1"],
          ["slot_profile_overrides_json", "TEXT"],
          ["slot_route_overrides_json", "TEXT"],
          ["auto_repair_enabled", "INTEGER NOT NULL DEFAULT 0"],
          [
            "max_repair_attempts",
            "INTEGER NOT NULL DEFAULT 2 CHECK (max_repair_attempts BETWEEN 1 AND 3)",
          ],
        ]);
        ensureColumns(this.writer, "project_repositories", [
          ["attached", "INTEGER NOT NULL DEFAULT 1"],
          ["shared_write", "INTEGER NOT NULL DEFAULT 0"],
          ["checkout_identity", "TEXT"],
          ["kind", "TEXT NOT NULL DEFAULT 'git'"],
        ]);
        const addedThreadCols = ensureColumns(this.writer, "threads", [
          ["arena_group_id", "TEXT"],
          ...libraryEntries,
          ["repo_id", "TEXT REFERENCES project_repositories(id)"],
          ["requires_worktree", "INTEGER NOT NULL DEFAULT 0"],
          ["additional_write_repo_ids_json", "TEXT"],
          ["read_only", "INTEGER NOT NULL DEFAULT 0"],
          ["requires_detached_worktree", "INTEGER NOT NULL DEFAULT 0"],
          ["remind_note", "TEXT"],
          ["scheduled_by", "TEXT"],
          ["routing_json", "TEXT"],
          ["used_families_json", "TEXT"],
          ["repair_attempts_since_user", "INTEGER NOT NULL DEFAULT 0"],
          ["pending_verification_turn_id", "TEXT"],
          ["plan_id", "TEXT"],
          ["plan_node_id", "TEXT"],
        ]);
        // 旧 Worker だけを一度移行する。以降の NULL は明示的な Git なしの指定。
        if (addedThreadCols.has("repo_id")) {
          this.writer.exec(`UPDATE threads SET repo_id = COALESCE(
            (SELECT tw.repo_id FROM thread_worktrees tw JOIN project_repositories r ON tw.repo_id = r.id
             WHERE tw.thread_id = threads.id AND r.project_id = threads.project_id
             ORDER BY r.is_primary DESC, r.id LIMIT 1),
            (SELECT id FROM project_repositories WHERE project_id = threads.project_id AND is_primary = 1 LIMIT 1)
          ) WHERE role = 'worker'`);
        }
        if (addedThreadCols.has("requires_worktree")) {
          this.writer.exec(`UPDATE threads SET requires_worktree = 1
            WHERE role = 'worker' AND repo_id IS NOT NULL AND (
              id IN (SELECT thread_id FROM thread_worktrees)
              OR id IN (SELECT json_extract(payload_json, '$.threadId') FROM outbox WHERE effect_type = 'CREATE_WORKTREE')
              OR id IN (SELECT worker_thread_id FROM pending_worker_launches WHERE reason = 'untrusted_approval')
            )`);
        }
        const addedArenaCols = ensureColumns(this.writer, "arenas", [
          ...libraryEntries,
          ["repo_id", "TEXT REFERENCES project_repositories(id)"],
          ["dedup_key", "TEXT"],
          ["context_snapshot_sha256", "TEXT"],
        ]);
        if (addedArenaCols.has("repo_id")) {
          this.writer.exec(`UPDATE arenas SET repo_id = (SELECT repo_id FROM threads
            WHERE project_id = arenas.project_id AND arena_group_id = arenas.id AND repo_id IS NOT NULL
            ORDER BY id LIMIT 1)`);
        }
        ensureColumns(this.writer, "thread_worktrees", [["base_remote_ref", "TEXT"]]);
        ensureColumns(this.writer, "pending_worker_launches", [["base_remote_ref", "TEXT"]]);
        ensureColumns(this.writer, "failover_suggestions", [
          ["trust_level", "TEXT CHECK (trust_level IN ('trusted', 'untrusted'))"],
        ]);
        ensureColumns(this.writer, "turns", [
          ["attention_json", "TEXT"],
          ["ordinal", "INTEGER"],
        ]);
        ensureColumns(this.writer, "engine_sessions", [["model", "TEXT"]]);
        ensureColumns(this.writer, "engine_circuits", [
          [
            "limit_kind",
            "TEXT CHECK (limit_kind IS NULL OR limit_kind IN ('quota', 'rate_limit', 'overloaded'))",
          ],
          ["provider_resets_at", "INTEGER"],
        ]);
        // Phase 5: untrusted approval metadata, subscription columns, persisted inbox summaries.
        ensureColumns(this.writer, "permissions", [
          ["privileged", "INTEGER NOT NULL DEFAULT 0 CHECK (privileged IN (0,1))"],
          ["trust_level", "TEXT CHECK (trust_level IN ('trusted', 'untrusted'))"],
          ["origin", "TEXT"],
          ["subscription_id", "TEXT"],
          ["escalation_reason_json", "TEXT"],
        ]);
        ensureColumns(this.writer, "coordinator_inbox", [
          ["trigger_json", "TEXT"],
          ["summary", "TEXT"],
        ]);
        ensureColumns(this.writer, "subscriptions", [
          ["name", "TEXT NOT NULL DEFAULT ''"],
          [
            "trust_level",
            "TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('trusted', 'untrusted'))",
          ],
          ["last_triggered_at", "INTEGER"],
          ["last_error", "TEXT"],
          ["dedupe_accepted_count", "INTEGER NOT NULL DEFAULT 0"],
          ["created_at", "INTEGER NOT NULL DEFAULT 0"],
        ]);
        ensureColumns(this.writer, "subscription_trigger_dedupe", [
          ["event_seq", "INTEGER NOT NULL DEFAULT 0"],
        ]);
        // Phase 6: E2EE device key metadata columns on device_tokens.
        ensureColumns(this.writer, "device_tokens", [
          [
            "auth_method",
            "TEXT NOT NULL DEFAULT 'token' CHECK (auth_method IN ('token', 'e2ee_key'))",
          ],
          ["public_key_spki", "TEXT"],
          ["public_key_fingerprint", "TEXT"],
          ["route_hint_key_hex", "TEXT"],
        ]);
        if (currentSchemaVersion < 23) backfillSlotRouteOverrides(this.writer);
        if (currentSchemaVersion < 21) {
          // 起動ロック取得前に移行が確定しても、未配送の再評価対象を次回に引き継ぐ。
          this.writer.exec(`
            INSERT INTO pending_v21_wakeups(project_id)
            SELECT p.id FROM projects p WHERE p.max_autonomous_turns = 6
            AND (SELECT event_type FROM event_log
                 WHERE project_id = p.id AND event_type IN ('AutonomousLoopPaused','AutonomousLoopResumed')
                 ORDER BY seq DESC LIMIT 1) = 'AutonomousLoopPaused'
            ON CONFLICT(project_id) DO NOTHING
          `);
          this.writer.exec(
            "UPDATE projects SET max_autonomous_turns = 0 WHERE max_autonomous_turns = 6",
          );
        }
        this.writer.exec(MAIN_DB_INDEXES_SQL);
        this.writer.pragma(`user_version = ${MAIN_DB_SCHEMA_VERSION}`);
      })();
    } else {
      this.writer.exec(BLOB_INDEXES_SQL);
      // Idempotently ensure lightweight partial/expression indexes added for bounded snapshot
      // queries on up-to-date databases without bumping user_version.
      const existingBoundedIndexes = Number(
        (
          this.writer
            .prepare(
              `SELECT COUNT(*) AS cnt FROM sqlite_master
               WHERE type = 'index'
                 AND name IN (
                   'idx_messages_streaming_thread',
                   'idx_messages_user_thread_ord',
                   'idx_tool_calls_running_thread',
                   'idx_turns_thread_latest','idx_messages_reply','idx_turns_reply'
                 )`,
            )
            .get() as { cnt: number } | undefined
        )?.cnt ?? 0,
      );
      if (existingBoundedIndexes < 6) {
        this.writer.exec(`
          CREATE INDEX IF NOT EXISTS idx_messages_streaming_thread
            ON messages(thread_id) WHERE status = 'streaming';
          CREATE INDEX IF NOT EXISTS idx_messages_user_thread_ord
            ON messages(thread_id, ordinal, id) WHERE role = 'user';
          CREATE INDEX IF NOT EXISTS idx_tool_calls_running_thread
            ON tool_calls(thread_id) WHERE status = 'running';
          CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(turn_id) WHERE role='assistant' AND status='complete';
          CREATE INDEX IF NOT EXISTS idx_turns_reply ON turns(thread_id, COALESCE(ended_at,started_at)) WHERE status='completed';
          CREATE INDEX IF NOT EXISTS idx_turns_thread_latest
            ON turns(thread_id, COALESCE(ordinal, -1), started_at);
        `);
      }
    }

    // 旧 CHECK 制約のみを移行。後付けの model 列は列順が異なる。
    if (
      !this.writer
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='engine_sessions' AND instr(sql, ?)>0")
        .get("'closed'")
    ) {
      this.writer.pragma("foreign_keys = OFF");
      try {
        this.writer.transaction(() => {
          const columns =
            "id, thread_id, engine, model, acp_session_id, generation, synced_through_seq, contract_version_injected, context_version_injected, cli_version, status, created_at";
          this.writer.exec(`CREATE TEMP TABLE session_copy AS SELECT ${columns} FROM engine_sessions;
            DROP TABLE engine_sessions;
            ${ENGINE_SESSIONS_SQL}
            INSERT INTO engine_sessions (${columns}) SELECT * FROM session_copy;
            DROP TABLE session_copy;`);
          if (
            this.writer.prepare("PRAGMA foreign_key_check(engine_sessions)").get() ||
            this.writer.prepare("PRAGMA foreign_key_check(turns)").get()
          ) {
            throw new Error("engine_sessions migration foreign_key_check failed");
          }
        })();
      } finally {
        this.writer.pragma("foreign_keys = ON");
      }
    }

    if (dbPath !== ":memory:") {
      this.reader = new Database(dbPath, { readonly: true, fileMustExist: true });
      this.reader.pragma("busy_timeout = 5000");
      this.reader.pragma("query_only = ON");
      this.reader.pragma("temp_store = MEMORY");
      this.reader.pragma("cache_size = -4000");
      this.reader.pragma("mmap_size = 33554432");
      this.hasDedicatedReader = true;
    } else {
      this.reader = this.writer;
      this.hasDedicatedReader = false;
    }

    this.txReadOrchestratorState = this.reader.transaction(() => this.readOrchestratorStateImpl());
    this.txReadSidebar = this.reader.transaction((now: number) => this.readSidebarImpl(now));
    this.txReadWorkspaceSnapshot = this.reader.transaction(
      (
        projectId: string,
        liveInflightText?: ReadonlyMap<string, string>,
        safeMode?: SafeModeState,
        options?: ReadWorkspaceSnapshotOptions,
      ) => this.readWorkspaceSnapshotImpl(projectId, liveInflightText, safeMode, options),
    );
    this.txReadThreadHistory = this.reader.transaction(
      (threadId: string, liveInflightText?: ReadonlyMap<string, string>) =>
        this.readThreadHistoryImpl(threadId, liveInflightText),
    );
    this.txReadThreadTimelinePage = this.reader.transaction(
      (
        projectId: string,
        threadId: string,
        beforeOrdinal: number,
        limit: number,
        liveInflightText?: ReadonlyMap<string, string>,
      ) =>
        this.readThreadTimelinePageImpl(
          projectId,
          threadId,
          beforeOrdinal,
          limit,
          liveInflightText,
        ),
    );
    this.txReadAllThreadSummaries = this.reader.transaction(() =>
      this.readAllThreadSummariesImpl(),
    );
    this.txReadThreadSummariesByIds = this.reader.transaction((uniqueIds: readonly string[]) =>
      this.readThreadSummariesByIdsImpl(uniqueIds),
    );
    this.txReadSharedContext = this.reader.transaction((projectId: string) =>
      this.readSharedContextImpl(projectId),
    );
    this.txReadSharedContextState = this.reader.transaction((projectId: string) =>
      this.readSharedContextStateImpl(projectId),
    );
    this.txRevokeDeviceToken = this.writer.transaction((id: string, revokedAt: number) => {
      this.prepareWrite(
        `UPDATE device_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?`,
      ).run(revokedAt, id);
      this.prepareWrite(`DELETE FROM device_push_subscriptions WHERE device_id = ?`).run(id);
    });
  }

  private prepareRead(sql: string): Database.Statement {
    let stmt = this.readerStmts.get(sql);
    if (!stmt) {
      stmt = this.reader.prepare(sql);
      this.readerStmts.set(sql, stmt);
    }
    return stmt;
  }

  private prepareWrite(sql: string): Database.Statement {
    let stmt = this.writerStmts.get(sql);
    if (!stmt) {
      stmt = this.writer.prepare(sql);
      this.writerStmts.set(sql, stmt);
    }
    return stmt;
  }

  getJournalMode(): string {
    const row = this.writer.pragma("journal_mode", { simple: true });
    return String(row);
  }

  getCommandReceipt(commandId: string): {
    readonly commandType: string;
    readonly resultSeq: number;
    readonly targetKey: string | null;
  } | null {
    const row = this.prepareRead(
      `SELECT command_type, result_seq FROM command_receipts WHERE command_id = ?`,
    ).get(commandId) as { command_type: string; result_seq: number } | undefined;
    if (!row) {
      return null;
    }
    let targetKey: string | null = null;
    if (row.command_type === "FinalizeArenaAdoption") {
      const evRow = this.prepareRead(
        `SELECT project_id, aggregate_id, payload_json
         FROM event_log
         WHERE command_id = ? AND event_type = 'ArenaWinnerAdopted'
         LIMIT 1`,
      ).get(commandId) as
        | { project_id: string; aggregate_id: string; payload_json: string }
        | undefined;
      if (evRow) {
        const parsed = parseJsonRecord(evRow.payload_json) as {
          arena?: { id?: unknown };
          winnerThreadId?: unknown;
          strategy?: unknown;
          prUrl?: unknown;
        } | null;
        if (parsed) {
          const arenaId =
            typeof parsed.arena?.id === "string" ? parsed.arena.id : evRow.aggregate_id;
          const winnerId = typeof parsed.winnerThreadId === "string" ? parsed.winnerThreadId : "";
          const strategy =
            parsed.strategy === "pr" || parsed.strategy === "merge"
              ? parsed.strategy
              : typeof parsed.prUrl === "string" && parsed.prUrl.length > 0
                ? "pr"
                : "merge";
          if (arenaId.length > 0 && winnerId.length > 0) {
            targetKey = `${evRow.project_id}:${arenaId}:${winnerId}:${strategy}`;
          }
        }
      }
    } else if (row.command_type === "DiscardArena") {
      const evRow = this.prepareRead(
        `SELECT project_id, aggregate_id, payload_json
         FROM event_log
         WHERE command_id = ? AND event_type = 'ArenaDiscarded'
         LIMIT 1`,
      ).get(commandId) as
        | { project_id: string; aggregate_id: string; payload_json: string }
        | undefined;
      if (evRow) {
        const parsed = parseJsonRecord(evRow.payload_json) as { arena?: { id?: unknown } } | null;
        if (parsed) {
          const arenaId =
            typeof parsed.arena?.id === "string" ? parsed.arena.id : evRow.aggregate_id;
          if (arenaId.length > 0) {
            targetKey = `${evRow.project_id}:${arenaId}`;
          }
        }
      }
    } else if (row.command_type === "CommitElicitationResolution") {
      const evRow = this.prepareRead(
        `SELECT project_id, aggregate_id, payload_json
         FROM event_log
         WHERE command_id = ? AND event_type = 'ElicitationResolved'
         LIMIT 1`,
      ).get(commandId) as
        | { project_id: string; aggregate_id: string; payload_json: string }
        | undefined;
      if (evRow) {
        const parsed = parseJsonRecord(evRow.payload_json) as {
          elicitationId?: unknown;
          action?: unknown;
        } | null;
        const elicitationId =
          typeof parsed?.elicitationId === "string" ? parsed.elicitationId : evRow.aggregate_id;
        const action = typeof parsed?.action === "string" ? parsed.action : "";
        if (elicitationId.length > 0 && action.length > 0) {
          targetKey = `${evRow.project_id}:${elicitationId}:${action}`;
        }
      }
    }
    return { commandType: row.command_type, resultSeq: row.result_seq, targetKey };
  }

  readLatestSeq(projectId?: string): number {
    if (projectId !== undefined) {
      const row = this.prepareRead(
        `SELECT MAX(
           COALESCE((SELECT MAX(seq) FROM event_log WHERE project_id = ?), 0),
           COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'EngineCircuitUpdated'), 0)
         ) AS max_seq`,
      ).get(projectId) as { max_seq: number } | undefined;
      return row?.max_seq ?? 0;
    }
    const row = this.prepareRead(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log`).get() as
      | { max_seq: number }
      | undefined;
    return row?.max_seq ?? 0;
  }

  readLatestSeqBefore(projectId: string, beforeSeq: number): number {
    const row = this.prepareRead(
      `SELECT MAX(
         COALESCE((SELECT MAX(seq) FROM event_log WHERE project_id = ? AND seq < ?), 0),
         COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'EngineCircuitUpdated' AND seq < ?), 0)
       ) AS max_seq`,
    ).get(projectId, beforeSeq, beforeSeq) as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  readCircuitEventSeqsInRange(afterSeq: number, upToSeq: number): number[] {
    const rows = this.prepareRead(
      `SELECT seq FROM event_log
       WHERE event_type = 'EngineCircuitUpdated' AND seq > ? AND seq <= ?
       ORDER BY seq ASC`,
    ).all(afterSeq, upToSeq) as Array<{ seq: number }>;
    return rows.map((r) => r.seq);
  }

  resolveThreadCheckpointAtSeq(
    projectId: string,
    threadId: string,
    maxSeq: number,
    repoId?: string,
  ): string | null {
    const rows = this.prepareRead(
      `SELECT repo_id, event_type, payload_json
       FROM event_log
       WHERE project_id = ? AND seq <= ?
         AND event_type IN ('ProjectCreated', 'RepositoryAttached', 'PrimaryRepositoryChanged', 'RepositoryDetached',
           'ThreadCreated', 'WorktreeCreated', 'TurnDispatched', 'TurnCompleted', 'TurnFailed')
       ORDER BY seq ASC`,
    ).all(projectId, maxSeq) as Array<{
      repo_id: string | null;
      event_type: string;
      payload_json: string;
    }>;

    // v1 の repo_id 未設定イベントには、その時点の既定を使う。
    let primaryRepoId: string | null = null;
    const fastMatch = canFastSubstringMatchJson(threadId);
    let activeRepoId: string | null = null;
    let latestTurnCheckpoint: string | null = null;
    let latestWorktreeBaseCommit: string | null = null;

    for (const row of rows) {
      if (row.event_type === "ProjectCreated") {
        primaryRepoId = row.repo_id;
        continue;
      }
      if (
        row.event_type === "RepositoryAttached" ||
        row.event_type === "RepositoryDetached" ||
        row.event_type === "PrimaryRepositoryChanged"
      ) {
        const parsed = parseJsonRecord(row.payload_json);
        if (!parsed) {
          continue;
        }
        primaryRepoId =
          typeof parsed["primaryRepoId"] === "string" ? parsed["primaryRepoId"] : null;
        const reset = parsed["resetCoordinatorIds"];
        if (Array.isArray(reset) && reset.includes(threadId)) {
          activeRepoId = null;
          latestTurnCheckpoint = null;
          latestWorktreeBaseCommit = null;
        }
        continue;
      }
      if (fastMatch && !row.payload_json.includes(threadId)) {
        continue;
      }
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      if (row.event_type === "ThreadCreated") {
        const threadObj = parsed["thread"] as
          | { id?: unknown; latestCheckpointRef?: unknown }
          | undefined;
        if (threadObj?.id === threadId) activeRepoId = row.repo_id ?? primaryRepoId;
        if (
          threadObj?.id === threadId &&
          typeof threadObj.latestCheckpointRef === "string" &&
          threadObj.latestCheckpointRef.trim().length > 0
        ) {
          const effectiveRepo = row.repo_id ?? primaryRepoId;
          if (!repoId || effectiveRepo === repoId) {
            latestTurnCheckpoint = threadObj.latestCheckpointRef.trim();
          }
        }
        continue;
      }
      if (row.event_type === "WorktreeCreated") {
        const wtObj = parsed["worktree"] as
          | { threadId?: unknown; repoId?: unknown; baseCommit?: unknown }
          | undefined;
        if (wtObj?.threadId === threadId) {
          const wtRepoId = typeof wtObj.repoId === "string" ? wtObj.repoId : row.repo_id;
          if (wtRepoId) {
            activeRepoId = wtRepoId;
          }
          if (
            (!repoId || wtRepoId === repoId) &&
            typeof wtObj.baseCommit === "string" &&
            wtObj.baseCommit.trim().length > 0
          ) {
            latestWorktreeBaseCommit = wtObj.baseCommit.trim();
          }
        }
        continue;
      }
      if (row.event_type === "TurnDispatched") {
        if (
          parsed["threadId"] === threadId &&
          typeof parsed["startCheckpointRef"] === "string" &&
          parsed["startCheckpointRef"].trim().length > 0
        ) {
          const effectiveRepo = row.repo_id ?? activeRepoId ?? primaryRepoId;
          if (!repoId || effectiveRepo === repoId) {
            latestTurnCheckpoint = parsed["startCheckpointRef"].trim();
          }
        }
        continue;
      }
      if (
        parsed["threadId"] === threadId &&
        typeof parsed["endCheckpointRef"] === "string" &&
        parsed["endCheckpointRef"].trim().length > 0
      ) {
        const effectiveRepo = row.repo_id ?? activeRepoId ?? primaryRepoId;
        if (!repoId || effectiveRepo === repoId) {
          latestTurnCheckpoint = parsed["endCheckpointRef"].trim();
        }
      }
    }
    return latestTurnCheckpoint ?? latestWorktreeBaseCommit;
  }

  hasThreadActivityAfterSeq(projectId: string, threadId: string, afterSeq: number): boolean {
    const fastMatch = canFastSubstringMatchJson(threadId);
    const iter = this.prepareRead(
      `SELECT aggregate_id, payload_json
       FROM event_log
       WHERE project_id = ? AND seq > ?
         AND event_type IN (
           'TurnRequested',
           'TurnDispatched',
           'TurnCompleted',
           'TurnFailed',
           'TurnInterrupted',
           'MessageStarted',
           'MessageCompleted'
         )`,
    ).iterate(projectId, afterSeq) as IterableIterator<{
      aggregate_id: string;
      payload_json: string;
    }>;
    for (const row of iter) {
      if (row.aggregate_id === threadId) {
        return true;
      }
      if (fastMatch && !row.payload_json.includes(threadId)) {
        continue;
      }
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      if (parsed["threadId"] === threadId) {
        return true;
      }
      const turnObj = parsed["turn"] as { threadId?: unknown } | undefined;
      if (turnObj?.threadId === threadId) {
        return true;
      }
      const itemObj = parsed["item"] as { threadId?: unknown } | undefined;
      if (itemObj?.threadId === threadId) {
        return true;
      }
    }
    return false;
  }

  readEventsSince(projectId: string | null, afterSeq = 0): StoredEventRow[] {
    const rows = (
      projectId === null
        ? this.prepareRead(
            `SELECT seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id,
                    event_type, event_version, command_id, payload_json, created_at
             FROM event_log
             WHERE seq > ?
             ORDER BY seq ASC`,
          ).all(afterSeq)
        : this.prepareRead(
            `SELECT seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id,
                    event_type, event_version, command_id, payload_json, created_at
             FROM event_log
             WHERE project_id = ? AND seq > ?
             ORDER BY seq ASC`,
          ).all(projectId, afterSeq)
    ) as RawEventRow[];

    return rows.map((row) => ({
      seq: row.seq,
      eventId: row.event_id,
      projectId: row.project_id,
      repoId: row.repo_id,
      aggregateKind: row.aggregate_kind,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      commandId: row.command_id,
      payloadJson: row.payload_json,
      createdAt: row.created_at,
    }));
  }

  readMessageBody(messageId: string): string | null {
    const row = this.prepareRead(`SELECT text FROM messages WHERE id = ?`).get(messageId) as
      | { text: string }
      | undefined;
    return row ? row.text : null;
  }

  readMessageThreadId(messageId: string): string | null {
    const row = this.prepareRead(`SELECT thread_id FROM messages WHERE id = ?`).get(messageId) as
      | { thread_id: string }
      | undefined;
    return row ? row.thread_id : null;
  }

  listMessageAttachmentsForThread(threadId: string): PromptAttachment[] {
    const rows = this.prepareRead(
      `SELECT attachments_json FROM messages WHERE thread_id = ? AND attachments_json IS NOT NULL`,
    ).all(threadId) as Array<{ attachments_json: string }>;
    const out: PromptAttachment[] = [];
    for (const row of rows) {
      try {
        const parsed: unknown = JSON.parse(row.attachments_json);
        if (Array.isArray(parsed)) {
          out.push(...(parsed as PromptAttachment[]));
        }
      } catch {
        // Ignore malformed attachment JSON
      }
    }
    return out;
  }

  readOrchestratorState(): OrchestratorState {
    return this.txReadOrchestratorState();
  }

  private readAllSharedContexts(projectIds: readonly string[]): Record<string, SharedContextState> {
    if (projectIds.length === 0) {
      return {};
    }
    const docsByProject: Record<
      string,
      Partial<Record<SharedContextDocName, SharedContextDoc>>
    > = {};
    const entriesByProject: Record<string, SharedContextEntry[]> = {};
    const proposalsByProject: Record<string, SharedContextProposal[]> = {};
    const fallbackVersionByProject: Record<string, number> = {};

    for (const pid of projectIds) {
      docsByProject[pid] = {};
      entriesByProject[pid] = [];
      proposalsByProject[pid] = [];
      fallbackVersionByProject[pid] = 0;
    }

    const docRows = this.prepareRead(
      `SELECT * FROM shared_context_docs ORDER BY project_id ASC, doc_name ASC`,
    ).all() as RawSharedContextDocRow[];
    for (const row of docRows) {
      const docs = docsByProject[row.project_id];
      if (!docs) {
        continue;
      }
      const docName = row.doc_name as SharedContextDocName;
      docs[docName] = {
        projectId: row.project_id,
        docName,
        version: row.version,
        sections: parseSharedContextSections(row.sections_json),
        updatedAt: row.updated_at,
      };
      if (row.version > (fallbackVersionByProject[row.project_id] ?? 0)) {
        fallbackVersionByProject[row.project_id] = row.version;
      }
    }

    const entryRows = this.prepareRead(
      `SELECT * FROM shared_context_entries ORDER BY project_id ASC, version_added ASC, created_at ASC`,
    ).all() as RawSharedContextEntryRow[];
    for (const row of entryRows) {
      const entries = entriesByProject[row.project_id];
      if (!entries) {
        continue;
      }
      if (row.version_added > (fallbackVersionByProject[row.project_id] ?? 0)) {
        fallbackVersionByProject[row.project_id] = row.version_added;
      }
      entries.push({
        id: row.id,
        projectId: row.project_id,
        docName: row.doc_name as SharedContextEntryDocName,
        authorRole: row.author_role as SharedContextAuthorRole,
        sourceThreadId: row.source_thread_id,
        title: row.title,
        body: row.body,
        versionAdded: row.version_added,
        status: row.status,
        retiredReason: row.retired_reason ?? null,
        absorbedInto: row.absorbed_into,
        retiredAtVersion: row.retired_at_version,
        createdAt: row.created_at,
      });
    }

    const proposalRows = this.prepareRead(
      `SELECT * FROM shared_context_proposals ORDER BY project_id ASC, created_at ASC`,
    ).all() as RawSharedContextProposalRow[];
    for (const row of proposalRows) {
      const proposals = proposalsByProject[row.project_id];
      if (!proposals) {
        continue;
      }
      proposals.push({
        id: row.id,
        projectId: row.project_id,
        workerThreadId: row.worker_thread_id,
        targetDoc: row.target_doc,
        title: row.title,
        body: row.body,
        status: row.status,
        createdAt: row.created_at,
      });
    }

    const out: Record<string, SharedContextState> = {};
    for (const pid of projectIds) {
      const { eventOverallVersion, lastRewriteVersion } =
        this.readLatestSharedContextEventVersion(pid);
      out[pid] = {
        lastRewriteVersion,
        ...this.readCurations(pid),
        docs: docsByProject[pid] ?? {},
        entries: entriesByProject[pid] ?? [],
        proposals: proposalsByProject[pid] ?? [],
        overallVersion: Math.max(fallbackVersionByProject[pid] ?? 0, eventOverallVersion),
      };
    }
    return out;
  }

  private readOrchestratorStateImpl(): OrchestratorState {
    const projects: Record<string, Project> = {};
    const projectIds: string[] = [];
    for (const row of this.prepareRead(`SELECT * FROM projects`).all() as RawProjectRow[]) {
      const p = mapProject(row);
      projects[p.id] = p;
      projectIds.push(p.id);
    }

    const repositories: Record<string, ProjectRepository> = {};
    const detachedRepositories: Record<string, ProjectRepository> = {};
    for (const row of this.prepareRead(
      `SELECT * FROM project_repositories`,
    ).all() as RawRepoRow[]) {
      const r = mapRepo(row);
      (row.attached ? repositories : detachedRepositories)[r.id] = r;
    }

    const threads: Record<string, Thread> = {};
    const nextOrdinalByThread: Record<string, number> = {};
    const coordThreadIds = new Set<string>();
    const coordProjectIds = new Set<string>();
    const singleCoordByProject = new Map<string, string | null>();
    for (const row of this.prepareRead(`SELECT * FROM threads`).all() as RawThreadRow[]) {
      const t = mapThread(row);
      threads[t.id] = t;
      nextOrdinalByThread[t.id] = 0;
      if (t.role === "coordinator") {
        coordThreadIds.add(t.id);
        coordProjectIds.add(t.projectId);
        if (singleCoordByProject.has(t.projectId)) {
          singleCoordByProject.set(t.projectId, null);
        } else {
          singleCoordByProject.set(t.projectId, canFastSubstringMatchJson(t.id) ? t.id : null);
        }
      }
    }

    const turns: Record<string, Turn> = {};
    for (const row of this.prepareRead(`SELECT * FROM turns`).all() as RawTurnRow[]) {
      const turn = mapTurn(row);
      turns[turn.id] = turn;
    }

    // Preserve exact nextOrdinalByThread for every thread (including archived/trashed threads
    // that may later be restored) using covering (thread_id, ordinal) indexes without loading
    // heavy historical text/tool payloads into OrchestratorState RAM.
    for (const row of this.prepareRead(
      `SELECT thread_id, MAX(ordinal) + 1 AS next_ord FROM messages GROUP BY thread_id`,
    ).all() as Array<{ thread_id: string; next_ord: number }>) {
      const cur = nextOrdinalByThread[row.thread_id] ?? 0;
      if (row.next_ord > cur) {
        nextOrdinalByThread[row.thread_id] = row.next_ord;
      }
    }
    for (const row of this.prepareRead(
      `SELECT thread_id, MAX(ordinal) + 1 AS next_ord FROM tool_calls GROUP BY thread_id
       UNION ALL SELECT thread_id, MAX(ordinal) + 1 AS next_ord FROM html_artifacts GROUP BY thread_id`,
    ).all() as Array<{ thread_id: string; next_ord: number }>) {
      const cur = nextOrdinalByThread[row.thread_id] ?? 0;
      if (row.next_ord > cur) {
        nextOrdinalByThread[row.thread_id] = row.next_ord;
      }
    }

    // Omit durable messages/toolCalls of archived or hidden/trashed threads (and hidden projects)
    // from in-memory OrchestratorState while keeping SQLite authoritative for snapshots & history.
    // Always include streaming messages / running tool calls so startup recovery never misses them.
    const messages: Record<string, MessageItem> = {};
    for (const row of this.prepareRead(
      `SELECT m.*
       FROM messages m
       INNER JOIN threads th ON th.id = m.thread_id
       ${VISIBLE_THREAD_JOIN}
       WHERE m.status = 'streaming'
          OR (th.status <> 'archived' AND ${VISIBLE_THREAD_WHERE})`,
    ).all() as RawMessageRow[]) {
      const m = mapMessage(row);
      messages[m.id] = m;
    }

    const toolCalls: Record<string, ToolCallItem> = {};
    for (const row of this.prepareRead(
      `SELECT tc.*
       FROM tool_calls tc
       INNER JOIN threads th ON th.id = tc.thread_id
       ${VISIBLE_THREAD_JOIN}
       WHERE tc.status = 'running'
          OR (th.status <> 'archived' AND ${VISIBLE_THREAD_WHERE})`,
    ).all() as RawToolCallRow[]) {
      const tc = mapToolCall(row);
      toolCalls[tc.id] = tc;
    }

    const permissions: Record<string, Permission> = {};
    for (const row of this.prepareRead(`SELECT * FROM permissions`).all() as RawPermissionRow[]) {
      const perm = mapPermission(row);
      permissions[perm.id] = perm;
    }

    const elicitations: Record<string, Elicitation> = {};
    for (const row of this.prepareRead(
      `SELECT * FROM elicitations ORDER BY created_at ASC, id ASC`,
    ).all() as RawElicitationRow[]) {
      const elicitation = mapElicitationRow(row);
      elicitations[elicitation.id] = elicitation;
    }

    const worktrees = selectPreferredWorktrees(
      this.prepareRead(
        `SELECT tw.*, COALESCE(pr.is_primary, 0) AS _is_primary
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         ORDER BY tw.thread_id ASC, tw.repo_id ASC`,
      ).all() as Array<RawWorktreeRow & { _is_primary: number }>,
    );

    const conflicts = this.readConflictsMap();
    for (const [tid, list] of Object.entries(conflicts)) {
      const existing = threads[tid];
      if (existing) {
        threads[tid] = { ...existing, conflictDetails: list };
      }
    }

    const prs = this.readPullRequestsMap();

    const tasks: Record<string, TaskItem> = {};
    for (const task of this.listTasks()) {
      tasks[task.id] = task;
    }

    const sharedContextByProject = this.readAllSharedContexts(projectIds);

    const inboxItems: Record<string, CoordinatorInboxItem> = {};
    const inboxRows = this.prepareRead(
      `SELECT * FROM coordinator_inbox ORDER BY created_seq ASC`,
    ).all() as RawInboxRow[];
    for (const row of inboxRows) {
      const th = threads[row.thread_id];
      inboxItems[row.id] = mapInboxRow(row, th?.projectId);
    }

    const autonomous = this.readAutonomousStateMapWithCoords(
      undefined,
      coordThreadIds,
      coordProjectIds,
      singleCoordByProject,
    );
    for (const pid of projectIds) {
      if (!(pid in autonomous.turnsByProject)) {
        autonomous.turnsByProject[pid] = 0;
      }
      if (!(pid in autonomous.pausedByProject)) {
        autonomous.pausedByProject[pid] = false;
      }
    }

    const violations = this.readViolationsMap();

    const btwChips: Record<string, BtwChipItem> = {};
    for (const row of this.prepareRead(`SELECT * FROM btw_chips`).all() as RawBtwChipRow[]) {
      const chip = mapBtwChipRow(row);
      btwChips[chip.id] = chip;
      const cur = nextOrdinalByThread[chip.threadId] ?? 0;
      if (row.ordinal + 1 > cur) {
        nextOrdinalByThread[chip.threadId] = row.ordinal + 1;
      }
    }

    const arenas: Record<string, ArenaGroup> = {};
    for (const arena of this.listArenas()) {
      arenas[arena.id] = arena;
    }

    const engineCircuits = this.readEngineCircuits();

    const failoverSuggestions: Record<string, FailoverSuggestion> = {};
    for (const suggestion of this.listFailoverSuggestions()) {
      failoverSuggestions[suggestion.id] = suggestion;
    }

    const pendingHandoverByThread: Record<string, PendingFailoverHandover> = {};
    const hasFailoverEvents =
      this.prepareRead(
        `SELECT 1 FROM event_log
         WHERE event_type IN ('FailoverSuggested', 'FailoverResolved')
         LIMIT 1`,
      ).get() !== undefined;

    if (hasFailoverEvents) {
      const activeTurnsByThread = new Map<string, Set<string>>();
      const activeTurnTrustByThread = new Map<string, TrustLevel>();
      const handoverHistoryRows = this.prepareRead(
        `SELECT event_type, payload_json
         FROM event_log
         WHERE event_type IN (
           'TurnRequested',
           'TurnCompleted',
           'TurnInterrupted',
           'TurnFailed',
           'ThreadEngineSwitched',
           'ThreadStatusChanged',
           'FailoverSuggested',
           'FailoverResolved'
         )
         ORDER BY seq ASC`,
      ).all() as Array<{ event_type: string; payload_json: string }>;
      for (const row of handoverHistoryRows) {
        const parsed = parseJsonRecord(row.payload_json);
        if (!parsed) {
          continue;
        }
        switch (row.event_type) {
          case "TurnRequested": {
            const turnObj = parsed["turn"] as
              | { id?: unknown; threadId?: unknown; trustLevel?: unknown }
              | undefined;
            if (typeof turnObj?.threadId === "string" && typeof turnObj?.id === "string") {
              let set = activeTurnsByThread.get(turnObj.threadId);
              if (!set) {
                set = new Set<string>();
                activeTurnsByThread.set(turnObj.threadId, set);
              }
              set.add(turnObj.id);
              const tl: TrustLevel = turnObj.trustLevel === "untrusted" ? "untrusted" : "trusted";
              activeTurnTrustByThread.set(turnObj.threadId, tl);
              delete pendingHandoverByThread[turnObj.threadId];
            }
            break;
          }
          case "TurnCompleted":
          case "TurnInterrupted":
          case "TurnFailed": {
            const tid = parsed["threadId"];
            const turnId = parsed["turnId"];
            if (typeof tid === "string" && typeof turnId === "string") {
              const set = activeTurnsByThread.get(tid);
              set?.delete(turnId);
              if (!set || set.size === 0) {
                activeTurnTrustByThread.delete(tid);
              }
              if (
                row.event_type === "TurnInterrupted" &&
                (parsed["clearPendingHandover"] === true ||
                  parsed["reason"] === "cancelled_by_user")
              ) {
                delete pendingHandoverByThread[tid];
              }
            }
            break;
          }
          case "ThreadEngineSwitched": {
            const tid = parsed["threadId"];
            const engine = parsed["engine"];
            if (
              typeof tid === "string" &&
              typeof engine === "string" &&
              pendingHandoverByThread[tid] &&
              pendingHandoverByThread[tid].targetEngine !== engine
            ) {
              delete pendingHandoverByThread[tid];
            }
            break;
          }
          case "ThreadStatusChanged": {
            const tid = parsed["threadId"];
            const status = parsed["status"];
            if (typeof tid === "string" && status === "archived") {
              delete pendingHandoverByThread[tid];
            }
            break;
          }
          case "FailoverSuggested":
          case "FailoverResolved": {
            const sug = parsed["suggestion"] as FailoverSuggestion | undefined;
            if (!sug || typeof sug.threadId !== "string" || typeof sug.id !== "string") {
              break;
            }
            if (sug.status === "accepted" && sug.suggestedEngine !== null) {
              const resolvedTrustLevel: TrustLevel =
                sug.trustLevel === "untrusted"
                  ? "untrusted"
                  : sug.trustLevel === "trusted"
                    ? "trusted"
                    : activeTurnTrustByThread.get(sug.threadId) === "untrusted"
                      ? "untrusted"
                      : "trusted";
              pendingHandoverByThread[sug.threadId] = {
                suggestionId: sug.id,
                failedEngine: sug.failedEngine,
                targetEngine: sug.suggestedEngine,
                reason: sug.reason,
                isAuto: row.event_type === "FailoverSuggested",
                trustLevel: resolvedTrustLevel,
              };
            } else if (
              sug.status === "dismissed" &&
              pendingHandoverByThread[sug.threadId]?.suggestionId === sug.id
            ) {
              delete pendingHandoverByThread[sug.threadId];
            }
            break;
          }
        }
      }
    }

    const verificationSpecs: Record<string, RepositoryVerificationSpec> = {};
    for (const spec of this.listRepositoryVerificationSpecs()) {
      verificationSpecs[spec.repoId] = spec;
    }

    const verificationRuns: Record<string, VerificationRun> = {};
    for (const run of this.listVerificationRuns()) {
      verificationRuns[run.id] = run;
    }

    const reviewVerdicts: Record<string, ReviewVerdict> = {};
    for (const verdict of this.listReviewVerdicts()) {
      reviewVerdicts[verdict.id] = verdict;
    }

    const decisions: Record<string, Decision> = {};
    for (const dec of this.listDecisions()) {
      decisions[dec.id] = dec;
    }

    const executionPlans: Record<string, ExecutionPlan> = {};
    for (const plan of this.listExecutionPlans()) {
      executionPlans[plan.id] = plan;
    }

    const executionPlanNodes: Record<string, ExecutionPlanNode[]> = {};
    for (const node of this.listExecutionPlanNodes()) {
      const list = executionPlanNodes[node.planId] ?? [];
      list.push(node);
      executionPlanNodes[node.planId] = list;
    }

    const routingOutcomes: Record<string, RoutingOutcome> = {};
    for (const outcome of this.listRoutingOutcomes()) {
      routingOutcomes[outcome.id] = outcome;
    }

    const integrationTrains: Record<string, IntegrationTrain> = {};
    for (const train of this.listIntegrationTrains()) {
      integrationTrains[train.id] = train;
    }

    const workspaceVerificationRuns: Record<string, WorkspaceVerificationRun> = {};
    for (const run of this.listWorkspaceVerificationRuns()) {
      workspaceVerificationRuns[run.id] = run;
    }

    const mediaArtifacts: Record<string, MediaArtifact> = {};
    for (const row of this.prepareRead(
      `SELECT * FROM media_artifacts ORDER BY created_at ASC, id ASC`,
    ).all() as RawMediaArtifactRow[]) {
      const mapped = mapMediaArtifactRow(row);
      mediaArtifacts[mapped.id] = mapped;
    }

    const repoBaseShaByRepoId: Record<string, string> = {};
    const baseAdvancedRows = this.prepareRead(
      `SELECT payload_json
       FROM event_log
       WHERE event_type = 'RepositoryBaseAdvanced'
       ORDER BY seq ASC`,
    ).all() as Array<{ payload_json: string }>;
    for (const row of baseAdvancedRows) {
      const parsed = parseJsonRecord(row.payload_json);
      if (
        parsed &&
        typeof parsed["repoId"] === "string" &&
        typeof parsed["currentBaseSha"] === "string"
      ) {
        repoBaseShaByRepoId[parsed["repoId"]] = parsed["currentBaseSha"];
      }
    }

    return {
      projects,
      repositories,
      detachedRepositories,
      threads,
      turns,
      messages,
      toolCalls,
      privilegedCommands: Object.fromEntries(
        this.listActivePrivilegedCommands().map((item) => [item.operationId, item]),
      ),
      permissions,
      elicitations,
      worktrees,
      conflicts,
      prs,
      nextOrdinalByThread,
      tasks,
      ...this.readWorkRequestLedger(),
      sharedContextByProject,
      inboxItems,
      autonomousTurnsSinceUserByProject: autonomous.turnsByProject,
      autonomousPausedByProject: autonomous.pausedByProject,
      spawnDedupKeys: {},
      violations,
      btwChips,
      arenas,
      engineCircuits,
      failoverSuggestions,
      pendingHandoverByThread,
      subscriptions: this.readSubscriptionsMap(),
      subscriptionDedupeKeys: this.readSubscriptionDedupeKeyMap(),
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
  }

  /** 親が非表示なら、チャットごとの状態と期限を保ったまま親だけを一覧に出す。 */
  readSidebar(now = Date.now()) {
    return this.txReadSidebar(now);
  }

  private readSidebarImpl(now = Date.now()) {
    const { projects, libraryItems, threadSummaries } = this.readSidebarInternal(now);
    return { projects, libraryItems, threadSummaries };
  }

  private readSidebarInternal(now = Date.now()) {
    const projects: Record<string, Project> = {};
    const libraryItems: LibraryItem[] = [];
    const hiddenProjects = new Set<string>();
    for (const row of this.prepareRead(
      "SELECT * FROM projects ORDER BY created_at ASC",
    ).all() as RawProjectRow[]) {
      const project = mapProject(row);
      if (project.library && isHidden(project)) {
        hiddenProjects.add(project.id);
        if (!isTrashExpired(project.library, now))
          libraryItems.push({
            target: { kind: "project" },
            projectId: project.id,
            name: project.name,
            library: project.library,
          });
      } else {
        projects[project.id] = project;
      }
    }
    for (const row of this.prepareRead(
      "SELECT id, project_id, role, title, library_status, library_changed_at, library_version FROM threads WHERE (role = 'chat' AND library_status <> 'active') OR (role = 'worker' AND library_status = 'trashed') ORDER BY library_changed_at DESC",
    ).all() as Pick<RawThreadRow, "id" | "project_id" | "title" | "role" | keyof LibraryRow>[]) {
      const { library } = libraryFields(row);
      const projectId = row.project_id ?? CHAT_SCOPE;
      if (
        row.id.startsWith("triage:") ||
        !library ||
        hiddenProjects.has(projectId) ||
        isTrashExpired(library, now)
      )
        continue;
      libraryItems.push({
        target: { kind: row.role === "worker" ? "worker" : "chat", threadId: row.id },
        projectId,
        name: row.title,
        library,
      });
    }
    for (const row of this.prepareRead(
      "SELECT id, project_id, title, library_status, library_changed_at, library_version FROM arenas WHERE library_status = 'trashed' ORDER BY library_changed_at DESC",
    ).all() as Pick<RawArenaRow, "id" | "project_id" | "title" | keyof LibraryRow>[]) {
      const { library } = libraryFields(row);
      if (!library || hiddenProjects.has(row.project_id) || isTrashExpired(library, now)) continue;
      libraryItems.push({
        target: { kind: "arena", arenaGroupId: row.id },
        projectId: row.project_id,
        name: row.title,
        library,
      });
    }
    if (libraryItems.length > 1) {
      libraryItems.sort((a, b) => b.library.changedAt - a.library.changedAt);
    }
    return {
      projects,
      libraryItems,
      threadSummaries: this.readAllThreadSummariesImpl(hiddenProjects.size === 0),
      hiddenProjects,
    };
  }

  /**
   * Builds a self-contained WorkspaceProjectionSnapshot on the read-only connection,
   * synchronously merging any in-memory live streaming text in the same event loop tick.
   */
  readWorkspaceSnapshot(
    projectId: string,
    liveInflightText?: ReadonlyMap<string, string>,
    safeMode?: SafeModeState,
    options?: ReadWorkspaceSnapshotOptions,
  ): { readonly seq: number; readonly state: WorkspaceProjectionSnapshot } {
    return this.txReadWorkspaceSnapshot(projectId, liveInflightText, safeMode, options);
  }

  /**
   * Reads bounded trailing timeline item IDs, item payloads, referenced turns, and pagination
   * metadata for a single visible thread on demand (used to hydrate archived threads omitted
   * from compact workspace snapshots).
   */
  readThreadHistory(
    threadId: string,
    liveInflightText?: ReadonlyMap<string, string>,
  ): ThreadHistoryResult | null {
    return this.txReadThreadHistory(threadId, liveInflightText);
  }

  /**
   * Reads a cursor-paginated slice of older timeline items (`ordinal < beforeOrdinal`) and their
   * referenced turns for a single active, visible thread within `projectId`.
   */
  readThreadTimelinePage(
    projectId: string,
    threadId: string,
    beforeOrdinal: number,
    limit = DEFAULT_TIMELINE_PAGE_LIMIT,
    liveInflightText?: ReadonlyMap<string, string>,
  ): ThreadTimelinePageResult | null {
    return this.txReadThreadTimelinePage(
      projectId,
      threadId,
      beforeOrdinal,
      limit,
      liveInflightText,
    );
  }

  private hasOlderTimelineItemBefore(
    threadId: string,
    ordinal: number,
    includeBtwChips: boolean,
  ): boolean {
    if (
      this.prepareRead(`SELECT 1 FROM messages WHERE thread_id = ? AND ordinal < ? LIMIT 1`).get(
        threadId,
        ordinal,
      ) !== undefined
    ) {
      return true;
    }
    if (
      this.prepareRead(`SELECT 1 FROM tool_calls WHERE thread_id = ? AND ordinal < ? LIMIT 1`).get(
        threadId,
        ordinal,
      ) !== undefined
    ) {
      return true;
    }
    if (
      this.prepareRead(
        `SELECT 1 FROM html_artifacts WHERE thread_id = ? AND ordinal < ? LIMIT 1`,
      ).get(threadId, ordinal) !== undefined
    ) {
      return true;
    }
    if (
      includeBtwChips &&
      this.prepareRead(`SELECT 1 FROM btw_chips WHERE thread_id = ? AND ordinal < ? LIMIT 1`).get(
        threadId,
        ordinal,
      ) !== undefined
    ) {
      return true;
    }
    return false;
  }

  private readThreadTimelineSlice(options: {
    readonly threadId: string;
    readonly limit: number | null;
    readonly beforeOrdinal: number | null;
    readonly liveInflightText?: ReadonlyMap<string, string> | undefined;
    readonly includeBtwChips: boolean;
    readonly includeInflightOutsideWindow: boolean;
  }): {
    readonly itemIds: string[];
    readonly items: Record<string, TimelineItem>;
    readonly referencedTurnIds: Set<string>;
    readonly hasMore: boolean;
    readonly oldestOrdinal: number | null;
  } {
    const {
      threadId,
      limit,
      beforeOrdinal,
      liveInflightText,
      includeBtwChips,
      includeInflightOutsideWindow,
    } = options;

    type CandidateEntry = {
      readonly id: string;
      readonly ordinal: number;
      readonly item: TimelineItem;
      readonly turnId: string | null;
    };

    const fetchLimit = limit !== null ? limit + 1 : null;
    const candidates: CandidateEntry[] = [];

    const msgRows = (
      beforeOrdinal !== null
        ? fetchLimit !== null
          ? this.prepareRead(
              `SELECT * FROM messages WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
            ).all(threadId, beforeOrdinal, fetchLimit)
          : this.prepareRead(
              `SELECT * FROM messages WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
            ).all(threadId, beforeOrdinal)
        : fetchLimit !== null
          ? this.prepareRead(
              `SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
            ).all(threadId, fetchLimit)
          : this.prepareRead(`SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal ASC`).all(
              threadId,
            )
    ) as RawMessageRow[];
    for (const row of msgRows) {
      const mapped = mapMessage(row);
      const liveText = mapped.status === "streaming" ? liveInflightText?.get(mapped.id) : undefined;
      const merged: MessageItem = liveText !== undefined ? { ...mapped, text: liveText } : mapped;
      candidates.push({
        id: merged.id,
        ordinal: row.ordinal,
        item: merged,
        turnId: merged.turnId,
      });
    }

    const toolCallRows = (
      beforeOrdinal !== null
        ? fetchLimit !== null
          ? this.prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
            ).all(threadId, beforeOrdinal, fetchLimit)
          : this.prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
            ).all(threadId, beforeOrdinal)
        : fetchLimit !== null
          ? this.prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
            ).all(threadId, fetchLimit)
          : this.prepareRead(
              `SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal ASC`,
            ).all(threadId)
    ) as RawToolCallRow[];
    for (const row of toolCallRows) {
      const mapped = mapToolCall(row);
      candidates.push({
        id: mapped.id,
        ordinal: row.ordinal,
        item: mapped,
        turnId: mapped.turnId,
      });
    }

    const artifactRows = (
      beforeOrdinal !== null
        ? fetchLimit !== null
          ? this.prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
            ).all(threadId, beforeOrdinal, fetchLimit)
          : this.prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
            ).all(threadId, beforeOrdinal)
        : fetchLimit !== null
          ? this.prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
            ).all(threadId, fetchLimit)
          : this.prepareRead(
              `SELECT * FROM html_artifacts WHERE thread_id = ? ORDER BY ordinal ASC`,
            ).all(threadId)
    ) as RawHtmlArtifactRow[];
    for (const row of artifactRows) {
      const mapped = mapHtmlArtifact(row);
      candidates.push({
        id: mapped.id,
        ordinal: row.ordinal,
        item: mapped,
        turnId: mapped.turnId,
      });
    }

    if (includeBtwChips) {
      const btwRows = (
        beforeOrdinal !== null
          ? fetchLimit !== null
            ? this.prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
              ).all(threadId, beforeOrdinal, fetchLimit)
            : this.prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal ASC`,
              ).all(threadId, beforeOrdinal)
          : fetchLimit !== null
            ? this.prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal DESC LIMIT ?`,
              ).all(threadId, fetchLimit)
            : this.prepareRead(
                `SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal ASC`,
              ).all(threadId)
      ) as RawBtwChipRow[];
      for (const row of btwRows) {
        const mapped = mapBtwChipRow(row);
        candidates.push({
          id: mapped.id,
          ordinal: row.ordinal,
          item: mapped,
          turnId: null,
        });
      }
    }

    if (candidates.length > 1) {
      candidates.sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    let windowEntries: CandidateEntry[];
    let hasMore = false;
    let oldestOrdinal: number | null = null;

    if (candidates.length === 0) {
      windowEntries = [];
    } else if (limit === null || candidates.length <= limit) {
      windowEntries = candidates;
      oldestOrdinal = windowEntries[0]?.ordinal ?? null;
      hasMore = false;
    } else {
      let cutIndex = candidates.length - limit;
      while (cutIndex > 0) {
        const prevEntry = candidates[cutIndex - 1];
        const curEntry = candidates[cutIndex];
        if (!prevEntry || !curEntry || prevEntry.ordinal !== curEntry.ordinal) {
          break;
        }
        cutIndex -= 1;
      }
      windowEntries = candidates.slice(cutIndex);
      oldestOrdinal = windowEntries[0]?.ordinal ?? null;
      hasMore =
        cutIndex > 0
          ? true
          : oldestOrdinal !== null &&
            this.hasOlderTimelineItemBefore(threadId, oldestOrdinal, includeBtwChips);
    }

    let finalEntries = windowEntries;
    if (includeInflightOutsideWindow && hasMore) {
      const includedIds = new Set(windowEntries.map((entry) => entry.id));
      const pinnedEntries: CandidateEntry[] = [];
      const streamingRows = this.prepareRead(
        `SELECT * FROM messages WHERE thread_id = ? AND status = 'streaming'`,
      ).all(threadId) as RawMessageRow[];
      for (const row of streamingRows) {
        if (includedIds.has(row.id)) continue;
        const mapped = mapMessage(row);
        const liveText = liveInflightText?.get(mapped.id);
        const merged: MessageItem = liveText !== undefined ? { ...mapped, text: liveText } : mapped;
        includedIds.add(merged.id);
        pinnedEntries.push({
          id: merged.id,
          ordinal: row.ordinal,
          item: merged,
          turnId: merged.turnId,
        });
      }
      const runningToolRows = this.prepareRead(
        `SELECT * FROM tool_calls WHERE thread_id = ? AND status = 'running'`,
      ).all(threadId) as RawToolCallRow[];
      for (const row of runningToolRows) {
        if (includedIds.has(row.id)) continue;
        const mapped = mapToolCall(row);
        includedIds.add(mapped.id);
        pinnedEntries.push({
          id: mapped.id,
          ordinal: row.ordinal,
          item: mapped,
          turnId: mapped.turnId,
        });
      }
      if (pinnedEntries.length > 0) {
        finalEntries = [...pinnedEntries, ...windowEntries].sort(
          (a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      }
    }

    const itemIds: string[] = [];
    const items: Record<string, TimelineItem> = {};
    const referencedTurnIds = new Set<string>();
    for (const entry of finalEntries) {
      itemIds.push(entry.id);
      items[entry.id] = entry.item;
      if (entry.turnId !== null) {
        referencedTurnIds.add(entry.turnId);
      }
    }

    return {
      itemIds,
      items,
      referencedTurnIds,
      hasMore,
      oldestOrdinal,
    };
  }

  private readTurnsByIds(turnIds: ReadonlySet<string>): Record<string, Turn> {
    const out: Record<string, Turn> = {};
    if (turnIds.size === 0) {
      return out;
    }
    const ids = Array.from(turnIds);
    const rows =
      ids.length === 1
        ? (() => {
            const row = this.prepareRead(`SELECT * FROM turns WHERE id = ?`).get(ids[0]) as
              | RawTurnRow
              | undefined;
            return row ? [row] : [];
          })()
        : (this.prepareRead(`SELECT * FROM turns WHERE id IN (SELECT value FROM json_each(?))`).all(
            JSON.stringify(ids),
          ) as RawTurnRow[]);
    for (const row of rows) {
      const turn = mapTurn(row);
      out[turn.id] = turn;
    }
    return out;
  }

  private readThreadHistoryImpl(
    threadId: string,
    liveInflightText?: ReadonlyMap<string, string>,
  ): ThreadHistoryResult | null {
    const visible = this.prepareRead(
      `SELECT th.id
       FROM threads th
       ${VISIBLE_THREAD_JOIN}
       WHERE th.id = ? AND ${VISIBLE_THREAD_WHERE}`,
    ).get(threadId) as { id: string } | undefined;
    if (!visible) {
      return null;
    }
    const slice = this.readThreadTimelineSlice({
      threadId,
      limit: DEFAULT_SNAPSHOT_TIMELINE_LIMIT,
      beforeOrdinal: null,
      liveInflightText,
      includeBtwChips: true,
      includeInflightOutsideWindow: true,
    });
    const turns = this.readTurnsByIds(slice.referencedTurnIds);
    const elicitations = this.readElicitationsByTurnIds(threadId, slice.referencedTurnIds);
    const permissions = this.readPermissionsByTurnIds(threadId, slice.referencedTurnIds);
    return {
      timeline: slice.itemIds,
      items: slice.items,
      turns,
      elicitations,
      permissions,
      hasMore: slice.hasMore,
      oldestOrdinal: slice.oldestOrdinal,
    };
  }

  private readElicitationsByTurnIds(
    threadId: string,
    turnIds: ReadonlySet<string>,
  ): Record<string, Elicitation> {
    const out: Record<string, Elicitation> = {};
    if (turnIds.size === 0) {
      return out;
    }
    const ids = Array.from(turnIds);
    const rows = (
      ids.length === 1
        ? this.prepareRead(
            `SELECT * FROM elicitations WHERE thread_id = ? AND turn_id = ? ORDER BY created_at ASC`,
          ).all(threadId, ids[0])
        : this.prepareRead(
            `SELECT * FROM elicitations
             WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?))
             ORDER BY created_at ASC`,
          ).all(threadId, JSON.stringify(ids))
    ) as RawElicitationRow[];
    for (const row of rows) {
      const elicitation = mapElicitationRow(row);
      out[elicitation.id] = elicitation;
    }
    return out;
  }

  private readPermissionsByTurnIds(
    threadId: string,
    turnIds: ReadonlySet<string>,
  ): Record<string, Permission> {
    const out: Record<string, Permission> = {};
    if (turnIds.size === 0) {
      return out;
    }
    const ids = Array.from(turnIds);
    const rows = (
      ids.length === 1
        ? this.prepareRead(
            `SELECT * FROM permissions WHERE thread_id = ? AND turn_id = ? ORDER BY created_at ASC`,
          ).all(threadId, ids[0])
        : this.prepareRead(
            `SELECT * FROM permissions
             WHERE thread_id = ? AND turn_id IN (SELECT value FROM json_each(?))
             ORDER BY created_at ASC`,
          ).all(threadId, JSON.stringify(ids))
    ) as RawPermissionRow[];
    for (const row of rows) {
      const permission = mapPermission(row);
      out[permission.id] = permission;
    }
    return out;
  }

  private readOlderUserMessageHints(
    threadId: string,
    beforeOrdinal: number,
  ): { readonly ids: string[]; readonly hasMore: boolean } {
    const rows = this.prepareRead(
      `SELECT id FROM messages
       WHERE thread_id = ? AND role = 'user' AND ordinal < ?
       ORDER BY ordinal DESC
       LIMIT ?`,
    ).all(threadId, beforeOrdinal, MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS + 1) as Array<{
      id: string;
    }>;
    const hasMore = rows.length > MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS;
    const sliced = hasMore ? rows.slice(0, MAX_SNAPSHOT_OLDER_USER_MESSAGE_IDS) : rows;
    return {
      ids: sliced.map((r) => r.id),
      hasMore,
    };
  }

  private readThreadTimelinePageImpl(
    projectId: string,
    threadId: string,
    beforeOrdinal: number,
    limit: number,
    liveInflightText?: ReadonlyMap<string, string>,
  ): ThreadTimelinePageResult | null {
    if (
      !projectId ||
      projectId === "@global" ||
      !threadId ||
      !Number.isSafeInteger(beforeOrdinal) ||
      beforeOrdinal < 0
    ) {
      return null;
    }
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(MAX_TIMELINE_PAGE_LIMIT, Math.floor(limit)))
      : DEFAULT_TIMELINE_PAGE_LIMIT;
    const threadProjectParam = projectId === CHAT_SCOPE ? null : projectId;
    const visible = this.prepareRead(
      `SELECT th.id
       FROM threads th
       ${VISIBLE_THREAD_JOIN}
       WHERE th.id = ?
         AND th.project_id IS ?
         AND ${VISIBLE_THREAD_WHERE}`,
    ).get(threadId, threadProjectParam) as { id: string } | undefined;
    if (!visible) {
      return null;
    }
    const slice = this.readThreadTimelineSlice({
      threadId,
      limit: safeLimit,
      beforeOrdinal,
      liveInflightText,
      includeBtwChips: projectId !== CHAT_SCOPE,
      includeInflightOutsideWindow: false,
    });
    const turns = this.readTurnsByIds(slice.referencedTurnIds);
    const elicitations = this.readElicitationsByTurnIds(threadId, slice.referencedTurnIds);
    const permissions = this.readPermissionsByTurnIds(threadId, slice.referencedTurnIds);
    return {
      itemIds: slice.itemIds,
      items: slice.items,
      turns,
      elicitations,
      permissions,
      hasMore: slice.hasMore,
      oldestOrdinal: slice.oldestOrdinal,
    };
  }

  private readWorkspaceSnapshotImpl(
    requestedProjectId: string,
    liveInflightText?: ReadonlyMap<string, string>,
    safeMode?: SafeModeState,
    options?: ReadWorkspaceSnapshotOptions,
  ): { readonly seq: number; readonly state: WorkspaceProjectionSnapshot } {
    const { projects, libraryItems, threadSummaries, hiddenProjects } = this.readSidebarInternal();
    let projectId = requestedProjectId;
    if (projectId && projectId !== CHAT_SCOPE && hiddenProjects.has(projectId)) {
      projectId = CHAT_SCOPE;
    }
    // Foreign-key constrained project tables cannot hold rows for CHAT_SCOPE or nonexistent projects.
    const isUnregisteredScope = projectId !== "" && !Object.hasOwn(projects, projectId);
    const seq = this.readLatestSeq(projectId);

    const repositories: Record<string, ProjectRepository> = {};
    if (!isUnregisteredScope) {
      const repoRows = (
        projectId
          ? this.prepareRead(
              `SELECT * FROM project_repositories WHERE attached = 1 AND project_id = ?`,
            ).all(projectId)
          : this.prepareRead(
              `SELECT r.*
               FROM project_repositories r
               INNER JOIN projects p ON p.id = r.project_id
               WHERE r.attached = 1 AND p.library_status = 'active'`,
            ).all()
      ) as RawRepoRow[];
      for (const row of repoRows) {
        const r = mapRepo(row);
        repositories[r.id] = r;
      }
    }

    const threadProjectParam = projectId === CHAT_SCOPE ? null : projectId;
    const threads: Record<string, Thread> = {};
    const threadRows = (
      projectId
        ? this.prepareRead(
            `SELECT * FROM threads WHERE project_id IS ? AND library_status = 'active' ORDER BY created_at ASC`,
          ).all(threadProjectParam)
        : hiddenProjects.size === 0
          ? this.prepareRead(
              `SELECT * FROM threads WHERE library_status = 'active' ORDER BY created_at ASC`,
            ).all()
          : this.prepareRead(
              `SELECT th.*
               FROM threads th
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE}
               ORDER BY th.created_at ASC`,
            ).all()
    ) as RawThreadRow[];
    const timeline: Record<string, string[]> = {};
    const timelinePagination: Record<string, ThreadTimelinePagination> = {};
    const coordThreadIds = new Set<string>();
    const excludeArchived = options?.excludeArchivedHistory === true;
    const includeThreadIds = options?.includeThreadIds;
    const rawTimelineLimit = options?.timelineLimitPerThread;
    const timelineLimit =
      rawTimelineLimit === null || rawTimelineLimit === Number.POSITIVE_INFINITY
        ? null
        : rawTimelineLimit !== undefined &&
            Number.isFinite(rawTimelineLimit) &&
            rawTimelineLimit >= 1
          ? Math.floor(rawTimelineLimit)
          : DEFAULT_SNAPSHOT_TIMELINE_LIMIT;
    const omittedHistoryThreadIds: string[] = [];
    const hydratedThreadIds: string[] = [];
    let primaryCoord: Thread | undefined;
    let threadCount = 0;

    for (const row of threadRows) {
      const t = mapThread(row);
      threads[t.id] = t;
      timeline[t.id] = [];
      threadCount += 1;
      if (excludeArchived && t.status === "archived" && !includeThreadIds?.has(t.id)) {
        omittedHistoryThreadIds.push(t.id);
      } else {
        hydratedThreadIds.push(t.id);
      }
      if (t.role === "coordinator") {
        coordThreadIds.add(t.id);
        if (!primaryCoord) {
          primaryCoord = t;
        }
      }
    }

    const latestTurnTieBreaks: Record<string, string> = Object.create(null);
    const turns: Record<string, Turn> = {};
    const permissions: Record<string, Permission> = {};
    const elicitations: Record<string, Elicitation> = {};
    const items: Record<string, TimelineItem> = {};
    let worktrees: Record<string, ThreadWorktreeInfo> = {};

    const arenas: Record<string, ArenaGroup> = {};
    const activeArenaWorkerIds = new Set<string>();
    if (!isUnregisteredScope) {
      for (const arena of this.listArenas(projectId || undefined)) {
        if (isHidden(arena)) continue;
        arenas[arena.id] = arena;
        if (arena.status === "running" || arena.status === "ready") {
          for (const wid of arena.workerThreadIds) {
            activeArenaWorkerIds.add(wid);
          }
        }
      }
    }

    const tasks: Record<string, TaskItem> = {};
    if (!isUnregisteredScope) {
      for (const task of this.listTasks(projectId || undefined)) {
        tasks[task.id] = task;
      }
    }

    const verificationSpecs: Record<string, RepositoryVerificationSpec> = {};
    const verificationRuns: Record<string, VerificationRun> = {};
    const reviewVerdicts: Record<string, ReviewVerdict> = {};
    const executionPlans: Record<string, ExecutionPlan> = {};
    const executionPlanNodes: Record<string, ExecutionPlanNode[]> = {};
    const integrationTrains: Record<string, IntegrationTrain> = {};
    const workspaceVerificationRuns: Record<string, WorkspaceVerificationRun> = {};
    if (!isUnregisteredScope) {
      for (const spec of this.listRepositoryVerificationSpecs(projectId || undefined)) {
        verificationSpecs[spec.repoId] = spec;
      }
      for (const run of this.listVerificationRuns(projectId || undefined)) {
        verificationRuns[run.id] = run;
      }
      for (const verdict of this.listReviewVerdicts(projectId || undefined)) {
        reviewVerdicts[verdict.id] = verdict;
      }
      for (const plan of this.listExecutionPlans(projectId || undefined)) {
        executionPlans[plan.id] = plan;
        executionPlanNodes[plan.id] = [];
      }
      for (const node of this.listExecutionPlanNodes()) {
        const list = executionPlanNodes[node.planId];
        if (list) {
          list.push(node);
        }
      }
      for (const train of this.listIntegrationTrains(projectId || undefined)) {
        integrationTrains[train.id] = train;
      }
      for (const wRun of this.listWorkspaceVerificationRuns(projectId || undefined)) {
        workspaceVerificationRuns[wRun.id] = wRun;
      }
    }

    if (threadCount > 0) {
      const neededTurnIds = new Set<string>();
      const windowTurnIds = new Set<string>();
      for (const run of Object.values(verificationRuns)) {
        if (run.turnId && Object.hasOwn(threads, run.threadId)) {
          neededTurnIds.add(run.turnId);
        }
      }
      for (const wRun of Object.values(workspaceVerificationRuns)) {
        if (wRun.turnId && Object.hasOwn(threads, wRun.threadId)) {
          neededTurnIds.add(wRun.turnId);
        }
      }

      for (const tid of hydratedThreadIds) {
        const slice = this.readThreadTimelineSlice({
          threadId: tid,
          limit: timelineLimit,
          beforeOrdinal: null,
          liveInflightText,
          includeBtwChips: !isUnregisteredScope,
          includeInflightOutsideWindow: true,
        });
        timeline[tid] = slice.itemIds;
        let olderUserHints: { readonly ids: string[]; readonly hasMore: boolean } | undefined;
        if (slice.hasMore && slice.oldestOrdinal !== null) {
          olderUserHints = this.readOlderUserMessageHints(tid, slice.oldestOrdinal);
        }
        timelinePagination[tid] = {
          hasMore: slice.hasMore,
          oldestOrdinal: slice.oldestOrdinal,
          ...(olderUserHints && olderUserHints.ids.length > 0
            ? { olderUserMessageIds: olderUserHints.ids }
            : {}),
          ...(olderUserHints?.hasMore ? { hasMoreUserMessages: true } : {}),
        };
        for (const [itemId, item] of Object.entries(slice.items)) {
          items[itemId] = item;
        }
        for (const turnId of slice.referencedTurnIds) {
          neededTurnIds.add(turnId);
          windowTurnIds.add(turnId);
        }
      }

      // Permissions: ALWAYS include every pending permission, plus recent resolved permissions.
      const pendingPermRows = (
        projectId
          ? this.prepareRead(
              `SELECT p.*
               FROM permissions p
               INNER JOIN threads th ON th.id = p.thread_id
               WHERE th.project_id IS ? AND th.library_status = 'active' AND p.status = 'pending'`,
            ).all(threadProjectParam)
          : this.prepareRead(
              `SELECT perm.*
               FROM permissions perm
               INNER JOIN threads th ON th.id = perm.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND perm.status = 'pending'`,
            ).all()
      ) as RawPermissionRow[];
      const resolvedPermRows = (
        projectId
          ? this.prepareRead(
              `SELECT p.*
               FROM permissions p
               INNER JOIN threads th ON th.id = p.thread_id
               WHERE th.project_id IS ? AND th.library_status = 'active' AND p.status <> 'pending'
               ORDER BY COALESCE(p.resolved_at, p.created_at) DESC, p.created_at DESC
               LIMIT ?`,
            ).all(threadProjectParam, MAX_SNAPSHOT_RESOLVED_PERMISSIONS)
          : this.prepareRead(
              `SELECT perm.*
               FROM permissions perm
               INNER JOIN threads th ON th.id = perm.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND perm.status <> 'pending'
               ORDER BY COALESCE(perm.resolved_at, perm.created_at) DESC, perm.created_at DESC
               LIMIT ?`,
            ).all(MAX_SNAPSHOT_RESOLVED_PERMISSIONS)
      ) as RawPermissionRow[];
      const permRows =
        resolvedPermRows.length > 0 ? [...pendingPermRows, ...resolvedPermRows] : pendingPermRows;
      if (permRows.length > 1) {
        permRows.sort((a, b) => a.created_at - b.created_at);
      }
      for (const row of permRows) {
        const perm = mapPermission(row);
        permissions[perm.id] = perm;
        neededTurnIds.add(perm.turnId);
      }

      // Elicitations: ALWAYS include every pending elicitation, plus settled ones for window turns
      // and recent settled elicitations.
      const pendingElicitRows = (
        projectId
          ? this.prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               WHERE th.project_id IS ? AND th.library_status = 'active' AND e.status = 'pending'`,
            ).all(threadProjectParam)
          : this.prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND e.status = 'pending'`,
            ).all()
      ) as RawElicitationRow[];
      const settledElicitRows = (
        projectId
          ? this.prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               WHERE th.project_id IS ? AND th.library_status = 'active' AND e.status <> 'pending'
               ORDER BY COALESCE(e.resolved_at, e.created_at) DESC, e.created_at DESC
               LIMIT ?`,
            ).all(threadProjectParam, MAX_SNAPSHOT_SETTLED_ELICITATIONS)
          : this.prepareRead(
              `SELECT e.*
               FROM elicitations e
               INNER JOIN threads th ON th.id = e.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE} AND e.status <> 'pending'
               ORDER BY COALESCE(e.resolved_at, e.created_at) DESC, e.created_at DESC
               LIMIT ?`,
            ).all(MAX_SNAPSHOT_SETTLED_ELICITATIONS)
      ) as RawElicitationRow[];
      const elicitById = new Map<string, RawElicitationRow>();
      for (const row of pendingElicitRows) {
        elicitById.set(row.id, row);
      }
      for (const row of settledElicitRows) {
        elicitById.set(row.id, row);
      }
      if (windowTurnIds.size > 0) {
        const windowElicitRows = this.prepareRead(
          `SELECT * FROM elicitations
           WHERE status <> 'pending' AND turn_id IN (SELECT value FROM json_each(?))`,
        ).all(JSON.stringify(Array.from(windowTurnIds))) as RawElicitationRow[];
        for (const row of windowElicitRows) {
          if (Object.hasOwn(threads, row.thread_id)) {
            elicitById.set(row.id, row);
          }
        }
      }
      const elicitRows = Array.from(elicitById.values());
      if (elicitRows.length > 1) {
        elicitRows.sort((a, b) => a.created_at - b.created_at);
      }
      for (const row of elicitRows) {
        const elicitation = mapElicitationRow(row);
        elicitations[elicitation.id] = elicitation;
        neededTurnIds.add(elicitation.turnId);
      }

      // Turns: include all inflight turns, latest turn of every active thread, and all turns
      // referenced by included timeline items, permissions, and elicitations.
      const inflightTurnRows = (
        projectId
          ? this.prepareRead(
              `SELECT tu.*
               FROM turns tu
               INNER JOIN threads th ON th.id = tu.thread_id
               WHERE th.project_id IS ? AND th.library_status = 'active'
                 AND tu.status IN ('requested', 'dispatched', 'streaming')`,
            ).all(threadProjectParam)
          : this.prepareRead(
              `SELECT tu.*
               FROM turns tu
               INNER JOIN threads th ON th.id = tu.thread_id
               ${VISIBLE_THREAD_JOIN}
               WHERE ${VISIBLE_THREAD_WHERE}
                 AND tu.status IN ('requested', 'dispatched', 'streaming')`,
            ).all()
      ) as RawTurnRow[];
      for (const row of inflightTurnRows) {
        const turn = mapTurn(row);
        turns[turn.id] = turn;
        neededTurnIds.delete(turn.id);
      }

      const latestTurnStmt = this.prepareRead(
        `SELECT * FROM turns WHERE thread_id = ? ORDER BY ${LATEST_TURN_ORDER} LIMIT 1`,
      );
      const latestTurnByThread = new Map<string, Turn>();
      for (const tid in threads) {
        const row = latestTurnStmt.get(tid) as RawTurnRow | undefined;
        if (row) {
          const turn = mapTurn(row);
          turns[turn.id] = turn;
          latestTurnByThread.set(tid, turn);
          neededTurnIds.delete(turn.id);
        }
      }

      // Preserve all turns and latest-turn tool calls for active Arena workers so Compare
      // evidence, latest-turn checks (recordedChecks), and adoption gates remain complete.
      if (activeArenaWorkerIds.size > 0) {
        const arenaWorkerTurnsStmt = this.prepareRead(
          `SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC`,
        );
        const arenaLatestTurnToolsStmt = this.prepareRead(
          `SELECT * FROM tool_calls WHERE thread_id = ? AND turn_id = ? ORDER BY ordinal ASC`,
        );
        for (const wid of activeArenaWorkerIds) {
          if (!Object.hasOwn(threads, wid)) continue;
          const workerTurnRows = arenaWorkerTurnsStmt.all(wid) as RawTurnRow[];
          for (const row of workerTurnRows) {
            const turn = mapTurn(row);
            turns[turn.id] = turn;
            neededTurnIds.delete(turn.id);
          }
          const latestTurn = latestTurnByThread.get(wid);
          const pagination = timelinePagination[wid];
          if (latestTurn && pagination?.hasMore) {
            const existingList = timeline[wid] ?? [];
            const existingSet = new Set(existingList);
            const extraToolEntries: Array<{ id: string; ordinal: number }> = [];
            const toolRows = arenaLatestTurnToolsStmt.all(wid, latestTurn.id) as RawToolCallRow[];
            for (const row of toolRows) {
              if (existingSet.has(row.id)) continue;
              const mapped = mapToolCall(row);
              items[mapped.id] = mapped;
              existingSet.add(mapped.id);
              extraToolEntries.push({ id: mapped.id, ordinal: row.ordinal });
            }
            if (extraToolEntries.length > 0) {
              const mergedEntries: Array<{ id: string; ordinal: number }> = existingList.map(
                (id) => ({
                  id,
                  ordinal: items[id]?.ordinal ?? Number.MAX_SAFE_INTEGER,
                }),
              );
              mergedEntries.push(...extraToolEntries);
              mergedEntries.sort(
                (a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
              );
              timeline[wid] = mergedEntries.map((entry) => entry.id);
            }
          }
        }
      }

      if (neededTurnIds.size > 0) {
        const referencedTurns = this.readTurnsByIds(neededTurnIds);
        for (const [turnId, turn] of Object.entries(referencedTurns)) {
          turns[turnId] = turn;
        }
      }

      for (const turn of Object.values(turns)) {
        const latest = latestTurnByThread.get(turn.threadId);
        if (
          latest &&
          latest.id !== turn.id &&
          latest.startedAt === turn.startedAt &&
          (latest.ordinal ?? -1) === (turn.ordinal ?? -1)
        )
          latestTurnTieBreaks[turn.threadId] = latest.id;
      }
      if (!isUnregisteredScope) {
        const wtRows = (
          projectId
            ? this.prepareRead(
                `SELECT tw.*, COALESCE(pr.is_primary, 0) AS _is_primary
                 FROM thread_worktrees tw
                 INNER JOIN threads th ON th.id = tw.thread_id
                 LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
                 WHERE th.project_id IS ? AND th.library_status = 'active'`,
              ).all(threadProjectParam)
            : this.prepareRead(
                `SELECT tw.*, COALESCE(pr.is_primary, 0) AS _is_primary
                 FROM thread_worktrees tw
                 INNER JOIN threads th ON th.id = tw.thread_id
                 ${VISIBLE_THREAD_JOIN}
                 LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
                 WHERE ${VISIBLE_THREAD_WHERE}`,
              ).all()
        ) as Array<RawWorktreeRow & { _is_primary: number }>;
        worktrees = selectPreferredWorktrees(wtRows);
      }
    }

    const conflicts = this.readConflictsMap(projectId || undefined);
    for (const [tid, list] of Object.entries(conflicts)) {
      const existing = threads[tid];
      if (existing) {
        threads[tid] = { ...existing, conflictDetails: list };
      }
    }

    const prs = this.readPullRequestsMap(projectId || undefined);

    const sharedContext =
      projectId && !isUnregisteredScope
        ? this.readSharedContextImpl(projectId)
        : { docs: {}, entries: [], proposals: [], overallVersion: 0 };

    const inboxPendingCount = primaryCoord ? this.countPendingInboxItems(primaryCoord.id) : 0;

    let autonomousPaused = false;
    let autonomousTurnsSinceUser = 0;
    if (projectId && projectId !== CHAT_SCOPE) {
      const autonomous = this.readAutonomousStateMapWithCoords(projectId, coordThreadIds);
      autonomousPaused = autonomous.pausedByProject[projectId] ?? false;
      autonomousTurnsSinceUser = autonomous.turnsByProject[projectId] ?? 0;
    }

    const engineCircuits = this.readEngineCircuits();

    const failoverSuggestions: Record<string, FailoverSuggestion> = {};
    if (!isUnregisteredScope) {
      for (const suggestion of this.listFailoverSuggestions(projectId || undefined)) {
        failoverSuggestions[suggestion.id] = suggestion;
      }
    }

    const decisions: Record<string, Decision> = {};
    if (projectId === CHAT_SCOPE) {
      for (const dec of this.listDecisions({ projectId: null })) {
        decisions[dec.id] = dec;
      }
    } else if (projectId === "") {
      for (const dec of this.listDecisions()) {
        if (dec.projectId === null || Object.hasOwn(projects, dec.projectId)) {
          decisions[dec.id] = dec;
        }
      }
    } else if (!isUnregisteredScope) {
      for (const dec of this.listDecisions({ projectId })) {
        decisions[dec.id] = dec;
      }
    }

    const mediaArtifacts: Record<string, MediaArtifact> = {};
    for (const artifact of this.listMediaArtifactsForSnapshot(projectId)) {
      mediaArtifacts[artifact.id] = artifact;
    }

    const subscriptions = isUnregisteredScope
      ? {}
      : this.readSubscriptionsMap(projectId || undefined);
    const privilegedCommands = this.listActivePrivilegedCommands().filter((item) =>
      Object.hasOwn(threads, item.threadId),
    );
    const workRequests: Record<string, WorkRequestView> = {};
    if (!isUnregisteredScope) {
      const ledger = this.readWorkRequestLedger(projectId);
      const requests = Object.values(ledger.workRequests).filter(
        (r) => !hiddenProjects.has(r.projectId),
      );
      if (requests.length) {
        const inboxItems: Record<string, CoordinatorInboxItem> = {};
        for (const id of coordThreadIds)
          for (const item of this.listInboxItems(id, "pending")) inboxItems[item.id] = item;
        // 履歴を省略した購読でも状態の導出に必要なターンだけは読む。
        const missing = requests.flatMap((r) => {
          const id = r.latestCoordinatorTurnId ?? r.originTurnId;
          return !r.closure && id && !turns[id] ? [id] : [];
        });
        const requestTurns = { ...turns };
        if (missing.length)
          for (const row of this.prepareRead(
            "SELECT * FROM turns WHERE id IN (SELECT value FROM json_each(?))",
          ).all(JSON.stringify(missing)) as RawTurnRow[])
            requestTurns[row.id] = mapTurn(row);
        // 稼働中の Coordinator に配達済みの通知だけ、未配達分に加えて導出に使う。
        for (const turn of Object.values(requestTurns)) {
          if (!coordThreadIds.has(turn.threadId) || !isTurnActive(turn.status)) continue;
          const delivered = this.prepareRead(
            "SELECT * FROM coordinator_inbox WHERE thread_id = ? AND status = 'delivered' AND delivered_turn_id = ?",
          ).all(turn.threadId, turn.id) as RawInboxRow[];
          for (const row of delivered)
            inboxItems[row.id] = mapInboxRow(row, threads[turn.threadId]?.projectId);
        }
        const facts = {
          ...ledger,
          integrationTrains,
          workspaceVerificationRuns,
          threads,
          turns: requestTurns,
          permissions,
          elicitations,
          arenas,
          decisions,
          subscriptions,
          executionPlanNodes,
          verificationRuns,
          inboxItems,
          privilegedCommands: Object.fromEntries(privilegedCommands.map((p) => [p.operationId, p])),
        };
        for (const pid of new Set(requests.map((r) => r.projectId)))
          for (const view of workRequestViews(facts, pid)) workRequests[view.id] = view;
      }
    }
    const state: WorkspaceProjectionSnapshot = {
      workRequests,
      privilegedCommands,
      privilegedCommandsSupported: false,
      projectId,
      libraryItems,
      projects,
      repositories,
      threads,
      threadSummaries,
      ...(Object.keys(latestTurnTieBreaks).length ? { latestTurnTieBreaks } : {}),
      turns,
      permissions,
      elicitations,
      timeline,
      items,
      ...(Object.keys(timelinePagination).length > 0 ? { timelinePagination } : {}),
      ...(omittedHistoryThreadIds.length > 0 ? { omittedHistoryThreadIds } : {}),
      worktrees,
      conflicts,
      prs,
      tasks,
      sharedContext,
      inboxPendingCount,
      autonomousPaused,
      autonomousTurnsSinceUser,
      arenas,
      engineCircuits,
      failoverSuggestions,
      subscriptions,
      verificationSpecs,
      verificationRuns,
      reviewVerdicts,
      decisions,
      executionPlans,
      executionPlanNodes,
      integrationTrains,
      workspaceVerificationRuns,
      mediaArtifacts,
      ...(safeMode !== undefined ? { safeMode } : {}),
    };

    return { seq, state };
  }

  private mapRawThreadSummaries(
    rows: readonly RawThreadSummaryRow[],
    pendingCounts: ReadonlyMap<string, number>,
    pendingElicitationCounts: ReadonlyMap<string, number>,
    worktreeBranches: ReadonlyMap<string, string | null>,
  ): ProjectThreadSummary[] {
    const pendingPrivileged = new Set(
      (
        this.prepareRead(
          "SELECT thread_id FROM privileged_commands WHERE status='awaiting_approval'",
        ).all() as { thread_id: string }[]
      ).map((row) => row.thread_id),
    );
    const surfaces = new Map<string, HtmlArtifactSummary[]>();
    const pendingRows = this.prepareRead(`
      SELECT id, project_id, thread_id, turn_id, title, byte_length, sha256, untrusted,
             ordinal, created_at, kind, surface_id, revision, submitted_revision
      FROM (
        SELECT id, project_id, thread_id, turn_id, title, byte_length, sha256, untrusted,
               ordinal, created_at, kind, surface_id, revision, submitted_revision,
               row_number() OVER (PARTITION BY thread_id, surface_id ORDER BY revision DESC) AS rank
        FROM html_artifacts WHERE kind='interactive' AND surface_id IS NOT NULL
          AND thread_id IN (SELECT value FROM json_each(?))
      ) WHERE rank=1 AND coalesce(submitted_revision,0)<revision
    `).all(
      JSON.stringify(
        rows
          .filter((row) => row.status !== "archived" && !isHidden(libraryFields(row)))
          .map((row) => row.id),
      ),
    ) as RawHtmlArtifactRow[];
    for (const row of pendingRows) {
      const list = surfaces.get(row.thread_id) ?? [];
      list.push(mapHtmlArtifact(row));
      surfaces.set(row.thread_id, list);
    }
    const out: ProjectThreadSummary[] = [];
    for (const row of rows) {
      const branch = worktreeBranches.get(row.id) ?? null;
      const routing = row.routing_json
        ? (parseJsonRecord(row.routing_json) as Partial<WorkerRoutingMetadata> | null)
        : null;
      const executionModel = row.execution_model ?? routing?.model ?? row.preferred_model;
      const additional = row.additional_write_repo_ids_json
        ? parseStringArray(row.additional_write_repo_ids_json)
        : [];
      out.push({
        ...libraryFields(row),
        id: row.id,
        projectId: row.project_id ?? CHAT_SCOPE,
        role: row.role,
        origin: row.origin,
        title: row.title,
        preferredEngine: row.preferred_engine,
        status: row.status,
        ...(row.read_only !== undefined && row.read_only !== 0 ? { readOnly: true } : {}),
        remindAt: row.remind_at,
        worktreeBranch: branch,
        ...(row.role === "worker" ? { repoId: row.repo_id } : {}),
        ...(additional.length ? { additionalWriteRepoIds: additional } : {}),
        arenaGroupId: row.arena_group_id,
        reviewOfThreadId: routing?.reviewOfThreadId ?? null,
        modelFamily: routing?.family ?? inferModelFamily(row.preferred_engine, executionModel),
        executionModel,
        pendingPrivilegedCount: pendingPrivileged.has(row.id) ? 1 : 0,
        pendingPermissionCount: pendingCounts.get(row.id) ?? 0,
        pendingInteractiveCount: surfaces.get(row.id)?.length ?? 0,
        ...(surfaces.has(row.id) ? { pendingInteractive: surfaces.get(row.id) ?? [] } : {}),
        pendingElicitationCount: pendingElicitationCounts.get(row.id) ?? 0,
        conflictCount: countConflictIds(row.conflict_thread_ids_json),
        ...(row.latest_reply ? JSON.parse(row.latest_reply) : {}),
        ...(row.interrupted_by_restart === 1 ? { interruptedByRestart: true } : {}),
        updatedAt: row.updated_at,
      });
    }
    return out;
  }

  readAllThreadSummaries(): Record<string, ProjectThreadSummary> {
    return this.txReadAllThreadSummaries();
  }

  private readAllThreadSummariesImpl(
    noHiddenProjects = false,
  ): Record<string, ProjectThreadSummary> {
    const threadRows = (
      noHiddenProjects
        ? this.prepareRead(
            `SELECT id, project_id, role, origin, title, preferred_engine, status, repo_id, additional_write_repo_ids_json, arena_group_id, preferred_model, routing_json, (SELECT execution_model FROM turns WHERE thread_id=threads.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                    read_only, remind_at, conflict_thread_ids_json, updated_at,
                    library_status, library_changed_at, library_version,
                    ${buildInterruptedByRestartSql("threads")}, ${latestReplySql("threads")}
             FROM threads
             WHERE library_status = 'active'
             ORDER BY created_at ASC`,
          ).all()
        : this.prepareRead(
            `SELECT th.id, th.project_id, th.role, th.origin, th.title, th.preferred_engine, th.status, th.repo_id, th.additional_write_repo_ids_json, th.arena_group_id, th.preferred_model, th.routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                    th.read_only, th.remind_at, th.conflict_thread_ids_json, th.updated_at,
                    th.library_status, th.library_changed_at, th.library_version,
                    ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
             FROM threads th
             ${VISIBLE_THREAD_JOIN}
             WHERE ${VISIBLE_THREAD_WHERE}
             ORDER BY th.created_at ASC`,
          ).all()
    ) as RawThreadSummaryRow[];
    if (threadRows.length === 0) {
      return {};
    }
    const permRows = this.prepareRead(
      `SELECT thread_id, COUNT(*) AS cnt FROM permissions WHERE status = 'pending' GROUP BY thread_id`,
    ).all() as Array<{ thread_id: string; cnt: number }>;
    const elicitRows = this.prepareRead(
      `SELECT thread_id, COUNT(*) AS cnt FROM elicitations WHERE status = 'pending' GROUP BY thread_id`,
    ).all() as Array<{ thread_id: string; cnt: number }>;
    const wtRows = this.prepareRead(
      `SELECT tw.thread_id, tw.repo_id, tw.branch_name, COALESCE(pr.is_primary, 0) AS is_primary
       FROM thread_worktrees tw
       LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
       ORDER BY tw.thread_id ASC, tw.repo_id ASC`,
    ).all() as Array<{
      thread_id: string;
      repo_id: string;
      branch_name: string | null;
      is_primary: number;
    }>;
    const pendingCounts = new Map<string, number>();
    for (const row of permRows) {
      pendingCounts.set(row.thread_id, row.cnt);
    }
    const pendingElicitationCounts = new Map<string, number>();
    for (const row of elicitRows) {
      pendingElicitationCounts.set(row.thread_id, row.cnt);
    }
    const worktreeBranches = selectPreferredWorktreeBranches(wtRows);
    const out: Record<string, ProjectThreadSummary> = {};
    for (const summary of this.mapRawThreadSummaries(
      threadRows,
      pendingCounts,
      pendingElicitationCounts,
      worktreeBranches,
    )) {
      out[summary.id] = summary;
    }
    return out;
  }

  readThreadSummariesByIds(threadIds: readonly string[]): ProjectThreadSummary[] {
    const uniqueIds = Array.from(new Set(threadIds.filter((id) => id.length > 0)));
    if (uniqueIds.length === 0) {
      return [];
    }
    return this.txReadThreadSummariesByIds(uniqueIds);
  }

  private readThreadSummariesByIdsImpl(uniqueIds: readonly string[]): ProjectThreadSummary[] {
    let threadRows: RawThreadSummaryRow[];
    let permRows: Array<{ thread_id: string; cnt: number }>;
    let elicitRows: Array<{ thread_id: string; cnt: number }>;
    let wtRows: Array<{
      thread_id: string;
      repo_id: string;
      branch_name: string | null;
      is_primary: number;
    }>;

    if (uniqueIds.length === 1) {
      const id = uniqueIds[0] as string;
      const singleThread = this.prepareRead(
        `SELECT th.id, th.project_id, th.role, th.origin, th.title, th.preferred_engine, th.status, th.repo_id, th.additional_write_repo_ids_json, th.arena_group_id, th.preferred_model, th.routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                th.read_only, th.remind_at, th.conflict_thread_ids_json, th.updated_at,
                th.library_status, th.library_changed_at, th.library_version,
                ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
         FROM threads th
         ${VISIBLE_THREAD_JOIN}
         WHERE th.id = ? AND ${VISIBLE_THREAD_WHERE}`,
      ).get(id) as RawThreadSummaryRow | undefined;
      if (!singleThread) {
        return [];
      }
      threadRows = [singleThread];
      const permRow = this.prepareRead(
        `SELECT COUNT(*) AS cnt FROM permissions WHERE thread_id = ? AND status = 'pending'`,
      ).get(id) as { cnt: number } | undefined;
      permRows = permRow && permRow.cnt > 0 ? [{ thread_id: id, cnt: permRow.cnt }] : [];
      const elicitRow = this.prepareRead(
        `SELECT COUNT(*) AS cnt FROM elicitations WHERE thread_id = ? AND status = 'pending'`,
      ).get(id) as { cnt: number } | undefined;
      elicitRows = elicitRow && elicitRow.cnt > 0 ? [{ thread_id: id, cnt: elicitRow.cnt }] : [];
      wtRows = this.prepareRead(
        `SELECT tw.thread_id, tw.repo_id, tw.branch_name, COALESCE(pr.is_primary, 0) AS is_primary
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         WHERE tw.thread_id = ?
         ORDER BY tw.repo_id ASC`,
      ).all(id) as Array<{
        thread_id: string;
        repo_id: string;
        branch_name: string | null;
        is_primary: number;
      }>;
    } else {
      const idsJson = JSON.stringify(uniqueIds);
      threadRows = this.prepareRead(
        `SELECT th.id, th.project_id, th.role, th.origin, th.title, th.preferred_engine, th.status, th.repo_id, th.additional_write_repo_ids_json, th.arena_group_id, th.preferred_model, th.routing_json, (SELECT execution_model FROM turns WHERE thread_id=th.id ORDER BY ${LATEST_TURN_ORDER} LIMIT 1) AS execution_model,
                th.read_only, th.remind_at, th.conflict_thread_ids_json, th.updated_at,
                th.library_status, th.library_changed_at, th.library_version,
                ${buildInterruptedByRestartSql("th")}, ${latestReplySql("th")}
         FROM threads th
         ${VISIBLE_THREAD_JOIN}
         WHERE th.id IN (SELECT value FROM json_each(?)) AND ${VISIBLE_THREAD_WHERE}
         ORDER BY th.created_at ASC`,
      ).all(idsJson) as RawThreadSummaryRow[];
      if (threadRows.length === 0) {
        return [];
      }
      permRows = this.prepareRead(
        `SELECT thread_id, COUNT(*) AS cnt
         FROM permissions
         WHERE thread_id IN (SELECT value FROM json_each(?)) AND status = 'pending'
         GROUP BY thread_id`,
      ).all(idsJson) as Array<{ thread_id: string; cnt: number }>;
      elicitRows = this.prepareRead(
        `SELECT thread_id, COUNT(*) AS cnt
         FROM elicitations
         WHERE thread_id IN (SELECT value FROM json_each(?)) AND status = 'pending'
         GROUP BY thread_id`,
      ).all(idsJson) as Array<{ thread_id: string; cnt: number }>;
      wtRows = this.prepareRead(
        `SELECT tw.thread_id, tw.repo_id, tw.branch_name, COALESCE(pr.is_primary, 0) AS is_primary
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         WHERE tw.thread_id IN (SELECT value FROM json_each(?))
         ORDER BY tw.thread_id ASC, tw.repo_id ASC`,
      ).all(idsJson) as Array<{
        thread_id: string;
        repo_id: string;
        branch_name: string | null;
        is_primary: number;
      }>;
    }

    const pendingCounts = new Map<string, number>();
    for (const row of permRows) {
      pendingCounts.set(row.thread_id, row.cnt);
    }
    const pendingElicitationCounts = new Map<string, number>();
    for (const row of elicitRows) {
      pendingElicitationCounts.set(row.thread_id, row.cnt);
    }
    const worktreeBranches = selectPreferredWorktreeBranches(wtRows);
    return this.mapRawThreadSummaries(
      threadRows,
      pendingCounts,
      pendingElicitationCounts,
      worktreeBranches,
    );
  }

  putBlob(
    content: Buffer | string,
    mimeType: string,
    now = Date.now(),
  ): { readonly sha256: string; readonly byteLength: number } {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const sha256 = createHash("sha256").update(buf).digest("hex");
    this.prepareWrite(
      `INSERT INTO blobs (sha256, byte_length, mime_type, content, created_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET created_at = MAX(blobs.created_at, excluded.created_at)`,
    ).run(sha256, buf.byteLength, mimeType, buf, now);
    return { sha256, byteLength: buf.byteLength };
  }

  getBlob(sha256: string): BlobRecord | null {
    const row = this.prepareRead(
      `SELECT sha256, byte_length, mime_type, content, created_at FROM blobs WHERE sha256 = ?`,
    ).get(sha256) as RawBlobRow | undefined;
    if (!row) {
      return null;
    }
    return {
      sha256: row.sha256,
      byteLength: row.byte_length,
      mimeType: row.mime_type,
      content: Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content),
      createdAt: row.created_at,
    };
  }

  listInflightTurns(): InflightTurnRecord[] {
    const rows = this.prepareRead(
      `SELECT turns.*, threads.project_id AS _project_id
       FROM turns
       INNER JOIN threads ON threads.id = turns.thread_id
       WHERE turns.status IN ('requested', 'dispatched', 'streaming')
       ORDER BY turns.started_at ASC`,
    ).all() as Array<RawTurnRow & { _project_id: string | null }>;
    return rows.map((row) => ({
      turn: mapTurn(row),
      projectId: row._project_id ?? CHAT_SCOPE,
    }));
  }

  listRunningToolCallsOnClosedTurns(): { toolCallId: string; turnId: string }[] {
    return this.prepareRead(
      `SELECT tc.id AS toolCallId, tc.turn_id AS turnId
       FROM tool_calls tc
       INNER JOIN turns ON turns.id = tc.turn_id
       WHERE tc.status = 'running' AND turns.status IN ('completed', 'failed', 'interrupted')
       ORDER BY tc.turn_id, tc.ordinal`,
    ).all() as { toolCallId: string; turnId: string }[];
  }

  listPendingPermissions(): PendingPermissionRecord[] {
    const rows = this.prepareRead(
      `SELECT permissions.*, threads.project_id AS _project_id
       FROM permissions
       INNER JOIN threads ON threads.id = permissions.thread_id
       WHERE permissions.status = 'pending'
       ORDER BY permissions.created_at ASC`,
    ).all() as Array<RawPermissionRow & { _project_id: string | null }>;
    return rows.map((row) => ({
      permission: mapPermission(row),
      projectId: row._project_id ?? CHAT_SCOPE,
    }));
  }

  listPendingElicitations(): PendingElicitationRecord[] {
    const rows = this.prepareRead(
      `SELECT elicitations.*, threads.project_id AS _project_id
       FROM elicitations
       INNER JOIN threads ON threads.id = elicitations.thread_id
       WHERE elicitations.status = 'pending'
       ORDER BY elicitations.created_at ASC`,
    ).all() as Array<RawElicitationRow & { _project_id: string | null }>;
    return rows.map((row) => ({
      elicitation: mapElicitationRow(row),
      projectId: row._project_id ?? CHAT_SCOPE,
    }));
  }

  listUnconfirmedResolvedElicitations(): PendingElicitationRecord[] {
    const rows = this.prepareRead(
      `SELECT elicitations.*, threads.project_id AS _project_id
       FROM elicitations
       INNER JOIN threads ON threads.id = elicitations.thread_id
       WHERE (
         elicitations.status IN ('accepted', 'declined')
         OR (elicitations.status = 'cancelled' AND elicitations.response_action = 'cancel')
       )
         AND elicitations.delivery_status = 'pending'
       ORDER BY elicitations.created_at ASC`,
    ).all() as Array<RawElicitationRow & { _project_id: string | null }>;
    return rows.map((row) => ({
      elicitation: mapElicitationRow(row),
      projectId: row._project_id ?? CHAT_SCOPE,
    }));
  }

  hasPendingProjectWork(projectId: string): boolean {
    return !!this.prepareRead(
      `SELECT 1 FROM pending_worker_launches WHERE project_id = ?
       UNION ALL SELECT 1 FROM outbox WHERE project_id = ? AND status IN ('pending','processing')
         AND effect_type IN ('CREATE_WORKTREE','REMOVE_WORKTREE','RUN_MERGE_TREE') LIMIT 1`,
    ).get(projectId, projectId);
  }

  hasPendingWorktreeChange(projectId: string, repoId: string): boolean {
    return Boolean(
      this.prepareRead(
        `SELECT 1 FROM outbox
         WHERE project_id = ?
           AND status IN ('pending', 'processing')
           AND effect_type IN ('CREATE_WORKTREE', 'REMOVE_WORKTREE', 'RUN_MERGE_TREE')
           AND effect_type <> 'RUN_MERGE_TREE'
           AND json_extract(payload_json,'$.repoId') = ?
         LIMIT 1`,
      ).get(projectId, repoId),
    );
  }

  listResumableIdempotentOutbox(): OutboxRow[] {
    const rows = this.prepareRead(
      `SELECT * FROM outbox
       WHERE idempotency_class = 'idempotent'
         AND effect_type NOT IN ('START_TURN', 'RUN_VERIFICATION', 'RUN_INTEGRATION_TRAIN', 'RUN_WORKSPACE_VERIFICATION')
         AND status IN ('pending', 'processing')
       ORDER BY created_seq ASC`,
    ).all() as RawOutboxRow[];
    return rows.map(mapOutbox);
  }

  listAllOutbox(): OutboxRow[] {
    const rows = this.prepareRead(
      `SELECT * FROM outbox ORDER BY created_seq ASC`,
    ).all() as RawOutboxRow[];
    return rows.map(mapOutbox);
  }

  abandonProcessingAtMostOnceOutbox(reason: string, now = Date.now()): number {
    const res = this.prepareWrite(
      `UPDATE outbox
       SET status = 'abandoned', last_error = ?, updated_at = ?
       WHERE (idempotency_class = 'at-most-once' OR effect_type IN ('START_TURN', 'RUN_VERIFICATION', 'RUN_INTEGRATION_TRAIN', 'RUN_WORKSPACE_VERIFICATION'))
         AND status IN ('pending', 'processing')`,
    ).run(reason, now);
    return res.changes;
  }

  updateOutboxStatus(
    id: string,
    status: OutboxStatus,
    lastError: string | null = null,
    now = Date.now(),
  ): void {
    this.prepareWrite(
      `UPDATE outbox
       SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(status, lastError, now, id);
  }

  updateOutboxPayloadAndStatus(
    id: string,
    payloadJson: string,
    status: OutboxStatus,
    lastError: string | null = null,
    now = Date.now(),
  ): void {
    this.prepareWrite(
      `UPDATE outbox
       SET payload_json = ?, status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(payloadJson, status, lastError, now, id);
  }

  listProcesses(): ProcessRow[] {
    const rows = this.prepareRead(
      `SELECT * FROM processes ORDER BY recorded_at ASC`,
    ).all() as RawProcessRow[];
    return rows.map((row) => ({
      pid: row.pid,
      pgid: row.pgid,
      startTime: row.start_time,
      threadId: row.thread_id,
      engine: row.engine,
      recordedAt: row.recorded_at,
    }));
  }

  recordProcess(entry: ProcessRow): void {
    this.prepareWrite(
      `INSERT OR REPLACE INTO processes (pid, pgid, start_time, thread_id, engine, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(entry.pid, entry.pgid, entry.startTime, entry.threadId, entry.engine, entry.recordedAt);
  }

  deleteProcess(pid: number): void {
    this.prepareWrite(`DELETE FROM processes WHERE pid = ?`).run(pid);
  }

  clearProcesses(): void {
    this.prepareWrite(`DELETE FROM processes`).run();
  }

  listRepositories(projectId?: string): ProjectRepository[] {
    if (projectId) {
      // Called inside EventSink's writer transaction to read uncommitted repository mutations.
      const rows = this.prepareWrite(
        `SELECT * FROM project_repositories WHERE attached = 1 AND project_id = ?`,
      ).all(projectId) as RawRepoRow[];
      return rows.map(mapRepo);
    }
    const rows = this.prepareRead(
      `SELECT * FROM project_repositories WHERE attached = 1`,
    ).all() as RawRepoRow[];
    return rows.map(mapRepo);
  }

  /** Lists attached repositories belonging to active (non-archived, non-trashed) projects. */
  visibleSpaceThreadIds(ids: readonly string[]) {
    const rows = this.prepareRead(`SELECT th.id FROM threads th ${VISIBLE_THREAD_JOIN}
 WHERE ${VISIBLE_THREAD_WHERE} AND th.status <> 'archived' AND th.id IN (SELECT value FROM json_each(?))`).all(
      JSON.stringify(ids),
    ) as { id: string }[];
    return new Set(rows.map((row) => row.id));
  }
  readSpaceCatalogSummaries(_noHiddenProjects = false) {
    const repositorySummaries = this.listActiveProjectRepositories().map(
      ({ id, projectId, kind }) => ({ id, projectId, kind: kind ?? ("git" as const) }),
    );
    const rows = this.prepareRead(
      `SELECT a.id,a.project_id,a.status,a.worker_thread_ids_json FROM arenas a JOIN projects p ON p.id=a.project_id WHERE p.library_status='active' AND a.library_status='active' AND a.status IN ('running','ready')`,
    ).all() as Pick<RawArenaRow, "id" | "project_id" | "status" | "worker_thread_ids_json">[];
    return {
      repositorySummaries,
      arenaSummaries: rows.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        status: row.status,
        candidateThreadIds: parseStringArray(row.worker_thread_ids_json),
      })),
    };
  }
  listActiveProjectRepositories(): ProjectRepository[] {
    const rows = this.prepareRead(
      `SELECT r.*
       FROM project_repositories r
       INNER JOIN projects p ON p.id = r.project_id
       WHERE r.attached = 1 AND p.library_status = 'active'`,
    ).all() as RawRepoRow[];
    return rows.map(mapRepo);
  }

  listThreadWorktrees(): ThreadWorktreeRow[] {
    const rows = this.prepareRead(
      `SELECT tw.*
       FROM thread_worktrees tw
       LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
       ORDER BY tw.thread_id ASC, COALESCE(pr.is_primary, 0) DESC, tw.repo_id ASC`,
    ).all() as RawWorktreeRow[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      repoId: row.repo_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
      baseCommit: row.base_commit,
    }));
  }

  upsertThreadWorktree(row: ThreadWorktreeRow): void {
    this.prepareWrite(
      `INSERT OR REPLACE INTO thread_worktrees
         (thread_id, repo_id, worktree_path, branch_name, base_branch, base_remote_ref, base_commit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.threadId,
      row.repoId,
      row.worktreePath,
      row.branchName,
      row.baseBranch,
      row.baseRemoteRef ?? null,
      row.baseCommit,
    );
  }

  getThreadWorktree(threadId: string, repoId?: string): ThreadWorktreeRow | null {
    const row = (
      repoId !== undefined
        ? this.prepareRead(
            `SELECT * FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`,
          ).get(threadId, repoId)
        : this.prepareRead(`SELECT * FROM thread_worktrees WHERE thread_id = ? LIMIT 1`).get(
            threadId,
          )
    ) as RawWorktreeRow | undefined;
    if (!row) {
      return null;
    }
    return {
      threadId: row.thread_id,
      repoId: row.repo_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
      baseCommit: row.base_commit,
    };
  }

  deleteThreadWorktree(threadId: string, repoId: string): void {
    this.prepareWrite(`DELETE FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`).run(
      threadId,
      repoId,
    );
  }

  getActiveEngineSession(threadId: string): EngineSessionRow | null {
    const row = this.prepareRead(
      `SELECT * FROM engine_sessions
       WHERE thread_id = ? AND status = 'active'
       ORDER BY generation DESC
       LIMIT 1`,
    ).get(threadId) as RawEngineSessionRow | undefined;
    return row ? mapEngineSession(row) : null;
  }

  getLatestEngineSession(threadId: string): EngineSessionRow | null {
    const row = this.prepareRead(
      `SELECT * FROM engine_sessions
       WHERE thread_id = ?
       ORDER BY generation DESC
       LIMIT 1`,
    ).get(threadId) as RawEngineSessionRow | undefined;
    return row ? mapEngineSession(row) : null;
  }

  listEngineSessions(threadId: string): EngineSessionRow[] {
    const rows = this.prepareRead(
      `SELECT * FROM engine_sessions
       WHERE thread_id = ?
       ORDER BY generation ASC`,
    ).all(threadId) as RawEngineSessionRow[];
    return rows.map(mapEngineSession);
  }

  getNextEngineSessionGeneration(threadId: string): number {
    const row = this.prepareRead(
      `SELECT COALESCE(MAX(generation), 0) AS max_gen FROM engine_sessions WHERE thread_id = ?`,
    ).get(threadId) as { max_gen: number } | undefined;
    return (row?.max_gen ?? 0) + 1;
  }

  createEngineSession(input: EngineSessionRow): EngineSessionRow {
    const model = input.model ?? null;
    this.prepareWrite(
      `INSERT INTO engine_sessions
         (id, thread_id, engine, model, acp_session_id, generation, synced_through_seq,
          contract_version_injected, context_version_injected, cli_version, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.threadId,
      input.engine,
      model,
      input.acpSessionId,
      input.generation,
      input.syncedThroughSeq,
      input.contractVersionInjected,
      input.contextVersionInjected,
      input.cliVersion,
      input.status,
      input.createdAt,
    );
    return {
      ...input,
      model,
    };
  }

  supersedeActiveEngineSessions(
    threadId: string,
    nextStatus: "superseded" | "expired" | "crashed" = "superseded",
  ): number {
    const res = this.prepareWrite(
      `UPDATE engine_sessions
       SET status = ?
       WHERE thread_id = ? AND status = 'active'`,
    ).run(nextStatus, threadId);
    return res.changes;
  }

  updateEngineSessionStatus(id: string, status: EngineSessionStatus): void {
    this.prepareWrite(`UPDATE engine_sessions SET status = ? WHERE id = ?`).run(status, id);
  }

  markEngineSessionCrashedIfActive(id: string): void {
    this.prepareWrite(
      `UPDATE engine_sessions SET status = 'crashed' WHERE id = ? AND status = 'active'`,
    ).run(id);
  }

  updateEngineSessionSync(
    id: string,
    update: {
      readonly syncedThroughSeq?: number;
      readonly contractVersionInjected?: number | null;
      readonly contextVersionInjected?: number | null;
      readonly acpSessionId?: string | null;
      readonly cliVersion?: string;
      readonly model?: string | null;
    },
  ): void {
    let mask = 0;
    const params: unknown[] = [];
    if (update.syncedThroughSeq !== undefined) {
      mask |= 1;
      params.push(update.syncedThroughSeq);
    }
    if (update.contractVersionInjected !== undefined) {
      mask |= 2;
      params.push(update.contractVersionInjected);
    }
    if (update.contextVersionInjected !== undefined) {
      mask |= 4;
      params.push(update.contextVersionInjected);
    }
    if (update.acpSessionId !== undefined) {
      mask |= 8;
      params.push(update.acpSessionId);
    }
    if (update.cliVersion !== undefined) {
      mask |= 16;
      params.push(update.cliVersion);
    }
    if (update.model !== undefined) {
      mask |= 32;
      params.push(update.model);
    }
    if (mask === 0) {
      return;
    }
    let stmt = this.engineSessionSyncStmts.get(mask);
    if (!stmt) {
      const sets: string[] = [];
      if (mask & 1) sets.push("synced_through_seq = ?");
      if (mask & 2) sets.push("contract_version_injected = ?");
      if (mask & 4) sets.push("context_version_injected = ?");
      if (mask & 8) sets.push("acp_session_id = ?");
      if (mask & 16) sets.push("cli_version = ?");
      if (mask & 32) sets.push("model = ?");
      stmt = this.writer.prepare(`UPDATE engine_sessions SET ${sets.join(", ")} WHERE id = ?`);
      this.engineSessionSyncStmts.set(mask, stmt);
    }
    params.push(id);
    stmt.run(...params);
  }

  countTurnsForEngineSession(engineSessionId: string): number {
    const row = this.prepareRead(
      `SELECT COUNT(*) AS cnt FROM turns WHERE engine_session_id = ?`,
    ).get(engineSessionId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  listTurnTriggers(threadId: string) {
    const rows = this.prepareRead("SELECT id, trigger_kind FROM turns WHERE thread_id = ?").all(
      threadId,
    ) as Pick<RawTurnRow, "id" | "trigger_kind">[];
    return new Map(rows.map((row) => [row.id, row.trigger_kind]));
  }

  listMessagesForThread(threadId: string): MessageItem[] {
    const rows = this.prepareRead(
      `SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal ASC`,
    ).all(threadId) as RawMessageRow[];
    return rows.map(mapMessage);
  }

  /** Fast existence check for >1 messages without loading message text bodies. */
  hasMultipleMessagesForThread(threadId: string): boolean {
    const row = this.prepareRead(
      `SELECT 1 AS found FROM messages WHERE thread_id = ? LIMIT 1 OFFSET 1`,
    ).get(threadId) as { found: number } | undefined;
    return row !== undefined;
  }

  /** Loads only the last `limit` messages' truncated excerpts in ascending ordinal order. */
  listRecentMessageExcerptsForThread(
    threadId: string,
    limit = 5,
    maxChars = 400,
  ): Array<{
    readonly id: string;
    readonly role: MessageItem["role"];
    readonly status: MessageItem["status"];
    readonly excerpt: string;
  }> {
    const safeMaxChars = Math.max(0, Math.floor(maxChars));
    const prefixChars = safeMaxChars + 1;
    // Every Unicode code point occupies 1–2 UTF-16 code units and at most 4 UTF-8 bytes, so
    // checking for NUL bytes within the first `prefixChars * 4` bytes bounds I/O while falling
    // back to full `text` whenever SQLite `substr()` would otherwise stop at an embedded NUL.
    const nulCheckBytes = Math.min(prefixChars * 4, 2_147_483_647);
    const rows = this.prepareRead(
      `SELECT id, role, status,
              CASE
                WHEN instr(substr(CAST(text AS BLOB), 1, ?), X'00') > 0 THEN text
                ELSE substr(text, 1, ?)
              END AS text_prefix
       FROM messages
       WHERE thread_id = ?
       ORDER BY ordinal DESC
       LIMIT ?`,
    ).all(nulCheckBytes, prefixChars, threadId, limit) as Array<{
      id: string;
      role: MessageItem["role"];
      status: MessageItem["status"];
      text_prefix: string;
    }>;
    const out = new Array<{
      readonly id: string;
      readonly role: MessageItem["role"];
      readonly status: MessageItem["status"];
      readonly excerpt: string;
    }>(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[rows.length - 1 - i];
      if (!row) continue;
      out[i] = {
        id: row.id,
        role: row.role,
        status: row.status,
        excerpt:
          row.text_prefix.length > safeMaxChars
            ? `${row.text_prefix.slice(0, safeMaxChars)}…`
            : row.text_prefix,
      };
    }
    return out;
  }

  listHtmlArtifactsForThread(threadId: string): HtmlArtifactSummary[] {
    const rows = this.prepareRead(
      "SELECT * FROM html_artifacts WHERE thread_id = ? ORDER BY ordinal",
    ).all(threadId) as RawHtmlArtifactRow[];
    return rows.map(mapHtmlArtifact);
  }

  readHtmlArtifact(
    projectId: string,
    threadId: string,
    artifactId: string,
  ): HtmlArtifactSummary | undefined {
    const row = this.prepareRead(
      `SELECT a.* FROM html_artifacts a JOIN threads th ON th.id=a.thread_id
       ${VISIBLE_THREAD_JOIN}
       WHERE a.id=? AND a.project_id=? AND a.thread_id=? AND th.project_id IS ? AND ${VISIBLE_THREAD_WHERE}`,
    ).get(artifactId, projectId, threadId, projectId === CHAT_SCOPE ? null : projectId) as
      | RawHtmlArtifactRow
      | undefined;
    return row && mapHtmlArtifact(row);
  }

  readSurfaceSchema(artifactId: string): ElicitationFormSchema | undefined {
    const row = this.prepareWrite("SELECT schema_json FROM html_artifacts WHERE id=?").get(
      artifactId,
    ) as { schema_json: string | null } | undefined;
    return row?.schema_json ? JSON.parse(row.schema_json) : undefined;
  }

  latestSurface({ threadId, projectId, surfaceId }: SurfaceTarget) {
    const row = this.prepareWrite(
      "SELECT * FROM html_artifacts WHERE thread_id=? AND project_id=? AND surface_id=? ORDER BY revision DESC LIMIT 1",
    ).get(threadId, projectId, surfaceId) as RawHtmlArtifactRow | undefined;
    if (!row?.revision || !row.schema_json) return undefined;
    return {
      item: mapHtmlArtifact(row),
      latestRevision: row.revision,
      submittedRevision: row.submitted_revision,
      schema: JSON.parse(row.schema_json) as ElicitationFormSchema,
      untrusted: !!row.untrusted,
      title: row.title,
    };
  }

  private readSurfaceDraft({ threadId, surfaceId }: SurfaceTarget): SurfaceDraft | undefined {
    const row = this.prepareWrite(
      "SELECT * FROM surface_drafts WHERE thread_id=? AND surface_id=?",
    ).get(threadId, surfaceId) as
      | { base_revision: number; draft_version: number; values_json: string }
      | undefined;
    return (
      row && {
        baseRevision: row.base_revision,
        draftVersion: row.draft_version,
        values: JSON.parse(row.values_json),
      }
    );
  }

  // HtmlArtifactPresented の投影直後、同じ書き込みトランザクションでのみ呼ぶ。
  installSurfaceSchema(target: SurfaceTarget, artifactId: string, schema: ElicitationFormSchema) {
    const { threadId, surfaceId } = target;
    const row = this.prepareWrite(
      "UPDATE html_artifacts SET schema_json=? WHERE id=? AND thread_id=? AND surface_id=? RETURNING revision",
    ).get(JSON.stringify(schema), artifactId, threadId, surfaceId) as { revision: number };
    const draft = this.readSurfaceDraft(target);
    if (!draft) return;
    const old = this.prepareWrite(
      "SELECT schema_json FROM html_artifacts WHERE thread_id=? AND surface_id=? AND revision=?",
    ).get(threadId, surfaceId, draft.baseRevision) as { schema_json: string } | undefined;
    if (!old?.schema_json || draft.baseRevision + 1 !== row.revision)
      throw new Error("下書きの版が一致しません");
    const values = carryCompatibleSurfaceValues(JSON.parse(old.schema_json), schema, draft.values);
    this.prepareWrite(
      "UPDATE surface_drafts SET base_revision=?,draft_version=draft_version+1,values_json=?,updated_at=? WHERE thread_id=? AND surface_id=?",
    ).run(row.revision, JSON.stringify(values), Date.now(), threadId, surfaceId);
  }

  surfaceDraft(request: SurfaceDraftRequest): SurfaceDraftReply {
    return this.writer.transaction((): SurfaceDraftReply => {
      const { threadId, surfaceId, projectId, requestId } = request;
      const reply = { t: "surfaceDraft", requestId } as const;
      const latest = this.latestSurface(request);
      if (!latest) return { ...reply, ok: false, code: "NOT_FOUND" };
      const { latestRevision: baseRevision, schema } = latest;
      const current = () =>
        this.readSurfaceDraft(request) ?? {
          baseRevision,
          draftVersion: 0,
          values: carryCompatibleSurfaceValues(schema, schema, {}),
        };
      if (request.t === "requestSurfaceDraft") {
        const draft = current();
        // 旧版が保存した復元不能な値は空の下書きで上書きしない。
        if (!isSurfaceValues(draft.values, schema))
          return { ...reply, ok: false, code: "INVALID_STATE" };
        return { ...reply, ok: true, draft };
      }
      const { expectedDraftVersion, values } = request;
      if (latest.untrusted) return { ...reply, ok: false, code: "FORBIDDEN" };
      if (request.baseRevision !== baseRevision)
        return { ...reply, ok: false, code: "CONFLICT", draft: current() };
      if (!isSurfaceValues(values, schema)) return { ...reply, ok: false, code: "INVALID_STATE" };
      const json = JSON.stringify(values);
      const saved =
        expectedDraftVersion === 0
          ? this.prepareWrite(
              "INSERT INTO surface_drafts (thread_id,surface_id,project_id,base_revision,draft_version,values_json,updated_at) VALUES (?,?,?,?,1,?,?) ON CONFLICT(thread_id,surface_id) DO NOTHING",
            ).run(threadId, surfaceId, projectId, baseRevision, json, Date.now())
          : this.prepareWrite(
              "UPDATE surface_drafts SET draft_version=draft_version+1,values_json=?,updated_at=? WHERE thread_id=? AND surface_id=? AND draft_version=? AND base_revision=?",
            ).run(json, Date.now(), threadId, surfaceId, expectedDraftVersion, baseRevision);
      return saved.changes
        ? { ...reply, ok: true, draft: current() }
        : { ...reply, ok: false, code: "CONFLICT", draft: current() };
    })();
  }

  htmlArtifactUsage(threadId: string, turnId: string) {
    return this.prepareWrite(
      "SELECT COUNT(*) FILTER (WHERE turn_id=?) AS count, COALESCE(SUM(byte_length),0) AS bytes FROM html_artifacts WHERE thread_id=?",
    ).get(turnId, threadId) as { count: number; bytes: number };
  }

  referencesHtmlArtifact(sha256: string): boolean {
    return !!this.prepareRead("SELECT 1 FROM html_artifacts WHERE sha256=? LIMIT 1").get(sha256);
  }

  listToolCallsForThread(threadId: string): ToolCallItem[] {
    const rows = this.prepareRead(
      `SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal ASC`,
    ).all(threadId) as RawToolCallRow[];
    return rows.map(mapToolCall);
  }

  reconstructThreadHistoryUpToSeq(
    projectId: string,
    threadId: string,
    maxSeq: number,
  ): {
    readonly messages: MessageItem[];
    readonly toolCalls: ToolCallItem[];
    readonly htmlArtifacts: HtmlArtifactSummary[];
  } {
    const htmlArtifacts: HtmlArtifactSummary[] = [];
    const messagesById = new Map<string, { ordinal: number; item: MessageItem }>();
    const toolCallsById = new Map<string, { ordinal: number; item: ToolCallItem }>();
    const rows = this.prepareRead(
      `SELECT event_type, payload_json, created_at
       FROM event_log
       WHERE project_id = ? AND seq <= ?
         AND event_type IN (
           'MessageStarted',
           'MessageCompleted',
           'MessageModelResolved',
           'MessageInterrupted',
           'HtmlArtifactPresented','TurnRequested',
           'ToolCallStarted',
           'ToolCallUpdated',
           'ToolCallCompleted'
         )
       ORDER BY seq ASC`,
    ).all(projectId, maxSeq) as Array<{
      event_type: string;
      payload_json: string;
      created_at: number;
    }>;

    const fastMatch = canFastSubstringMatchJson(threadId);

    for (const row of rows) {
      if (fastMatch && !row.payload_json.includes(threadId)) {
        continue;
      }
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      switch (row.event_type) {
        case "MessageStarted": {
          const item = parsed["item"] as MessageItem | undefined;
          const ordinal = typeof parsed["ordinal"] === "number" ? parsed["ordinal"] : 0;
          if (item && item.threadId === threadId) {
            messagesById.set(item.id, { ordinal, item });
          }
          break;
        }
        case "MessageModelResolved": {
          const id = parsed["messageId"],
            model = parsed["model"];
          if (
            parsed["threadId"] === threadId &&
            typeof id === "string" &&
            typeof model === "string"
          ) {
            const entry = messagesById.get(id);
            if (entry && entry.item.model !== model) entry.item = { ...entry.item, model };
          }
          break;
        }
        case "MessageCompleted": {
          if (parsed["threadId"] !== threadId || typeof parsed["messageId"] !== "string") {
            break;
          }
          const entry = messagesById.get(parsed["messageId"]);
          if (entry) {
            entry.item = {
              ...entry.item,
              ...(typeof parsed["model"] === "string" ? { model: parsed["model"] } : {}),
              text: typeof parsed["text"] === "string" ? parsed["text"] : entry.item.text,
              status: "complete",
            };
          }
          break;
        }
        case "MessageInterrupted": {
          if (parsed["threadId"] !== threadId || typeof parsed["messageId"] !== "string") {
            break;
          }
          const entry = messagesById.get(parsed["messageId"]);
          if (entry) {
            entry.item = {
              ...entry.item,
              text: typeof parsed["text"] === "string" ? parsed["text"] : entry.item.text,
              status: "interrupted",
            };
          }
          break;
        }
        case "TurnRequested": {
          const turn = parsed["turn"] as Turn | undefined;
          const ref = parsed["surfaceSubmission"] as
            | { surfaceId: string; revision: number }
            | undefined;
          if (ref && turn?.threadId === threadId) {
            for (const [index, item] of htmlArtifacts.entries()) {
              if (item.surfaceId === ref.surfaceId)
                htmlArtifacts[index] = { ...item, submittedRevision: ref.revision };
            }
          }
          break;
        }
        case "HtmlArtifactPresented": {
          const item = parsed["item"] as HtmlArtifactSummary | undefined;
          if (item?.threadId === threadId) htmlArtifacts.push(item);
          break;
        }
        case "ToolCallStarted": {
          const item = parsed["item"] as ToolCallItem | undefined;
          const ordinal = typeof parsed["ordinal"] === "number" ? parsed["ordinal"] : 0;
          if (item && item.threadId === threadId) {
            toolCallsById.set(item.id, {
              ordinal,
              item: {
                ...item,
                failureAttribution: item.failureAttribution ?? null,
                outputSummary: item.outputSummary ?? null,
              },
            });
          }
          break;
        }
        case "ToolCallUpdated": {
          if (parsed["threadId"] !== threadId || typeof parsed["toolCallId"] !== "string") {
            break;
          }
          const entry = toolCallsById.get(parsed["toolCallId"]);
          if (entry) {
            entry.item = {
              ...entry.item,
              ...(typeof parsed["toolName"] === "string" ? { toolName: parsed["toolName"] } : {}),
              ...(typeof parsed["toolKind"] === "string" ? { toolKind: parsed["toolKind"] } : {}),
              ...(typeof parsed["inputSummary"] === "string"
                ? { inputSummary: parsed["inputSummary"] }
                : {}),
            };
          }
          break;
        }
        case "ToolCallCompleted": {
          if (parsed["threadId"] !== threadId || typeof parsed["toolCallId"] !== "string") {
            break;
          }
          const entry = toolCallsById.get(parsed["toolCallId"]);
          if (entry) {
            const st = parsed["status"];
            entry.item = {
              ...entry.item,
              status:
                st === "completed" || st === "failed" || st === "cancelled"
                  ? st
                  : entry.item.status,
              failureAttribution:
                (parsed["failureAttribution"] as ToolCallItem["failureAttribution"]) ?? null,
              outputSummary:
                typeof parsed["outputSummary"] === "string" ? parsed["outputSummary"] : null,
              outputBlobSha256:
                typeof parsed["outputBlobSha256"] === "string" ||
                parsed["outputBlobSha256"] === null
                  ? parsed["outputBlobSha256"]
                  : entry.item.outputBlobSha256,
              ...(typeof parsed["toolName"] === "string" ? { toolName: parsed["toolName"] } : {}),
              ...(typeof parsed["toolKind"] === "string" ? { toolKind: parsed["toolKind"] } : {}),
              ...(typeof parsed["inputSummary"] === "string"
                ? { inputSummary: parsed["inputSummary"] }
                : {}),
            };
          }
          break;
        }
      }
    }

    const messages = [...messagesById.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((entry) => ({ ...entry.item, ordinal: entry.ordinal }));
    const exists = this.prepareRead("SELECT 1 FROM blobs WHERE sha256 = ?");
    const toolCalls = [...toolCallsById.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(({ item, ordinal }) => ({
        ...item,
        ordinal,
        outputBlobSha256:
          item.outputBlobSha256 && exists.get(item.outputBlobSha256) ? item.outputBlobSha256 : null,
      }));
    return {
      messages,
      toolCalls,
      htmlArtifacts: htmlArtifacts.sort((a, b) => a.ordinal - b.ordinal),
    };
  }

  listTurnsForThread(threadId: string, fromMessageOrdinal = 0): Turn[] {
    const rows = (
      fromMessageOrdinal > 0
        ? this.prepareRead(
            `SELECT t.*
             FROM (
               SELECT DISTINCT turn_id FROM messages WHERE thread_id = ? AND ordinal >= ?
             ) m
             INNER JOIN turns t ON t.id = m.turn_id
             WHERE t.thread_id = ?
             ORDER BY t.started_at ASC, t.rowid ASC`,
          ).all(threadId, fromMessageOrdinal, threadId)
        : this.prepareRead(`SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC`).all(
            threadId,
          )
    ) as RawTurnRow[];
    return rows.map(mapTurn);
  }

  /** Point lookup for the first user message text on a single turn. */
  getFirstUserMessageTextForTurn(threadId: string, turnId: string): string | null {
    const row = this.prepareRead(
      `SELECT text
       FROM messages
       WHERE thread_id = ? AND turn_id = ? AND role = 'user'
       ORDER BY ordinal ASC
       LIMIT 1`,
    ).get(threadId, turnId) as { text: string } | undefined;
    return row ? row.text : null;
  }

  /** Point lookup for the most recent non-null turn end checkpoint ref on a thread. */
  getLatestEndCheckpointRefForThread(threadId: string): string | null {
    const row = this.prepareRead(
      `SELECT end_checkpoint_ref
       FROM turns
       WHERE thread_id = ? AND end_checkpoint_ref IS NOT NULL
       ORDER BY started_at DESC, rowid DESC
       LIMIT 1`,
    ).get(threadId) as { end_checkpoint_ref: string } | undefined;
    return row?.end_checkpoint_ref ?? null;
  }

  private readWorkRequestLedger(projectId?: string) {
    const read = (table: "work_requests" | "coordinator_prompt_intakes") =>
      this.prepareRead(
        `SELECT data_json FROM ${table} ${projectId ? "WHERE project_id=?" : ""} ORDER BY rowid`,
      ).all(...(projectId ? [projectId] : [])) as { data_json: string }[];
    const workRequests: Record<string, WorkRequest> = Object.create(null);
    const promptIntakes: Record<string, CoordinatorPromptIntake> = Object.create(null);
    for (const row of read("work_requests")) {
      const r: WorkRequest = JSON.parse(row.data_json);
      workRequests[r.id] = r;
    }
    for (const row of read("coordinator_prompt_intakes")) {
      const p: CoordinatorPromptIntake = JSON.parse(row.data_json);
      promptIntakes[p.userMessageId] = p;
    }
    return { workRequests, promptIntakes };
  }

  listTasks(projectId?: string): TaskItem[] {
    const rows = (
      projectId !== undefined
        ? this.prepareRead(`SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC`).all(
            projectId,
          )
        : this.prepareRead(`SELECT * FROM tasks ORDER BY created_at ASC`).all()
    ) as RawTaskRow[];
    return rows.map(mapTask);
  }

  getTask(taskId: string): TaskItem | null {
    const row = this.prepareRead(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as
      | RawTaskRow
      | undefined;
    return row ? mapTask(row) : null;
  }

  readSharedContext(projectId: string): SharedContextState {
    return this.txReadSharedContext(projectId);
  }

  private readCurations(projectId: string) {
    const proposals = this.prepareRead(
      `SELECT proposal_json FROM shared_context_curations WHERE project_id = ?
       ORDER BY json_extract(proposal_json, '$.createdAt') ASC, rowid ASC`,
    ).all(projectId) as { proposal_json: string }[];
    const latest = this.prepareRead(
      `SELECT record_json FROM shared_context_curations
       WHERE project_id = ? AND applied_version IS NOT NULL
       ORDER BY applied_version DESC, rowid DESC LIMIT 1`,
    ).get(projectId) as { record_json: string } | undefined;
    return {
      curationProposals: proposals.map(
        (row) => JSON.parse(row.proposal_json) as SharedContextCurationProposal,
      ),
      latestAppliedCuration: latest
        ? (JSON.parse(latest.record_json) as SharedContextCurationRecord)
        : null,
    };
  }

  private readLatestSharedContextEventVersion(projectId: string) {
    // 種別ごとの末尾だけを複合インデックスで取得する。
    const stmt = this.prepareRead(
      "SELECT json_extract(payload_json,'$.overallVersion') AS version FROM event_log WHERE event_type=? AND project_id=? ORDER BY seq DESC LIMIT 1",
    );
    const latest = (type: string) =>
      (stmt.get(type, projectId) as { version: number } | undefined)?.version ?? 0;
    const lastRewriteVersion = Math.max(
      latest("SharedContextDocUpdated"),
      latest("SharedContextCurated"),
      latest("SharedContextCurationReverted"),
    );
    return {
      lastRewriteVersion,
      eventOverallVersion: Math.max(lastRewriteVersion, latest("SharedContextEntryAppended")),
    };
  }

  private readSharedContextImpl(projectId: string): SharedContextState {
    const docRows = this.prepareRead(
      `SELECT * FROM shared_context_docs WHERE project_id = ? ORDER BY doc_name ASC`,
    ).all(projectId) as RawSharedContextDocRow[];

    const entryRows = this.prepareRead(
      `SELECT * FROM shared_context_entries WHERE project_id = ? ORDER BY version_added ASC, created_at ASC`,
    ).all(projectId) as RawSharedContextEntryRow[];

    const proposalRows = this.prepareRead(
      `SELECT * FROM shared_context_proposals WHERE project_id = ? ORDER BY created_at ASC`,
    ).all(projectId) as RawSharedContextProposalRow[];

    const docs: Partial<Record<SharedContextDocName, SharedContextDoc>> = {};
    let fallbackVersion = 0;

    for (const row of docRows) {
      const docName = row.doc_name as SharedContextDocName;
      docs[docName] = {
        projectId: row.project_id,
        docName,
        version: row.version,
        sections: parseSharedContextSections(row.sections_json),
        updatedAt: row.updated_at,
      };
      if (row.version > fallbackVersion) {
        fallbackVersion = row.version;
      }
    }

    const entries: SharedContextEntry[] = entryRows.map((row) => {
      if (row.version_added > fallbackVersion) {
        fallbackVersion = row.version_added;
      }
      return {
        id: row.id,
        projectId: row.project_id,
        docName: row.doc_name as SharedContextEntryDocName,
        authorRole: row.author_role as SharedContextAuthorRole,
        sourceThreadId: row.source_thread_id,
        title: row.title,
        body: row.body,
        versionAdded: row.version_added,
        status: row.status,
        retiredReason: row.retired_reason ?? null,
        absorbedInto: row.absorbed_into,
        retiredAtVersion: row.retired_at_version,
        createdAt: row.created_at,
      };
    });

    const proposals: SharedContextProposal[] = proposalRows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      workerThreadId: row.worker_thread_id,
      targetDoc: row.target_doc,
      title: row.title,
      body: row.body,
      status: row.status,
      createdAt: row.created_at,
    }));

    const { lastRewriteVersion, eventOverallVersion } =
      this.readLatestSharedContextEventVersion(projectId);
    return {
      lastRewriteVersion,
      ...this.readCurations(projectId),
      docs,
      entries,
      proposals,
      overallVersion: Math.max(fallbackVersion, eventOverallVersion),
    };
  }

  readSharedContextState(projectId: string): SharedContextPromptSummary {
    return this.txReadSharedContextState(projectId);
  }

  private readSharedContextStateImpl(projectId: string): SharedContextPromptSummary {
    const docRows = this.prepareRead(
      `SELECT doc_name, version, sections_json FROM shared_context_docs WHERE project_id = ?`,
    ).all(projectId) as Array<{ doc_name: string; version: number; sections_json: string }>;

    const entryRows = this.prepareRead(
      `SELECT id, doc_name, title, body, version_added
       FROM shared_context_entries
       WHERE project_id = ? AND doc_name='decisions' AND status='active'
       ORDER BY version_added ASC, created_at ASC`,
    ).all(projectId) as Array<{
      id: string;
      doc_name: string;
      title: string;
      body: string;
      version_added: number;
    }>;

    let fallbackVersion = 0;
    const sectionsByDoc: Partial<Record<"goal" | "architecture", SharedContextSection[]>> = {};
    for (const row of docRows) {
      if (row.version > fallbackVersion) {
        fallbackVersion = row.version;
      }
      if (row.doc_name === "goal" || row.doc_name === "architecture") {
        sectionsByDoc[row.doc_name] = parseSharedContextSections(row.sections_json);
      }
    }

    const parts: string[] = [];
    for (const docName of ["goal", "architecture"] as const) {
      const sections = sectionsByDoc[docName];
      if (sections && sections.length > 0) {
        parts.push(`### ${docName}`);
        let remaining = docName === "goal" ? Infinity : DEFAULT_SHARED_CONTEXT_ARCH_CHAR_BUDGET;
        for (const [i, sec] of sections.entries()) {
          const text = [sec.heading ? `#### ${sec.heading}` : "", sec.body]
            .filter(Boolean)
            .join("\n");
          if (text.length > remaining) {
            if (remaining > 0) parts.push(`${clipContext(text, remaining - 1)}…`);
            parts.push(
              `(… +${sections.length - i} architecture sections omitted — call read_shared_context({ docName: "architecture" }) for full text)`,
            );
            break;
          }
          parts.push(text);
          remaining -= text.length + 1;
        }
      }
    }
    const entries = entryRows.map((e): SharedContextEntryRow => {
      fallbackVersion = Math.max(fallbackVersion, e.version_added);
      return {
        id: e.id,
        docName: "decisions",
        title: e.title,
        body: e.body,
        versionAdded: e.version_added,
      };
    });
    if (entries.length) parts.push("### decisions", budgetDecisions(entries));
    const { eventOverallVersion, lastRewriteVersion } =
      this.readLatestSharedContextEventVersion(projectId);
    return {
      lastRewriteVersion,
      architectureSections: sectionsByDoc.architecture?.length ?? 0,
      hasPendingCuration: !!this.prepareRead(
        "SELECT 1 FROM shared_context_curations WHERE project_id=? AND status='pending' LIMIT 1",
      ).get(projectId),
      version: Math.max(fallbackVersion, eventOverallVersion),
      snapshotText: parts.length ? parts.join("\n") : null,
      entries,
    };
  }

  readSharedContextDelta(
    projectId: string,
    sinceVersion: number,
    throughVersion = Number.MAX_SAFE_INTEGER,
  ): string | null {
    const entries =
      this.prepareRead(`SELECT id,doc_name AS docName,version_added AS versionAdded,title,body FROM shared_context_entries
   WHERE project_id=? AND doc_name='decisions' AND status='active' AND version_added>? AND version_added<=?
   ORDER BY version_added,created_at`).all(
        projectId,
        sinceVersion,
        throughVersion,
      ) as SharedContextEntryRow[];
    return entries.length ? budgetDecisions(entries, true) : null;
  }

  listAllInboxItems(): CoordinatorInboxItem[] {
    const rows = this.prepareRead(
      `SELECT * FROM coordinator_inbox ORDER BY created_seq ASC`,
    ).all() as RawInboxRow[];
    return rows.map((row) => mapInboxRow(row));
  }

  // ---------------------------------------------------------------------------
  // Phase 5: Subscriptions (projected by EventSink) and paired device tokens
  // (daemon-wide, written directly; only SHA-256 hashes are ever stored).
  // ---------------------------------------------------------------------------

  listSubscriptions(projectId?: string): SubscriptionRecord[] {
    const rows = (
      projectId !== undefined
        ? this.prepareRead(
            `SELECT * FROM subscriptions WHERE project_id = ? ORDER BY created_at ASC, id ASC`,
          ).all(projectId)
        : this.prepareRead(`SELECT * FROM subscriptions ORDER BY created_at ASC, id ASC`).all()
    ) as RawSubscriptionRow[];
    const out: SubscriptionRecord[] = [];
    for (const row of rows) {
      const mapped = mapSubscriptionRow(row);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  }

  getSubscription(subscriptionId: string): SubscriptionRecord | null {
    const row = this.prepareRead(`SELECT * FROM subscriptions WHERE id = ?`).get(subscriptionId) as
      | RawSubscriptionRow
      | undefined;
    return row ? mapSubscriptionRow(row) : null;
  }

  readSubscriptionsMap(projectId?: string): Record<string, SubscriptionRecord> {
    const map: Record<string, SubscriptionRecord> = {};
    for (const sub of this.listSubscriptions(projectId)) {
      map[sub.id] = sub;
    }
    return map;
  }

  private readSubscriptionDedupeKeyMap(): Record<string, SubscriptionDedupeState> {
    interface DedupeRowWithCount extends RawSubscriptionDedupeRow {
      dedupe_accepted_count: number | null;
    }
    const rows = this.prepareRead(
      `SELECT
         d.subscription_id,
         d.dedupe_key,
         d.inbox_item_id,
         s.dedupe_accepted_count
       FROM (
         SELECT
           subscription_id,
           dedupe_key,
           inbox_item_id,
           event_seq,
           triggered_at,
           rowid,
           ROW_NUMBER() OVER (
             PARTITION BY subscription_id
             ORDER BY event_seq DESC, triggered_at DESC, rowid DESC
           ) AS rn
         FROM subscription_trigger_dedupe
       ) d
       LEFT JOIN subscriptions s ON s.id = d.subscription_id
       WHERE d.rn <= ?
       ORDER BY d.subscription_id ASC, d.event_seq ASC, d.triggered_at ASC, d.rowid ASC`,
    ).all(MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS * 2) as DedupeRowWithCount[];

    const bySub = new Map<string, DedupeRowWithCount[]>();
    for (const row of rows) {
      const list = bySub.get(row.subscription_id);
      if (list) {
        list.push(row);
      } else {
        bySub.set(row.subscription_id, [row]);
      }
    }

    const map: Record<string, SubscriptionDedupeState> = {};
    for (const [subscriptionId, subRows] of bySub) {
      const acceptedCount = subRows[0]?.dedupe_accepted_count ?? 0;
      if (acceptedCount <= 0) {
        let bucket: SubscriptionDedupeState | undefined;
        for (const row of subRows) {
          bucket = recordSubscriptionDedupeKey(bucket, row.dedupe_key, row.inbox_item_id);
        }
        if (bucket) {
          map[subscriptionId] = bucket;
        }
        continue;
      }

      const currentSize = ((acceptedCount - 1) % MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS) + 1;
      const previousSize =
        acceptedCount > MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS
          ? MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS
          : 0;
      const relevant = subRows.slice(-(currentSize + previousSize));
      const splitAt = Math.max(0, relevant.length - currentSize);
      const previous: Record<string, string> = {};
      for (const row of relevant.slice(0, splitAt)) {
        previous[row.dedupe_key] = row.inbox_item_id;
      }
      const current: Record<string, string> = {};
      const currentRows = relevant.slice(splitAt);
      for (const row of currentRows) {
        current[row.dedupe_key] = row.inbox_item_id;
      }
      map[subscriptionId] = {
        current,
        currentCount: currentRows.length,
        previous,
      };
    }
    return map;
  }

  insertDeviceToken(row: DeviceTokenRow): void {
    this.prepareWrite(
      `INSERT INTO device_tokens
         (id, device_name, scope, token_hash, token_prefix,
          auth_method, public_key_spki, public_key_fingerprint, route_hint_key_hex,
          created_at, expires_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.deviceName,
      row.scope,
      row.tokenHash,
      row.tokenPrefix,
      row.authMethod ?? "token",
      row.publicKeySpki ?? null,
      row.publicKeyFingerprint ?? null,
      row.routeHintKeyHex ?? null,
      row.createdAt,
      row.expiresAt,
      row.lastUsedAt,
      row.revokedAt,
    );
    this.deviceTokenActiveCache.delete(row.id);
  }

  getDeviceToken(id: string): DeviceTokenRow | null {
    const row = this.prepareRead(`SELECT * FROM device_tokens WHERE id = ?`).get(id) as
      | RawDeviceTokenRow
      | undefined;
    return row ? mapDeviceTokenRow(row) : null;
  }

  /** Lightweight active check on the WAL reader connection with bounded 5s TTL cache for hot-path per-frame WS auth. */
  isDeviceTokenActive(id: string, nowMs: number = Date.now()): boolean {
    const wallNow = Date.now();
    const cached = this.deviceTokenActiveCache.get(id);
    if (cached && wallNow - cached.cachedAt < DEVICE_TOKEN_ACTIVE_CACHE_TTL_MS) {
      if (cached.revokedAt !== null) {
        return false;
      }
      return cached.expiresAt === null || nowMs < cached.expiresAt;
    }
    const row = this.prepareRead(
      `SELECT revoked_at, expires_at FROM device_tokens WHERE id = ?`,
    ).get(id) as { revoked_at: number | null; expires_at: number | null } | undefined;
    if (!row) {
      this.deviceTokenActiveCache.delete(id);
      return false;
    }
    if (
      !this.deviceTokenActiveCache.has(id) &&
      this.deviceTokenActiveCache.size >= MAX_DEVICE_TOKEN_ACTIVE_CACHE_ENTRIES
    ) {
      const oldestKey = this.deviceTokenActiveCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.deviceTokenActiveCache.delete(oldestKey);
      }
    }
    this.deviceTokenActiveCache.set(id, {
      revokedAt: row.revoked_at,
      expiresAt: row.expires_at,
      cachedAt: wallNow,
    });
    if (row.revoked_at !== null) {
      return false;
    }
    return row.expires_at === null || nowMs < row.expires_at;
  }

  /** Clears cached device-token active entries (e.g. after out-of-band DB changes). */
  invalidateDeviceTokenCache(id?: string): void {
    if (id === undefined) {
      this.deviceTokenActiveCache.clear();
    } else {
      this.deviceTokenActiveCache.delete(id);
    }
  }

  /** Exact-match lookup by SHA-256 hex; callers re-verify with a timing-safe comparison. */
  findDeviceTokenByHash(tokenHash: string): DeviceTokenRow | null {
    const row = this.prepareRead(`SELECT * FROM device_tokens WHERE token_hash = ?`).get(
      tokenHash,
    ) as RawDeviceTokenRow | undefined;
    return row ? mapDeviceTokenRow(row) : null;
  }

  listDeviceTokens(): DeviceTokenRow[] {
    const rows = this.prepareRead(
      `SELECT * FROM device_tokens ORDER BY created_at ASC, id ASC`,
    ).all() as RawDeviceTokenRow[];
    return rows.map(mapDeviceTokenRow);
  }

  /** Narrow snapshot projection omitting sensitive key/hash columns (`token_hash`, `public_key_spki`, `route_hint_key_hex`). */
  listPairedDeviceRecords(): PairedDeviceRecord[] {
    const rows = this.prepareRead(
      `SELECT id, device_name, scope, token_prefix, auth_method, public_key_fingerprint,
              created_at, expires_at, last_used_at, revoked_at
       FROM device_tokens
       ORDER BY created_at ASC, id ASC`,
    ).all() as RawPairedDeviceRecordRow[];
    return rows.map(mapPairedDeviceRecordRow);
  }

  touchDeviceToken(id: string, lastUsedAt: number): void {
    this.prepareWrite(`UPDATE device_tokens SET last_used_at = ? WHERE id = ?`).run(lastUsedAt, id);
  }

  revokeDeviceToken(id: string, revokedAt: number): void {
    this.txRevokeDeviceToken(id, revokedAt);
    this.deviceTokenActiveCache.delete(id);
  }

  upsertPushSubscription(input: {
    readonly deviceId: string;
    readonly platform: PushPlatform;
    readonly pushToken: string;
    readonly privacyMode: PushPrivacyMode;
    readonly filter: PushSubscriptionFilter;
    readonly appVersion?: string | null;
    readonly relayUrl?: string | null;
    readonly updatedAt: number;
  }): PushSubscriptionRecord {
    this.writer.transaction(() => {
      // If a newer active pairing of the same physical device already owns or unregistered this OS
      // pushToken (recorded in device_push_subscriptions or push_token_claims), ignore delayed
      // RegisterPushSubscription frames from an older pairing so stale settings or opted-out
      // notifications cannot be resurrected.
      const newerActive = this.prepareWrite(
        `SELECT 1
         FROM (
           SELECT device_id AS other_device_id FROM device_push_subscriptions WHERE push_token = ?
           UNION
           SELECT owner_device_id AS other_device_id FROM push_token_claims WHERE push_token = ?
         ) owners
         JOIN device_tokens other_d ON other_d.id = owners.other_device_id
         JOIN device_tokens cur_d ON cur_d.id = ?
         WHERE owners.other_device_id <> ?
           AND other_d.revoked_at IS NULL
           AND (other_d.expires_at IS NULL OR other_d.expires_at > ?)
           AND (
             other_d.created_at > cur_d.created_at
             OR (other_d.created_at = cur_d.created_at AND other_d.rowid > cur_d.rowid)
           )
         LIMIT 1`,
      ).get(input.pushToken, input.pushToken, input.deviceId, input.deviceId, input.updatedAt);
      if (newerActive !== undefined) {
        return;
      }
      // Record this pairing as the latest owner of the OS pushToken.
      this.prepareWrite(
        `INSERT INTO push_token_claims (push_token, owner_device_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(push_token) DO UPDATE SET
           owner_device_id = excluded.owner_device_id,
           updated_at = excluded.updated_at`,
      ).run(input.pushToken, input.deviceId, input.updatedAt);
      // Re-pairing the same physical device creates a new deviceId while preserving its OS pushToken;
      // atomically drop stale rows for that token on prior deviceIds so pushes never duplicate or bypass opt-out.
      this.prepareWrite(
        `DELETE FROM device_push_subscriptions WHERE push_token = ? AND device_id <> ?`,
      ).run(input.pushToken, input.deviceId);
      this.prepareWrite(
        `INSERT INTO device_push_subscriptions
           (device_id, platform, push_token, privacy_mode, filter_json, app_version, relay_url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id, push_token) DO UPDATE SET
           platform = excluded.platform,
           privacy_mode = excluded.privacy_mode,
           filter_json = excluded.filter_json,
           app_version = excluded.app_version,
           relay_url = excluded.relay_url,
           updated_at = excluded.updated_at`,
      ).run(
        input.deviceId,
        input.platform,
        input.pushToken,
        input.privacyMode,
        JSON.stringify(input.filter),
        input.appVersion ?? null,
        input.relayUrl ?? null,
        input.updatedAt,
      );
    })();
    return {
      deviceId: input.deviceId,
      platform: input.platform,
      pushToken: input.pushToken,
      privacyMode: input.privacyMode,
      filter: input.filter,
      appVersion: input.appVersion ?? null,
      relayUrl: input.relayUrl ?? null,
      updatedAt: input.updatedAt,
    };
  }

  deletePushSubscription(
    deviceId: string,
    pushToken?: string,
    expectedRelayUrl?: string | null,
    expectedUpdatedAt?: number,
  ): number {
    const clauses = ["device_id = ?"];
    const params: Array<string | number | null> = [deviceId];
    if (pushToken !== undefined) {
      clauses.push("push_token = ?");
      params.push(pushToken);
    }
    if (expectedRelayUrl !== undefined) {
      clauses.push("relay_url IS ?");
      params.push(expectedRelayUrl);
    }
    if (expectedUpdatedAt !== undefined) {
      clauses.push("updated_at = ?");
      params.push(expectedUpdatedAt);
    }
    return this.prepareWrite(
      `DELETE FROM device_push_subscriptions WHERE ${clauses.join(" AND ")}`,
    ).run(...params).changes;
  }

  deletePushSubscriptionByToken(pushToken: string): number {
    const info = this.prepareWrite(
      `DELETE FROM device_push_subscriptions WHERE push_token = ?`,
    ).run(pushToken);
    return info.changes;
  }

  deletePushSubscriptionsForDeviceOrToken(
    deviceId: string,
    pushToken?: string,
    nowMs: number = Date.now(),
  ): number {
    if (pushToken !== undefined && pushToken.length > 0) {
      return this.writer.transaction(() => {
        // Record this pairing's ownership claim on pushToken unless a newer active pairing already
        // claimed it, so delayed RegisterPushSubscription frames from older pairings cannot
        // resurrect notifications after this device explicitly unregistered pushToken.
        const newerActive = this.prepareWrite(
          `SELECT 1
           FROM (
             SELECT device_id AS other_device_id FROM device_push_subscriptions WHERE push_token = ?
             UNION
             SELECT owner_device_id AS other_device_id FROM push_token_claims WHERE push_token = ?
           ) owners
           JOIN device_tokens other_d ON other_d.id = owners.other_device_id
           JOIN device_tokens cur_d ON cur_d.id = ?
           WHERE owners.other_device_id <> ?
             AND other_d.revoked_at IS NULL
             AND (other_d.expires_at IS NULL OR other_d.expires_at > ?)
             AND (
               other_d.created_at > cur_d.created_at
               OR (other_d.created_at = cur_d.created_at AND other_d.rowid > cur_d.rowid)
             )
           LIMIT 1`,
        ).get(pushToken, pushToken, deviceId, deviceId, nowMs);
        if (newerActive === undefined) {
          this.prepareWrite(
            `INSERT INTO push_token_claims (push_token, owner_device_id, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(push_token) DO UPDATE SET
               owner_device_id = excluded.owner_device_id,
               updated_at = excluded.updated_at`,
          ).run(pushToken, deviceId, nowMs);
        }
        // Only delete rows matching the specified pushToken for this deviceId or OLDER pairings,
        // preserving both newer re-paired deviceIds AND any rotated newer token on this deviceId.
        return this.prepareWrite(
          `DELETE FROM device_push_subscriptions
           WHERE push_token = ?
             AND (
               device_id = ?
               OR device_id IN (
                 SELECT old_d.id
                 FROM device_tokens old_d
                 JOIN device_tokens cur_d ON cur_d.id = ?
                 WHERE old_d.created_at < cur_d.created_at
                    OR (old_d.created_at = cur_d.created_at AND old_d.rowid < cur_d.rowid)
               )
             )`,
        ).run(pushToken, deviceId, deviceId).changes;
      })();
    }
    return this.deletePushSubscription(deviceId);
  }

  listPushSubscriptionsForDevice(deviceId: string): PushSubscriptionRecord[] {
    const rows = this.prepareRead(
      `SELECT * FROM device_push_subscriptions WHERE device_id = ? ORDER BY updated_at DESC`,
    ).all(deviceId) as RawPushSubscriptionRow[];
    return rows.map(mapPushSubscriptionRow);
  }

  /** Primary-key point lookup for a single active push subscription (joined with non-revoked/non-expired device). */
  getActivePushSubscription(
    deviceId: string,
    pushToken: string,
    nowMs: number = Date.now(),
  ): ActivePushSubscriptionRecord | null {
    const row = this.prepareRead(
      `SELECT s.*, d.route_hint_key_hex
       FROM device_push_subscriptions s
       INNER JOIN device_tokens d ON d.id = s.device_id
       WHERE s.device_id = ?
         AND s.push_token = ?
         AND d.revoked_at IS NULL
         AND (d.expires_at IS NULL OR ? < d.expires_at)`,
    ).get(deviceId, pushToken, nowMs) as RawActivePushSubscriptionRow | undefined;
    return row ? mapActivePushSubscriptionRow(row) : null;
  }

  /** Returns active push subscriptions joined with non-revoked, non-expired devices. */
  listActivePushSubscriptions(nowMs: number = Date.now()): ActivePushSubscriptionRecord[] {
    const rows = this.prepareRead(
      `SELECT s.*, d.route_hint_key_hex
       FROM device_push_subscriptions s
       INNER JOIN device_tokens d ON d.id = s.device_id
       WHERE d.revoked_at IS NULL
         AND (d.expires_at IS NULL OR ? < d.expires_at)
       ORDER BY s.updated_at DESC`,
    ).all(nowMs) as RawActivePushSubscriptionRow[];
    return rows.map(mapActivePushSubscriptionRow);
  }

  getCompanionSettings(): CompanionSettingsRecord {
    const row = this.prepareRead(`SELECT * FROM companion_settings WHERE id = 1`).get() as
      | RawCompanionSettingsRow
      | undefined;
    return row ? mapCompanionSettingsRow(row) : DEFAULT_COMPANION_SETTINGS;
  }

  saveCompanionSettings(settings: CompanionSettingsRecord): CompanionSettingsRecord {
    this.prepareWrite(
      `INSERT INTO companion_settings
         (id, lan_enabled, tailscale_enabled, cloudflared_enabled, cloudflared_mode_json, sleep_policy, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         lan_enabled = excluded.lan_enabled,
         tailscale_enabled = excluded.tailscale_enabled,
         cloudflared_enabled = excluded.cloudflared_enabled,
         cloudflared_mode_json = excluded.cloudflared_mode_json,
         sleep_policy = excluded.sleep_policy,
         updated_at = excluded.updated_at`,
    ).run(
      settings.lanEnabled ? 1 : 0,
      settings.tailscaleEnabled ? 1 : 0,
      settings.cloudflaredEnabled ? 1 : 0,
      JSON.stringify(settings.cloudflaredMode),
      settings.sleepPolicy,
      settings.updatedAt,
    );
    return settings;
  }

  listInboxItems(threadId: string, status?: InboxItemStatus): CoordinatorInboxItem[] {
    const rows = (
      status !== undefined
        ? this.prepareRead(
            `SELECT * FROM coordinator_inbox
             WHERE thread_id = ? AND status = ?
             ORDER BY created_seq ASC`,
          ).all(threadId, status)
        : this.prepareRead(
            `SELECT * FROM coordinator_inbox
             WHERE thread_id = ?
             ORDER BY created_seq ASC`,
          ).all(threadId)
    ) as RawInboxRow[];
    return rows.map((row) => mapInboxRow(row));
  }

  countPendingInboxItems(threadId: string): number {
    const row = this.prepareRead(
      `SELECT COUNT(*) AS cnt FROM coordinator_inbox WHERE thread_id = ? AND status = 'pending'`,
    ).get(threadId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  listPendingInboxLines(threadId: string): string[] {
    const rows = this.prepareRead(
      `SELECT kind, ref_id, ref_rev FROM coordinator_inbox
       WHERE thread_id = ? AND status = 'pending'
       ORDER BY created_seq ASC`,
    ).all(threadId) as Array<{ kind: string; ref_id: string; ref_rev: number }>;
    return rows.map((row) => `- [${row.kind}] ref=${row.ref_id} (rev=${row.ref_rev})`);
  }

  listPendingV21Wakeups(): string[] {
    return this.prepareRead("SELECT project_id FROM pending_v21_wakeups").pluck().all() as string[];
  }

  // タイマー予約だけでは消費しない。配送と同じトランザクションで最後の起動通知を確認する。
  clearV21WakeupIfDrained(projectId: string): void {
    this.prepareWrite(`DELETE FROM pending_v21_wakeups WHERE project_id = ?
      AND NOT EXISTS (SELECT 1 FROM threads t JOIN coordinator_inbox i ON i.thread_id = t.id
        WHERE t.project_id = pending_v21_wakeups.project_id AND t.role = 'coordinator'
          AND i.status = 'pending' AND i.wakes = 1)`).run(projectId);
  }

  readAutonomousStateMap(projectId?: string): {
    readonly turnsByProject: Record<string, number>;
    readonly pausedByProject: Record<string, boolean>;
  } {
    const coordThreads = new Set<string>();
    const coordProjects = new Set<string>();
    const singleCoordByProject = new Map<string, string | null>();
    if (projectId !== undefined) {
      const threadRows = this.prepareRead(
        `SELECT id FROM threads WHERE project_id = ? AND role = 'coordinator'`,
      ).all(projectId) as Array<{ id: string }>;
      for (const row of threadRows) {
        coordThreads.add(row.id);
      }
      const onlyCoord = threadRows.length === 1 ? threadRows[0] : undefined;
      if (onlyCoord && canFastSubstringMatchJson(onlyCoord.id)) {
        singleCoordByProject.set(projectId, onlyCoord.id);
      }
      return this.readAutonomousStateMapWithCoords(
        projectId,
        coordThreads,
        undefined,
        singleCoordByProject,
      );
    }
    const threadRows = this.prepareRead(
      `SELECT id, project_id FROM threads WHERE role = 'coordinator'`,
    ).all() as Array<{ id: string; project_id: string }>;
    for (const row of threadRows) {
      coordThreads.add(row.id);
      coordProjects.add(row.project_id);
      if (singleCoordByProject.has(row.project_id)) {
        singleCoordByProject.set(row.project_id, null);
      } else {
        singleCoordByProject.set(row.project_id, canFastSubstringMatchJson(row.id) ? row.id : null);
      }
    }
    return this.readAutonomousStateMapWithCoords(
      undefined,
      coordThreads,
      coordProjects,
      singleCoordByProject,
    );
  }

  private readAutonomousStateMapWithCoords(
    projectId: string | undefined,
    coordThreads: ReadonlySet<string>,
    coordProjects?: ReadonlySet<string>,
    singleCoordByProject?: ReadonlyMap<string, string | null>,
  ): {
    readonly turnsByProject: Record<string, number>;
    readonly pausedByProject: Record<string, boolean>;
  } {
    const turnsByProject: Record<string, number> = {};
    const pausedByProject: Record<string, boolean> = {};

    let eventRows: Array<{ project_id: string; event_type: string; payload_json: string }>;
    if (projectId !== undefined) {
      eventRows = (
        coordThreads.size > 0
          ? this.prepareRead(
              `SELECT project_id, event_type, payload_json FROM (
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'TurnRequested' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopPaused' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopResumed' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'MainChatMigrated' AND project_id = ?
               )
               ORDER BY seq ASC`,
            ).all(projectId, projectId, projectId, projectId)
          : this.prepareRead(
              `SELECT project_id, event_type, payload_json FROM (
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopPaused' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'AutonomousLoopResumed' AND project_id = ?
                 UNION ALL
                 SELECT seq, project_id, event_type, payload_json FROM event_log
                 WHERE event_type = 'MainChatMigrated' AND project_id = ?
               )
               ORDER BY seq ASC`,
            ).all(projectId, projectId, projectId)
      ) as Array<{ project_id: string; event_type: string; payload_json: string }>;
    } else if (coordThreads.size > 0) {
      eventRows = this.prepareRead(
        `SELECT project_id, event_type, payload_json FROM (
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'TurnRequested'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopPaused'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopResumed'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'MainChatMigrated'
         )
         ORDER BY seq ASC`,
      ).all() as Array<{
        project_id: string;
        event_type: string;
        payload_json: string;
      }>;
    } else {
      eventRows = this.prepareRead(
        `SELECT project_id, event_type, payload_json FROM (
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopPaused'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'AutonomousLoopResumed'
           UNION ALL
           SELECT seq, project_id, event_type, payload_json FROM event_log
           WHERE event_type = 'MainChatMigrated'
         )
         ORDER BY seq ASC`,
      ).all() as Array<{ project_id: string; event_type: string; payload_json: string }>;
    }

    let singleCoordFastId: string | null = null;
    if (projectId !== undefined && coordThreads.size === 1) {
      for (const cid of coordThreads) {
        if (canFastSubstringMatchJson(cid)) {
          singleCoordFastId = cid;
        }
      }
    }

    // 旧メインも移行イベントに到達するまで管理役だった。移行前の自律回数を保持し、
    // その後の Chat への発話で Coordinator の回数をリセットしない。
    let activeCoordThreads: ReadonlySet<string> = coordThreads;
    let activeCoordProjects: ReadonlySet<string> | undefined = coordProjects;
    let migratedProjects: Set<string> | null = null;
    let migratedThreadIdsByIndex: Map<number, string> | null = null;
    for (let i = 0; i < eventRows.length; i += 1) {
      const row = eventRows[i] as { project_id: string; event_type: string; payload_json: string };
      if (row.event_type !== "MainChatMigrated") continue;
      const threadId = parseJsonRecord(row.payload_json)?.["threadId"];
      if (typeof threadId === "string") {
        if (activeCoordThreads === coordThreads) {
          activeCoordThreads = new Set(coordThreads);
        }
        (activeCoordThreads as Set<string>).add(threadId);
        if (!migratedProjects) {
          migratedProjects = new Set();
        }
        migratedProjects.add(row.project_id);
        if (!migratedThreadIdsByIndex) {
          migratedThreadIdsByIndex = new Map();
        }
        migratedThreadIdsByIndex.set(i, threadId);
        if (activeCoordProjects && !activeCoordProjects.has(row.project_id)) {
          if (activeCoordProjects === coordProjects) {
            activeCoordProjects = new Set(coordProjects);
          }
          (activeCoordProjects as Set<string>).add(row.project_id);
        }
      }
    }
    for (let i = 0; i < eventRows.length; i += 1) {
      const row = eventRows[i] as { project_id: string; event_type: string; payload_json: string };
      if (row.event_type === "MainChatMigrated") {
        const threadId = migratedThreadIdsByIndex?.get(i);
        if (threadId !== undefined && activeCoordThreads !== coordThreads) {
          (activeCoordThreads as Set<string>).delete(threadId);
        }
      } else if (row.event_type === "TurnRequested") {
        if (activeCoordProjects && !activeCoordProjects.has(row.project_id)) {
          continue;
        }
        const fastId = migratedProjects?.has(row.project_id)
          ? null
          : (singleCoordFastId ?? singleCoordByProject?.get(row.project_id) ?? null);
        if (
          fastId !== null &&
          !row.payload_json.includes(fastId) &&
          !row.payload_json.includes("triage:")
        ) {
          continue;
        }
        const parsed = parseJsonRecord(row.payload_json);
        if (!parsed) {
          continue;
        }
        const turn = parsed["turn"] as { threadId?: string; triggerKind?: string } | undefined;
        if (
          turn?.threadId &&
          (activeCoordThreads.has(turn.threadId) || turn.threadId === `triage:${row.project_id}`)
        ) {
          // 移行前の停止後に新しい発話・自律実行が始まった場合、古い停止を復元しない。
          if (
            turn.triggerKind === "user" ||
            turn.triggerKind === "inbox" ||
            turn.triggerKind === "subscription"
          ) {
            pausedByProject[row.project_id] = false;
          }
          if (turn.triggerKind === "user") {
            turnsByProject[row.project_id] = 0;
          } else if (turn.triggerKind === "inbox" || turn.triggerKind === "subscription") {
            turnsByProject[row.project_id] = (turnsByProject[row.project_id] ?? 0) + 1;
          }
        }
      } else if (row.event_type === "AutonomousLoopPaused") {
        const parsed = parseJsonRecord(row.payload_json);
        if (!parsed) {
          continue;
        }
        pausedByProject[row.project_id] = true;
        if (typeof parsed["consecutiveTurns"] === "number") {
          turnsByProject[row.project_id] = parsed["consecutiveTurns"];
        }
      } else if (row.event_type === "AutonomousLoopResumed") {
        const parsed = parseJsonRecord(row.payload_json);
        if (!parsed) {
          continue;
        }
        pausedByProject[row.project_id] = false;
        if (typeof parsed["consecutiveTurns"] === "number") {
          turnsByProject[row.project_id] = parsed["consecutiveTurns"];
        }
      }
    }

    // 移行前の停止イベントは履歴に残る。移行後に大きい上限を設定しても再停止させない。
    for (const [id, paused] of Object.entries(pausedByProject)) {
      if (
        paused &&
        this.prepareRead(
          "SELECT 1 FROM projects WHERE id = ? AND (max_autonomous_turns = 0 OR max_autonomous_turns > ?)",
        ).get(id, turnsByProject[id] ?? 0)
      ) {
        pausedByProject[id] = false;
      }
    }
    return { turnsByProject, pausedByProject };
  }

  readViolationsMap(projectId?: string): Record<string, CoordinatorViolation[]> {
    const rows = (
      projectId !== undefined
        ? this.prepareRead(
            `SELECT project_id, payload_json FROM event_log
             WHERE project_id = ? AND event_type = 'CoordinatorViolationRecorded'
             ORDER BY seq ASC`,
          ).all(projectId)
        : this.prepareRead(
            `SELECT project_id, payload_json FROM event_log
             WHERE event_type = 'CoordinatorViolationRecorded'
             ORDER BY seq ASC`,
          ).all()
    ) as Array<{ project_id: string; payload_json: string }>;

    const map: Record<string, CoordinatorViolation[]> = {};
    for (const row of rows) {
      const parsed = parseJsonRecord(row.payload_json) as {
        violation?: CoordinatorViolation;
      } | null;
      if (parsed?.violation) {
        const list = map[row.project_id] ?? [];
        list.push(parsed.violation);
        map[row.project_id] = list;
      }
    }
    return map;
  }

  readConflictsMap(projectId?: string): Record<string, ThreadConflictInfo[]> {
    // ConflictsUpdated replaces the entire conflict list for a thread, so scanning newest-first
    // lets us skip JSON.parse for every superseded historical event on already-seen threads.
    const rows = (
      projectId !== undefined
        ? this.prepareRead(
            `SELECT aggregate_id, payload_json FROM event_log
             WHERE project_id = ? AND event_type = 'ConflictsUpdated'
             ORDER BY seq DESC`,
          ).all(projectId)
        : this.prepareRead(
            `SELECT aggregate_id, payload_json FROM event_log
             WHERE event_type = 'ConflictsUpdated'
             ORDER BY seq DESC`,
          ).all()
    ) as Array<{ aggregate_id: string; payload_json: string }>;

    const map: Record<string, ThreadConflictInfo[]> = {};
    const seenAggregates = new Set<string>();
    for (const row of rows) {
      if (row.aggregate_id && seenAggregates.has(row.aggregate_id)) {
        continue;
      }
      const parsed = parseJsonRecord(row.payload_json) as {
        threadId?: string;
        conflicts?: ThreadConflictInfo[];
      } | null;
      if (parsed && typeof parsed.threadId === "string" && Array.isArray(parsed.conflicts)) {
        if (row.aggregate_id) {
          seenAggregates.add(row.aggregate_id);
        }
        if (!(parsed.threadId in map)) {
          map[parsed.threadId] = parsed.conflicts;
        }
      }
    }
    return map;
  }

  readPullRequestsMap(projectId?: string): Record<string, PullRequestInfo[]> {
    const rows = (
      projectId !== undefined
        ? this.prepareRead(
            `SELECT payload_json FROM event_log
             WHERE project_id = ? AND event_type IN ('PullRequestCreated','PullRequestMerged')
             ORDER BY seq ASC`,
          ).all(projectId)
        : this.prepareRead(
            `SELECT payload_json FROM event_log
             WHERE event_type IN ('PullRequestCreated','PullRequestMerged')
             ORDER BY seq ASC`,
          ).all()
    ) as Array<{ payload_json: string }>;

    if (rows.length === 0) {
      return {};
    }
    const byThread = new Map<string, Map<string, PullRequestInfo>>();
    for (const row of rows) {
      const parsed = parseJsonRecord(row.payload_json) as { pr?: PullRequestInfo } | null;
      const pr = parsed?.pr;
      if (pr && typeof pr.threadId === "string" && typeof pr.prUrl === "string") {
        let prMap = byThread.get(pr.threadId);
        if (!prMap) {
          prMap = new Map<string, PullRequestInfo>();
          byThread.set(pr.threadId, prMap);
        }
        prMap.delete(pr.prUrl);
        prMap.set(pr.prUrl, pr);
      }
    }
    const map: Record<string, PullRequestInfo[]> = {};
    for (const [threadId, prMap] of byThread) {
      map[threadId] = Array.from(prMap.values());
    }
    return map;
  }

  listArenas(projectId?: string): ArenaGroup[] {
    const rows = (
      projectId !== undefined
        ? this.prepareRead(`SELECT * FROM arenas WHERE project_id = ? ORDER BY created_at ASC`).all(
            projectId,
          )
        : this.prepareRead(`SELECT * FROM arenas ORDER BY created_at ASC`).all()
    ) as RawArenaRow[];
    return rows.map(mapArenaRow);
  }

  readEngineCircuits(): Partial<Record<EngineId, EngineCircuitStatus>> {
    const rows = this.prepareRead(`SELECT * FROM engine_circuits`).all() as RawEngineCircuitRow[];
    const out: Partial<Record<EngineId, EngineCircuitStatus>> = {};
    for (const row of rows) {
      const mapped = mapEngineCircuitRow(row);
      out[mapped.engine] = mapped;
    }
    return out;
  }

  recordTurnTokenUsage(entries: readonly TurnTokenUsageRecord[]): void {
    if (entries.length === 0) {
      return;
    }
    const stmt = this.writer.prepare(
      `INSERT OR REPLACE INTO turn_token_usage
         (turn_id, engine, model, input_tokens, output_tokens, cached_tokens, total_tokens, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const tx = this.writer.transaction((items: readonly TurnTokenUsageRecord[]) => {
      for (const item of items) {
        stmt.run(
          item.turnId,
          item.engine,
          item.model?.trim() ?? "",
          Math.max(0, Math.round(item.inputTokens)),
          Math.max(0, Math.round(item.outputTokens)),
          Math.max(0, Math.round(item.cachedTokens)),
          Math.max(0, Math.round(item.totalTokens)),
          item.recordedAt,
        );
      }
    });
    tx(entries);
  }

  queryEngineConsumptionSummary(nowMs: number): Record<EngineId, EngineConsumptionSummary> {
    const cutoff5h = nowMs - 5 * 60 * 60 * 1_000;
    const cutoff24h = nowMs - 24 * 60 * 60 * 1_000;
    const cutoff7d = nowMs - 7 * 24 * 60 * 60 * 1_000;

    const turnRows = this.prepareRead(
      `SELECT
         COALESCE(es.engine, th.preferred_engine) AS engine,
         COALESCE(
           (SELECT u.model FROM turn_token_usage u
            WHERE u.turn_id = t.id AND u.model <> ''
            ORDER BY u.total_tokens DESC LIMIT 1),
           es.model,
           th.preferred_model,
           ''
         ) AS model,
         SUM(CASE WHEN t.started_at >= ? THEN 1 ELSE 0 END) AS turns_5h,
         SUM(CASE WHEN t.started_at >= ? THEN 1 ELSE 0 END) AS turns_24h,
         COUNT(*) AS turns_7d
       FROM turns t
       LEFT JOIN engine_sessions es ON es.id = t.engine_session_id
       LEFT JOIN threads th ON th.id = t.thread_id
       WHERE t.started_at >= ?
         AND t.status IN ('completed', 'failed', 'interrupted', 'streaming', 'dispatched')
       GROUP BY
         COALESCE(es.engine, th.preferred_engine),
         COALESCE(
           (SELECT u.model FROM turn_token_usage u
            WHERE u.turn_id = t.id AND u.model <> ''
            ORDER BY u.total_tokens DESC LIMIT 1),
           es.model,
           th.preferred_model,
           ''
         )`,
    ).all(cutoff5h, cutoff24h, cutoff7d) as Array<{
      engine: string;
      model: string;
      turns_5h: number;
      turns_24h: number;
      turns_7d: number;
    }>;

    const tokenRows = this.prepareRead(
      `SELECT
         engine,
         model,
         SUM(CASE WHEN recorded_at >= ? THEN total_tokens ELSE 0 END) AS tokens_24h,
         SUM(total_tokens) AS tokens_7d
       FROM turn_token_usage
       WHERE recorded_at >= ?
       GROUP BY engine, model`,
    ).all(cutoff24h, cutoff7d) as Array<{
      engine: string;
      model: string;
      tokens_24h: number;
      tokens_7d: number;
    }>;

    type MutableModelAcc = {
      model: string | null;
      turnsLast5h: number;
      turnsLast24h: number;
      turnsLast7d: number;
      totalTokensLast24h: number | null;
      totalTokensLast7d: number | null;
    };
    const byEngine = new Map<EngineId, Map<string, MutableModelAcc>>();
    const enginesList: readonly EngineId[] = ["claude", "codex", "antigravity", "grok"];
    for (const eng of enginesList) {
      byEngine.set(eng, new Map());
    }

    const getOrCreate = (engine: EngineId, rawModel: string): MutableModelAcc => {
      const normalized = rawModel.trim();
      let map = byEngine.get(engine);
      if (!map) {
        map = new Map();
        byEngine.set(engine, map);
      }
      let acc = map.get(normalized);
      if (!acc) {
        acc = {
          model: normalized.length > 0 ? normalized : null,
          turnsLast5h: 0,
          turnsLast24h: 0,
          turnsLast7d: 0,
          totalTokensLast24h: null,
          totalTokensLast7d: null,
        };
        map.set(normalized, acc);
      }
      return acc;
    };

    for (const row of turnRows) {
      if (!byEngine.has(row.engine as EngineId)) continue;
      const acc = getOrCreate(row.engine as EngineId, row.model ?? "");
      acc.turnsLast5h += row.turns_5h ?? 0;
      acc.turnsLast24h += row.turns_24h ?? 0;
      acc.turnsLast7d += row.turns_7d ?? 0;
    }

    for (const row of tokenRows) {
      if (!byEngine.has(row.engine as EngineId)) continue;
      const acc = getOrCreate(row.engine as EngineId, row.model ?? "");
      if (row.tokens_24h > 0) {
        acc.totalTokensLast24h = (acc.totalTokensLast24h ?? 0) + row.tokens_24h;
      }
      if (row.tokens_7d > 0) {
        acc.totalTokensLast7d = (acc.totalTokensLast7d ?? 0) + row.tokens_7d;
      }
    }

    const result = {} as Record<EngineId, EngineConsumptionSummary>;
    for (const eng of enginesList) {
      const models = Array.from(byEngine.get(eng)?.values() ?? []).sort(
        (a, b) =>
          b.turnsLast24h - a.turnsLast24h ||
          b.turnsLast7d - a.turnsLast7d ||
          (b.totalTokensLast7d ?? 0) - (a.totalTokensLast7d ?? 0) ||
          (a.model ?? "").localeCompare(b.model ?? ""),
      );
      let turnsLast5h = 0;
      let turnsLast24h = 0;
      let turnsLast7d = 0;
      let totalTokensLast24h: number | null = null;
      let totalTokensLast7d: number | null = null;
      for (const m of models) {
        turnsLast5h += m.turnsLast5h;
        turnsLast24h += m.turnsLast24h;
        turnsLast7d += m.turnsLast7d;
        if (m.totalTokensLast24h !== null) {
          totalTokensLast24h = (totalTokensLast24h ?? 0) + m.totalTokensLast24h;
        }
        if (m.totalTokensLast7d !== null) {
          totalTokensLast7d = (totalTokensLast7d ?? 0) + m.totalTokensLast7d;
        }
      }
      const byModel: ModelConsumptionRow[] = models.map((m) => ({
        model: m.model,
        turnsLast5h: m.turnsLast5h,
        turnsLast24h: m.turnsLast24h,
        turnsLast7d: m.turnsLast7d,
        totalTokensLast24h: m.totalTokensLast24h,
        totalTokensLast7d: m.totalTokensLast7d,
      }));
      result[eng] = {
        turnsLast5h,
        turnsLast24h,
        turnsLast7d,
        totalTokensLast24h,
        totalTokensLast7d,
        byModel,
      };
    }
    return result;
  }

  listFailoverSuggestions(projectId?: string): FailoverSuggestion[] {
    const rows = (
      projectId !== undefined
        ? this.prepareRead(
            `SELECT * FROM failover_suggestions WHERE project_id = ? ORDER BY created_at ASC`,
          ).all(projectId)
        : this.prepareRead(`SELECT * FROM failover_suggestions ORDER BY created_at ASC`).all()
    ) as RawFailoverSuggestionRow[];
    return rows.map(mapFailoverSuggestionRow);
  }

  listBtwChips(threadId?: string): BtwChipItem[] {
    const rows = (
      threadId !== undefined
        ? this.prepareRead(`SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal ASC`).all(
            threadId,
          )
        : this.prepareRead(`SELECT * FROM btw_chips ORDER BY ordinal ASC`).all()
    ) as RawBtwChipRow[];
    return rows.map(mapBtwChipRow);
  }

  upsertPendingWorkerLaunch(row: PendingWorkerLaunchRow): void {
    this.prepareWrite(
      `INSERT OR REPLACE INTO pending_worker_launches
         (worker_thread_id, project_id, task_id, prompt, base_branch, base_remote_ref, from_commit,
          reason, permission_id, btw_meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.workerThreadId,
      row.projectId,
      row.taskId,
      row.prompt,
      row.baseBranch,
      row.baseRemoteRef ?? null,
      row.fromCommit,
      row.reason,
      row.permissionId,
      row.btwMetaJson,
      row.createdAt,
    );
  }

  deletePendingWorkerLaunch(workerThreadId: string): void {
    this.prepareWrite(`DELETE FROM pending_worker_launches WHERE worker_thread_id = ?`).run(
      workerThreadId,
    );
  }

  listPendingWorkerLaunches(): PendingWorkerLaunchRow[] {
    const rows = this.prepareRead(
      `SELECT * FROM pending_worker_launches ORDER BY created_at ASC`,
    ).all() as RawPendingWorkerLaunchRow[];
    return rows.map((row) => ({
      workerThreadId: row.worker_thread_id,
      projectId: row.project_id,
      taskId: row.task_id,
      prompt: row.prompt,
      baseBranch: row.base_branch,
      ...(row.base_remote_ref ? { baseRemoteRef: row.base_remote_ref } : {}),
      fromCommit: row.from_commit,
      reason: row.reason,
      permissionId: row.permission_id,
      btwMetaJson: row.btw_meta_json,
      createdAt: row.created_at,
    }));
  }

  listInflightVerificationRuns(): VerificationRun[] {
    const rows = this.prepareRead(
      `SELECT *
       FROM verification_runs
       WHERE status IN ('queued', 'awaiting_approval', 'running')
       ORDER BY started_at ASC`,
    ).all() as RawVerificationRunRow[];
    return rows.map(mapVerificationRunRow);
  }

  listPendingPermissionDecisions(): Decision[] {
    const rows = this.prepareRead(
      `SELECT *
       FROM decisions
       WHERE kind = 'permission' AND status = 'pending'
       ORDER BY created_at ASC`,
    ).all() as RawDecisionRow[];
    return rows.map(mapDecisionRow);
  }

  listPendingElicitationDecisions(): Decision[] {
    const rows = this.prepareRead(
      `SELECT *
       FROM decisions
       WHERE kind = 'question' AND reason = 'elicitation' AND status = 'pending'
       ORDER BY created_at ASC`,
    ).all() as RawDecisionRow[];
    return rows.map(mapDecisionRow);
  }

  getDecision(id: string): Decision | null {
    const row = this.prepareRead(`SELECT * FROM decisions WHERE id = ?`).get(id) as
      | RawDecisionRow
      | undefined;
    return row ? mapDecisionRow(row) : null;
  }

  listDecisions(
    filter?:
      | string
      | null
      | {
          readonly projectId?: string | null;
          readonly threadId?: string;
          readonly status?: DecisionStatus;
          readonly kind?: DecisionKind;
        },
  ): Decision[] {
    const opts =
      filter === undefined
        ? {}
        : typeof filter === "string" || filter === null
          ? { projectId: filter === CHAT_SCOPE ? null : filter }
          : filter;

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (opts.projectId !== undefined) {
      if (opts.projectId === null || opts.projectId === CHAT_SCOPE) {
        clauses.push(`project_id IS NULL`);
      } else {
        clauses.push(`project_id = ?`);
        params.push(opts.projectId);
      }
    }
    if (opts.threadId !== undefined) {
      clauses.push(`thread_id = ?`);
      params.push(opts.threadId);
    }
    if (opts.status !== undefined) {
      clauses.push(`status = ?`);
      params.push(opts.status);
    }
    if (opts.kind !== undefined) {
      clauses.push(`kind = ?`);
      params.push(opts.kind);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.prepareRead(`SELECT * FROM decisions ${where} ORDER BY created_at ASC`).all(
      ...params,
    ) as RawDecisionRow[];
    return rows.map(mapDecisionRow);
  }

  getVerificationRun(id: string): VerificationRun | null {
    const row = this.prepareRead(`SELECT * FROM verification_runs WHERE id = ?`).get(id) as
      | RawVerificationRunRow
      | undefined;
    return row ? mapVerificationRunRow(row) : null;
  }

  listVerificationRuns(
    filter?:
      | string
      | {
          readonly projectId?: string;
          readonly repoId?: string;
          readonly threadId?: string;
          readonly status?: VerificationRunStatus;
        },
  ): VerificationRun[] {
    const opts =
      filter === undefined ? {} : typeof filter === "string" ? { projectId: filter } : filter;

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.projectId !== undefined) {
      clauses.push(`project_id = ?`);
      params.push(opts.projectId);
    }
    if (opts.repoId !== undefined) {
      clauses.push(`repo_id = ?`);
      params.push(opts.repoId);
    }
    if (opts.threadId !== undefined) {
      clauses.push(`thread_id = ?`);
      params.push(opts.threadId);
    }
    if (opts.status !== undefined) {
      clauses.push(`status = ?`);
      params.push(opts.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.prepareRead(
      `SELECT * FROM verification_runs ${where} ORDER BY started_at ASC`,
    ).all(...params) as RawVerificationRunRow[];
    return rows.map(mapVerificationRunRow);
  }

  getRepositoryVerificationSpec(repoId: string): RepositoryVerificationSpec | null {
    const row = this.prepareRead(
      `SELECT * FROM repository_verification_specs WHERE repo_id = ?`,
    ).get(repoId) as RawRepositoryVerificationSpecRow | undefined;
    return row ? mapVerificationSpecRow(row) : null;
  }

  listRepositoryVerificationSpecs(projectId?: string): RepositoryVerificationSpec[] {
    const rows = (
      projectId
        ? this.prepareRead(
            `SELECT * FROM repository_verification_specs WHERE project_id = ? ORDER BY updated_at ASC`,
          ).all(projectId)
        : this.prepareRead(
            `SELECT * FROM repository_verification_specs ORDER BY updated_at ASC`,
          ).all()
    ) as RawRepositoryVerificationSpecRow[];
    return rows.map(mapVerificationSpecRow);
  }

  listReviewVerdicts(projectId?: string): ReviewVerdict[] {
    const rows = (
      projectId
        ? this.prepareRead(
            `SELECT * FROM review_verdicts WHERE project_id = ? ORDER BY created_at ASC`,
          ).all(projectId)
        : this.prepareRead(`SELECT * FROM review_verdicts ORDER BY created_at ASC`).all()
    ) as RawReviewVerdictRow[];
    return rows.map(mapReviewVerdictRow);
  }

  getExecutionPlan(id: string): ExecutionPlan | null {
    const row = this.prepareRead(`SELECT * FROM execution_plans WHERE id = ?`).get(id) as
      | RawExecutionPlanRow
      | undefined;
    return row ? mapExecutionPlanRow(row) : null;
  }

  listExecutionPlans(projectId?: string): ExecutionPlan[] {
    const rows = (
      projectId
        ? this.prepareRead(
            `SELECT * FROM execution_plans WHERE project_id = ? ORDER BY created_at ASC`,
          ).all(projectId)
        : this.prepareRead(`SELECT * FROM execution_plans ORDER BY created_at ASC`).all()
    ) as RawExecutionPlanRow[];
    return rows.map(mapExecutionPlanRow);
  }

  listExecutionPlanNodes(planId?: string): ExecutionPlanNode[] {
    const rows = (
      planId
        ? this.prepareRead(
            `SELECT * FROM execution_plan_nodes WHERE plan_id = ? ORDER BY rowid ASC`,
          ).all(planId)
        : this.prepareRead(`SELECT * FROM execution_plan_nodes ORDER BY rowid ASC`).all()
    ) as RawExecutionPlanNodeRow[];
    return rows.map(mapExecutionPlanNodeRow);
  }

  listRoutingOutcomes(projectId?: string): RoutingOutcome[] {
    const rows = (
      projectId
        ? this.prepareRead(
            `SELECT * FROM routing_outcomes WHERE project_id = ? ORDER BY recorded_at ASC`,
          ).all(projectId)
        : this.prepareRead(`SELECT * FROM routing_outcomes ORDER BY recorded_at ASC`).all()
    ) as RawRoutingOutcomeRow[];
    return rows.map(mapRoutingOutcomeRow);
  }

  getIntegrationTrain(id: string): IntegrationTrain | null {
    const row = this.prepareRead(`SELECT * FROM integration_trains WHERE id = ?`).get(id) as
      | RawIntegrationTrainRow
      | undefined;
    return row ? mapIntegrationTrainRow(row) : null;
  }

  listIntegrationTrains(
    filter?:
      | string
      | {
          readonly projectId?: string;
          readonly repoId?: string;
          readonly planId?: string;
          readonly status?: IntegrationTrainStatus;
        },
  ): IntegrationTrain[] {
    const opts =
      filter === undefined ? {} : typeof filter === "string" ? { projectId: filter } : filter;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.projectId !== undefined) {
      clauses.push(`project_id = ?`);
      params.push(opts.projectId);
    }
    if (opts.repoId !== undefined) {
      clauses.push(`repo_id = ?`);
      params.push(opts.repoId);
    }
    if (opts.planId !== undefined) {
      clauses.push(`plan_id = ?`);
      params.push(opts.planId);
    }
    if (opts.status !== undefined) {
      clauses.push(`status = ?`);
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.prepareRead(
      `SELECT * FROM integration_trains ${where} ORDER BY created_at ASC`,
    ).all(...params) as RawIntegrationTrainRow[];
    return rows.map(mapIntegrationTrainRow);
  }

  listInflightIntegrationTrains(): IntegrationTrain[] {
    const rows = this.prepareRead(
      `SELECT * FROM integration_trains WHERE status IN ('queued', 'running') ORDER BY created_at ASC`,
    ).all() as RawIntegrationTrainRow[];
    return rows.map(mapIntegrationTrainRow);
  }

  getWorkspaceVerificationRun(id: string): WorkspaceVerificationRun | null {
    const row = this.prepareRead(`SELECT * FROM workspace_verification_runs WHERE id = ?`).get(
      id,
    ) as RawWorkspaceVerificationRunRow | undefined;
    return row ? mapWorkspaceVerificationRunRow(row) : null;
  }

  listWorkspaceVerificationRuns(
    filter?:
      | string
      | {
          readonly projectId?: string;
          readonly threadId?: string;
          readonly status?: WorkspaceVerificationStatus;
        },
  ): WorkspaceVerificationRun[] {
    const opts =
      filter === undefined ? {} : typeof filter === "string" ? { projectId: filter } : filter;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.projectId !== undefined) {
      clauses.push(`project_id = ?`);
      params.push(opts.projectId);
    }
    if (opts.threadId !== undefined) {
      clauses.push(`thread_id = ?`);
      params.push(opts.threadId);
    }
    if (opts.status !== undefined) {
      clauses.push(`status = ?`);
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.prepareRead(
      `SELECT * FROM workspace_verification_runs ${where} ORDER BY started_at ASC`,
    ).all(...params) as RawWorkspaceVerificationRunRow[];
    return rows.map(mapWorkspaceVerificationRunRow);
  }

  listInflightWorkspaceVerificationRuns(): WorkspaceVerificationRun[] {
    const rows = this.prepareRead(
      `SELECT * FROM workspace_verification_runs
       WHERE status IN ('queued', 'awaiting_approval', 'running')
       ORDER BY started_at ASC`,
    ).all() as RawWorkspaceVerificationRunRow[];
    return rows.map(mapWorkspaceVerificationRunRow);
  }

  listMediaArtifactsForSnapshot(projectId: string): MediaArtifact[] {
    const whereClause =
      projectId === CHAT_SCOPE
        ? `th.project_id IS NULL AND th.library_status = 'active'`
        : projectId === ""
          ? `th.library_status = 'active' AND (th.project_id IS NULL OR p.library_status = 'active')`
          : `th.project_id = ? AND th.library_status = 'active'`;

    const sql = `
      SELECT *
      FROM (
        SELECT ma.*,
               ROW_NUMBER() OVER (
                 PARTITION BY CASE
                   WHEN ma.source_kind = 'turn' THEN 'turn:' || ma.thread_id
                   ELSE ma.source_kind || ':' || ma.source_id
                 END
                 ORDER BY ma.created_at DESC, ma.id DESC
               ) AS rn
        FROM media_artifacts ma
        INNER JOIN threads th ON th.id = ma.thread_id
        LEFT JOIN projects p ON p.id = th.project_id
        WHERE ${whereClause}
      )
      WHERE rn <= ?
      ORDER BY created_at ASC, id ASC`;

    const stmt = this.prepareRead(sql);
    const rows = (
      projectId && projectId !== CHAT_SCOPE
        ? stmt.all(projectId, MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE)
        : stmt.all(MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE)
    ) as RawMediaArtifactRow[];
    return rows.map(mapMediaArtifactRow);
  }

  listMediaArtifactsByThread(
    threadId: string,
    beforeCreatedAt?: number,
    limit = MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  ): MediaArtifact[] {
    const cappedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = (
      beforeCreatedAt !== undefined
        ? this.prepareRead(
            `SELECT * FROM media_artifacts
             WHERE thread_id = ? AND created_at < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          ).all(threadId, beforeCreatedAt, cappedLimit)
        : this.prepareRead(
            `SELECT * FROM media_artifacts
             WHERE thread_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          ).all(threadId, cappedLimit)
    ) as RawMediaArtifactRow[];
    return rows.map(mapMediaArtifactRow);
  }

  findAvailableProjectMedia(projectId: string, name: string): MediaArtifact | null {
    const row = this.prepareRead(
      `SELECT ma.* FROM media_artifacts ma
       INNER JOIN threads th ON th.id = ma.thread_id AND th.project_id = ma.project_id
       INNER JOIN projects p ON p.id = ma.project_id
       WHERE ma.project_id = ? AND ma.availability = 'available' AND p.library_status = 'active'
         AND (th.library_status = 'active' OR (th.library_status = 'archived' AND th.role = 'worker'))
         AND (ma.relative_path = ? OR substr(ma.relative_path, -length(?) - 1) = '/' || ? OR ma.label = ?)
       ORDER BY ma.created_at DESC, ma.id DESC LIMIT 1`,
    ).get(projectId, name, name, name, name) as RawMediaArtifactRow | undefined;
    return row ? mapMediaArtifactRow(row) : null;
  }

  getMediaArtifactById(id: string): MediaArtifact | null {
    const row = this.prepareRead(`SELECT * FROM media_artifacts WHERE id = ?`).get(id) as
      | RawMediaArtifactRow
      | undefined;
    return row ? mapMediaArtifactRow(row) : null;
  }

  countAvailableRefsBySha256(sha256: string): number {
    const row = this.prepareRead(
      `SELECT COUNT(*) AS cnt FROM media_artifacts WHERE sha256 = ? AND availability = 'available'`,
    ).get(sha256) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listEvictableMediaArtifacts(): MediaArtifact[] {
    const rows = this.prepareRead(
      `SELECT * FROM media_artifacts
       WHERE availability = 'available'
       ORDER BY CASE kind WHEN 'video' THEN 0 WHEN 'audio' THEN 1 ELSE 2 END, created_at ASC, id ASC`,
    ).all() as RawMediaArtifactRow[];
    return rows.map(mapMediaArtifactRow);
  }

  listAllAvailableMediaSha256s(): string[] {
    const rows = this.prepareRead(
      `SELECT DISTINCT sha256 FROM media_artifacts WHERE availability = 'available' ORDER BY sha256 ASC`,
    ).all() as Array<{ sha256: string }>;
    return rows.map((row) => row.sha256);
  }

  /**
   * Runs a non-blocking SQLite WAL checkpoint (`PASSIVE` or `TRUNCATE`) and optionally
   * shrinks idle page-cache memory on both writer and reader connections.
   */
  checkpointWal(
    mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE",
    options?: { readonly shrinkMemory?: boolean },
  ): WalCheckpointResult | null {
    if (this.closed || this.dbPath === ":memory:" || this.writer.inTransaction) {
      return null;
    }
    this.writer.pragma("busy_timeout = 0");
    try {
      const rows = this.writer.pragma(`wal_checkpoint(${mode})`) as Array<{
        busy: number;
        log: number;
        checkpointed: number;
      }>;
      const row = rows[0];
      if (options?.shrinkMemory !== false) {
        this.writer.pragma("shrink_memory");
        if (this.hasDedicatedReader) {
          this.reader.pragma("shrink_memory");
        }
      }
      return row
        ? {
            busy: Number(row.busy ?? 0),
            log: Number(row.log ?? 0),
            checkpointed: Number(row.checkpointed ?? 0),
          }
        : null;
    } finally {
      this.writer.pragma("busy_timeout = 5000");
    }
  }

  /**
   * Prunes old unreferenced rows from `blobs` across all 5 referencing tables
   * (`turns`, `tool_calls`, `verification_runs`, `workspace_verification_runs`, `arenas`).
   */
  pruneOrphanedBlobs(options?: {
    readonly olderThanMs?: number;
    readonly now?: number;
    readonly limit?: number;
  }): number {
    if (this.closed || this.writer.inTransaction) {
      return 0;
    }
    const now = options?.now ?? Date.now();
    const olderThanMs = Math.max(0, options?.olderThanMs ?? DEFAULT_BLOB_ORPHAN_GRACE_MS);
    const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT));
    const cutoff = now - olderThanMs;
    const res = this.prepareWrite(PRUNE_ORPHANED_BLOBS_SQL).run(cutoff, limit);
    return res.changes;
  }

  /**
   * Prunes aged `command_receipts` older than `olderThanMs` while preserving at least
   * the `keepRecent` most recent receipts for idempotent retry safety.
   */
  pruneOldCommandReceipts(options?: {
    readonly olderThanMs?: number;
    readonly keepRecent?: number;
    readonly now?: number;
    readonly limit?: number;
  }): number {
    if (this.closed || this.writer.inTransaction) {
      return 0;
    }
    const now = options?.now ?? Date.now();
    const olderThanMs = Math.max(0, options?.olderThanMs ?? DEFAULT_COMMAND_RECEIPT_MAX_AGE_MS);
    const keepRecent = Math.max(
      0,
      Math.floor(options?.keepRecent ?? DEFAULT_COMMAND_RECEIPT_KEEP_RECENT),
    );
    const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT));
    const cutoff = now - olderThanMs;
    const res = this.prepareWrite(
      `DELETE FROM command_receipts
       WHERE rowid IN (
         SELECT rowid
         FROM command_receipts
         WHERE created_at < ?
           AND rowid NOT IN (
             SELECT rowid
             FROM command_receipts
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?
       )`,
    ).run(cutoff, keepRecent, limit);
    return res.changes;
  }

  /**
   * Prunes aged terminal `outbox` rows (`done`, `failed`, `abandoned`) without ever
   * touching `pending` or `processing` rows or `event_log`.
   */
  pruneCompletedOutbox(options?: {
    readonly olderThanMs?: number;
    readonly now?: number;
    readonly limit?: number;
  }): number {
    if (this.closed || this.writer.inTransaction) {
      return 0;
    }
    const now = options?.now ?? Date.now();
    const olderThanMs = Math.max(0, options?.olderThanMs ?? DEFAULT_OUTBOX_COMPLETED_MAX_AGE_MS);
    const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT));
    const cutoff = now - olderThanMs;
    const res = this.prepareWrite(
      `DELETE FROM outbox
       WHERE rowid IN (
         SELECT rowid
         FROM outbox
         WHERE status IN ('done', 'failed', 'abandoned')
           AND updated_at < ?
         ORDER BY updated_at ASC, rowid ASC
         LIMIT ?
       )`,
    ).run(cutoff, limit);
    return res.changes;
  }

  expireAgedToolOutputBlobs(now: number, limit = 500): number {
    if (this.closed || this.writer.inTransaction) return 0;
    const trashCutoff = now - TRASH_RETENTION_MS;
    return this.prepareWrite(EXPIRE_TOOL_OUTPUTS_SQL).run(
      now - 7 * 86_400_000,
      trashCutoff,
      trashCutoff,
      trashCutoff,
      Math.max(1, Math.min(500, limit)),
    ).changes;
  }

  /**
   * Runs bounded idle maintenance: prunes aged orphaned blobs, aged command receipts,
   * and aged terminal outbox rows, then executes a non-blocking WAL truncate checkpoint
   * and shrinks idle SQLite page-cache memory.
   */
  runPeriodicMaintenance(options?: MainDbMaintenanceOptions): MainDbMaintenanceResult {
    if (this.closed || this.writer.inTransaction) {
      return { prunedBlobs: 0, prunedReceipts: 0, prunedOutbox: 0, walCheckpoint: null };
    }
    const now = options?.now ?? Date.now();
    const batchLimit = options?.batchLimit ?? DEFAULT_MAINTENANCE_BATCH_LIMIT;
    this.prepareWrite(`UPDATE engine_sessions SET status='closed' WHERE rowid IN (
      SELECT s.rowid FROM engine_sessions s JOIN threads t ON t.id=s.thread_id
      WHERE s.status='active' AND t.status='archived'
      AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id=t.id AND status IN ('requested','dispatched','streaming'))
      LIMIT 500)`).run();
    this.expireAgedToolOutputBlobs(now, batchLimit);
    const prunedBlobs = this.pruneOrphanedBlobs({
      now,
      ...(options?.blobMaxAgeMs !== undefined ? { olderThanMs: options.blobMaxAgeMs } : {}),
      limit: Math.min(128, batchLimit),
    });
    if (
      this.writer.pragma("auto_vacuum", { simple: true }) === 2 &&
      !this.prepareWrite(
        "SELECT 1 FROM turns WHERE status IN ('requested','dispatched','streaming') LIMIT 1",
      ).get()
    )
      this.writer.pragma("incremental_vacuum(128)");
    const prunedReceipts = this.pruneOldCommandReceipts({
      now,
      ...(options?.receiptMaxAgeMs !== undefined ? { olderThanMs: options.receiptMaxAgeMs } : {}),
      ...(options?.receiptKeepRecent !== undefined
        ? { keepRecent: options.receiptKeepRecent }
        : {}),
      limit: batchLimit,
    });
    const prunedOutbox = this.pruneCompletedOutbox({
      now,
      ...(options?.outboxMaxAgeMs !== undefined ? { olderThanMs: options.outboxMaxAgeMs } : {}),
      limit: batchLimit,
    });
    const walCheckpoint = this.checkpointWal("TRUNCATE", { shrinkMemory: true });
    return { prunedBlobs, prunedReceipts, prunedOutbox, walCheckpoint };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readerStmts.clear();
    this.writerStmts.clear();
    this.engineSessionSyncStmts.clear();
    this.deviceTokenActiveCache.clear();
    if (this.hasDedicatedReader) {
      this.reader.close();
    }
    this.writer.close();
  }
}
