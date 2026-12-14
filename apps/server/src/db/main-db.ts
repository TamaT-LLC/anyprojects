import { createHash } from "node:crypto";
import type {
  ArenaGroup,
  ArenaStatus,
  BtwChipItem,
  CircuitBreakerState,
  CoordinatorInboxItem,
  CoordinatorViolation,
  EngineCircuitStatus,
  EngineId,
  EngineSessionStatus,
  FailoverSuggestion,
  FailoverSuggestionStatus,
  IdempotencyClass,
  InboxItemKind,
  InboxItemStatus,
  LibraryItem,
  LibraryState,
  MessageItem,
  ModelFamily,
  OutboxEffectType,
  OutboxStatus,
  Permission,
  Project,
  ProjectRepository,
  ProjectThreadSummary,
  PullRequestInfo,
  RoutingPreset,
  SafeModeState,
  SharedContextAuthorRole,
  SharedContextDoc,
  SharedContextDocName,
  SharedContextEntry,
  SharedContextEntryDocName,
  SharedContextProposal,
  SharedContextProposalStatus,
  SharedContextProposalTargetDoc,
  SharedContextSection,
  SharedContextState,
  SubscriptionRecord,
  TaskItem,
  TaskStatus,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ThreadWorktreeInfo,
  TimelineItem,
  ToolCallItem,
  TrustLevel,
  Turn,
  WorkerRoutingMetadata,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { CHAT_SCOPE, isHidden, isTrashExpired } from "@anyprojects/contracts";
import Database from "better-sqlite3";
import {
  MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS,
  type OrchestratorState,
  type PendingFailoverHandover,
  recordSubscriptionDedupeKey,
  type SubscriptionDedupeState,
} from "../orchestrator/state-machine.js";
import type { DeviceTokenRow } from "../remote/pairing.js";
import {
  mapDeviceTokenRow,
  mapPermissionPhase5Fields,
  mapSubscriptionRow,
  type RawDeviceTokenRow,
  type RawSubscriptionDedupeRow,
  type RawSubscriptionRow,
} from "./phase5-rows.js";
import { LIBRARY_COLUMNS, MAIN_DB_SCHEMA_SQL } from "./schema.js";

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

export interface SharedContextEntryRow {
  readonly id: string;
  readonly docName: string;
  readonly title: string;
  readonly body: string;
  readonly versionAdded: number;
}

export interface SharedContextPromptSummary {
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

const VISIBLE_THREAD = `library_status = 'active' AND (project_id IS NULL OR project_id IN
  (SELECT id FROM projects WHERE library_status = 'active'))`;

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
  created_at: number;
  updated_at: number;
}

interface RawRepoRow {
  id: string;
  project_id: string;
  root_path: string;
  checkout_identity: string | null;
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
  read_only?: number;
  requires_worktree: number;
  requires_detached_worktree?: number;
  routing_json?: string | null;
  used_families_json?: string | null;
  remind_at: number | null;
  remind_note?: string | null;
  finish_summary: string | null;
  finish_next_steps: string | null;
  latest_checkpoint_summary: string | null;
  latest_checkpoint_ref: string | null;
  conflict_thread_ids_json: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface RawTurnRow {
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
}

interface RawMessageRow {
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
  output_blob_sha256: string | null;
  ordinal: number;
  created_at: number;
}

interface RawPermissionRow {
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

interface RawArenaRow {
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

function mapProject(row: RawProjectRow): Project {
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRepo(row: RawRepoRow): ProjectRepository {
  return {
    id: row.id,
    projectId: row.project_id,
    rootPath: row.root_path,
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
  try {
    const parsed: unknown = JSON.parse(row.conflict_thread_ids_json);
    if (Array.isArray(parsed)) {
      conflictThreadIds = parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    conflictThreadIds = [];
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
    ...(row.read_only !== undefined && row.read_only !== 0 ? { readOnly: true } : {}),
    ...(row.requires_worktree ? { requiresWorktree: true } : {}),
    ...(row.requires_detached_worktree !== undefined && row.requires_detached_worktree !== 0
      ? { requiresDetachedWorktree: true }
      : {}),
    ...(routing !== null ? { routing } : {}),
    ...(usedFamilies !== null ? { usedFamilies } : {}),
    remindAt: row.remind_at,
    ...(row.remind_note !== undefined ? { remindNote: row.remind_note } : {}),
    finishSummary: row.finish_summary,
    finishNextSteps: row.finish_next_steps,
    latestCheckpointSummary: row.latest_checkpoint_summary,
    latestCheckpointRef: row.latest_checkpoint_ref,
    conflictThreadIds,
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
    errorKind: row.error_kind,
    errorDetail: row.error_detail,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

function mapMessage(row: RawMessageRow): MessageItem {
  return {
    kind: "message",
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    role: row.role,
    status: row.status,
    text: row.text,
    ordinal: row.ordinal,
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
          out.push({ sectionId: sectionId || heading || "section", heading, body });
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
    ...(row.repo_id ? { repoId: row.repo_id } : {}),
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
  return {
    engine: row.engine,
    state: row.state,
    consecutiveQuotaErrors: row.consecutive_quota_errors,
    openedAt: row.opened_at,
    cooldownUntil: row.cooldown_until,
    lastError: row.last_error,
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
  };
}

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  columnDef: string,
): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
    return true;
  }
  return false;
}

export class MainDb {
  readonly writer: Database.Database;
  readonly reader: Database.Database;
  readonly hasDedicatedReader: boolean;
  readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.writer = new Database(dbPath);
    if (dbPath !== ":memory:") {
      this.writer.pragma("journal_mode = WAL");
    }
    this.writer.pragma("synchronous = NORMAL");
    this.writer.pragma("foreign_keys = ON");
    this.writer.pragma("busy_timeout = 5000");
    this.writer.exec(MAIN_DB_SCHEMA_SQL);
    this.writer.transaction(() => {
      for (const table of ["projects", "threads"]) {
        for (const [column, type] of Object.entries(LIBRARY_COLUMNS))
          ensureColumn(this.writer, table, column, type);
      }
      ensureColumn(this.writer, "project_repositories", "attached", "INTEGER NOT NULL DEFAULT 1");
      ensureColumn(this.writer, "project_repositories", "checkout_identity", "TEXT");
      // 旧 Worker だけを一度移行する。以降の NULL は明示的な Git なしの指定。
      if (
        ensureColumn(this.writer, "threads", "repo_id", "TEXT REFERENCES project_repositories(id)")
      ) {
        this.writer.exec(`UPDATE threads SET repo_id = COALESCE(
          (SELECT tw.repo_id FROM thread_worktrees tw JOIN project_repositories r ON tw.repo_id = r.id
           WHERE tw.thread_id = threads.id AND r.project_id = threads.project_id
           ORDER BY r.is_primary DESC, r.id LIMIT 1),
          (SELECT id FROM project_repositories WHERE project_id = threads.project_id AND is_primary = 1 LIMIT 1)
        ) WHERE role = 'worker'`);
      }
      if (ensureColumn(this.writer, "threads", "requires_worktree", "INTEGER NOT NULL DEFAULT 0")) {
        this.writer.exec(`UPDATE threads SET requires_worktree = 1
          WHERE role = 'worker' AND repo_id IS NOT NULL AND (
            id IN (SELECT thread_id FROM thread_worktrees)
            OR id IN (SELECT json_extract(payload_json, '$.threadId') FROM outbox WHERE effect_type = 'CREATE_WORKTREE')
            OR id IN (SELECT worker_thread_id FROM pending_worker_launches WHERE reason = 'untrusted_approval')
          )`);
      }
      if (
        ensureColumn(this.writer, "arenas", "repo_id", "TEXT REFERENCES project_repositories(id)")
      ) {
        this.writer.exec(`UPDATE arenas SET repo_id = (SELECT repo_id FROM threads
          WHERE project_id = arenas.project_id AND arena_group_id = arenas.id AND repo_id IS NOT NULL
          ORDER BY id LIMIT 1)`);
      }
    })();
    ensureColumn(this.writer, "threads", "read_only", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(
      this.writer,
      "threads",
      "requires_detached_worktree",
      "INTEGER NOT NULL DEFAULT 0",
    );
    ensureColumn(this.writer, "threads", "remind_note", "TEXT");
    ensureColumn(this.writer, "arenas", "dedup_key", "TEXT");
    ensureColumn(this.writer, "arenas", "context_snapshot_sha256", "TEXT");
    ensureColumn(this.writer, "thread_worktrees", "base_remote_ref", "TEXT");
    ensureColumn(this.writer, "pending_worker_launches", "base_remote_ref", "TEXT");
    ensureColumn(
      this.writer,
      "failover_suggestions",
      "trust_level",
      "TEXT CHECK (trust_level IN ('trusted', 'untrusted'))",
    );
    ensureColumn(this.writer, "turns", "ordinal", "INTEGER");
    ensureColumn(this.writer, "projects", "routing_preset", "TEXT NOT NULL DEFAULT 'balanced'");
    ensureColumn(
      this.writer,
      "projects",
      "require_independent_review",
      "INTEGER NOT NULL DEFAULT 1",
    );
    ensureColumn(this.writer, "threads", "routing_json", "TEXT");
    ensureColumn(this.writer, "threads", "used_families_json", "TEXT");
    ensureColumn(this.writer, "engine_sessions", "model", "TEXT");
    // Phase 5: untrusted approval metadata, subscription columns, persisted inbox summaries.
    ensureColumn(
      this.writer,
      "permissions",
      "trust_level",
      "TEXT CHECK (trust_level IN ('trusted', 'untrusted'))",
    );
    ensureColumn(this.writer, "permissions", "origin", "TEXT");
    ensureColumn(this.writer, "permissions", "subscription_id", "TEXT");
    ensureColumn(this.writer, "coordinator_inbox", "summary", "TEXT");
    ensureColumn(this.writer, "subscriptions", "name", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(
      this.writer,
      "subscriptions",
      "trust_level",
      "TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('trusted', 'untrusted'))",
    );
    ensureColumn(this.writer, "subscriptions", "last_triggered_at", "INTEGER");
    ensureColumn(this.writer, "subscriptions", "last_error", "TEXT");
    ensureColumn(
      this.writer,
      "subscriptions",
      "dedupe_accepted_count",
      "INTEGER NOT NULL DEFAULT 0",
    );
    ensureColumn(this.writer, "subscriptions", "created_at", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(
      this.writer,
      "subscription_trigger_dedupe",
      "event_seq",
      "INTEGER NOT NULL DEFAULT 0",
    );

    if (dbPath !== ":memory:") {
      this.reader = new Database(dbPath, { readonly: true, fileMustExist: true });
      this.reader.pragma("busy_timeout = 5000");
      this.reader.pragma("query_only = ON");
      this.hasDedicatedReader = true;
    } else {
      this.reader = this.writer;
      this.hasDedicatedReader = false;
    }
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
    const row = this.reader
      .prepare(`SELECT command_type, result_seq FROM command_receipts WHERE command_id = ?`)
      .get(commandId) as { command_type: string; result_seq: number } | undefined;
    if (!row) {
      return null;
    }
    let targetKey: string | null = null;
    if (row.command_type === "FinalizeArenaAdoption") {
      const evRow = this.reader
        .prepare(
          `SELECT project_id, aggregate_id, payload_json
           FROM event_log
           WHERE command_id = ? AND event_type = 'ArenaWinnerAdopted'
           LIMIT 1`,
        )
        .get(commandId) as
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
      const evRow = this.reader
        .prepare(
          `SELECT project_id, aggregate_id, payload_json
           FROM event_log
           WHERE command_id = ? AND event_type = 'ArenaDiscarded'
           LIMIT 1`,
        )
        .get(commandId) as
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
    }
    return { commandType: row.command_type, resultSeq: row.result_seq, targetKey };
  }

  readLatestSeq(projectId?: string): number {
    if (projectId !== undefined) {
      const row = this.reader
        .prepare(
          `SELECT COALESCE(MAX(seq), 0) AS max_seq
           FROM event_log
           WHERE project_id = ? OR event_type = 'EngineCircuitUpdated'`,
        )
        .get(projectId) as { max_seq: number } | undefined;
      return row?.max_seq ?? 0;
    }
    const row = this.reader
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log`)
      .get() as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  readLatestSeqBefore(projectId: string, beforeSeq: number): number {
    const row = this.reader
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS max_seq
         FROM event_log
         WHERE seq < ? AND (project_id = ? OR event_type = 'EngineCircuitUpdated')`,
      )
      .get(beforeSeq, projectId) as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  readCircuitEventSeqsInRange(afterSeq: number, upToSeq: number): number[] {
    const rows = this.reader
      .prepare(
        `SELECT seq FROM event_log
         WHERE event_type = 'EngineCircuitUpdated' AND seq > ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(afterSeq, upToSeq) as Array<{ seq: number }>;
    return rows.map((r) => r.seq);
  }

  resolveThreadCheckpointAtSeq(
    projectId: string,
    threadId: string,
    maxSeq: number,
    repoId?: string,
  ): string | null {
    const rows = this.reader
      .prepare(
        `SELECT repo_id, event_type, payload_json
         FROM event_log
         WHERE project_id = ? AND seq <= ?
           AND event_type IN ('ProjectCreated', 'RepositoryAttached', 'PrimaryRepositoryChanged', 'RepositoryDetached',
             'ThreadCreated', 'WorktreeCreated', 'TurnDispatched', 'TurnCompleted', 'TurnFailed')
         ORDER BY seq ASC`,
      )
      .all(projectId, maxSeq) as Array<{
      repo_id: string | null;
      event_type: string;
      payload_json: string;
    }>;

    // v1 の repo_id 未設定イベントには、その時点の既定を使う。
    let primaryRepoId: string | null = null;
    let activeRepoId: string | null = null;
    let latestTurnCheckpoint: string | null = null;
    let latestWorktreeBaseCommit: string | null = null;

    for (const row of rows) {
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      if (row.event_type === "ProjectCreated") {
        primaryRepoId = row.repo_id;
        continue;
      }
      if (
        row.event_type === "RepositoryAttached" ||
        row.event_type === "RepositoryDetached" ||
        row.event_type === "PrimaryRepositoryChanged"
      ) {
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
    const rows = this.reader
      .prepare(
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
      )
      .all(projectId, afterSeq) as Array<{ aggregate_id: string; payload_json: string }>;
    for (const row of rows) {
      if (row.aggregate_id === threadId) {
        return true;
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
    const rows = this.reader
      .prepare(
        `SELECT seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id,
                event_type, event_version, command_id, payload_json, created_at
         FROM event_log
         WHERE ${projectId === null ? "" : "project_id = ? AND "}seq > ?
         ORDER BY seq ASC`,
      )
      .all(...(projectId === null ? [afterSeq] : [projectId, afterSeq])) as RawEventRow[];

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
    const row = this.reader.prepare(`SELECT text FROM messages WHERE id = ?`).get(messageId) as
      | { text: string }
      | undefined;
    return row ? row.text : null;
  }

  readOrchestratorState(): OrchestratorState {
    const projects: Record<string, Project> = {};
    for (const row of this.reader.prepare(`SELECT * FROM projects`).all() as RawProjectRow[]) {
      const p = mapProject(row);
      projects[p.id] = p;
    }

    const repositories: Record<string, ProjectRepository> = {};
    const detachedRepositories: Record<string, ProjectRepository> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM project_repositories`)
      .all() as RawRepoRow[]) {
      const r = mapRepo(row);
      (row.attached ? repositories : detachedRepositories)[r.id] = r;
    }

    const threads: Record<string, Thread> = {};
    const nextOrdinalByThread: Record<string, number> = {};
    for (const row of this.reader.prepare(`SELECT * FROM threads`).all() as RawThreadRow[]) {
      const t = mapThread(row);
      threads[t.id] = t;
      nextOrdinalByThread[t.id] = 0;
    }

    const turns: Record<string, Turn> = {};
    for (const row of this.reader.prepare(`SELECT * FROM turns`).all() as RawTurnRow[]) {
      const turn = mapTurn(row);
      turns[turn.id] = turn;
    }

    const messages: Record<string, MessageItem> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM messages ORDER BY ordinal ASC`)
      .all() as RawMessageRow[]) {
      const m = mapMessage(row);
      messages[m.id] = m;
      const cur = nextOrdinalByThread[m.threadId] ?? 0;
      nextOrdinalByThread[m.threadId] = Math.max(cur, row.ordinal + 1);
    }

    const toolCalls: Record<string, ToolCallItem> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM tool_calls ORDER BY ordinal ASC`)
      .all() as RawToolCallRow[]) {
      const tc = mapToolCall(row);
      toolCalls[tc.id] = tc;
      const cur = nextOrdinalByThread[tc.threadId] ?? 0;
      nextOrdinalByThread[tc.threadId] = Math.max(cur, row.ordinal + 1);
    }

    const permissions: Record<string, Permission> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM permissions`)
      .all() as RawPermissionRow[]) {
      const perm = mapPermission(row);
      permissions[perm.id] = perm;
    }

    const worktrees: Record<string, ThreadWorktreeInfo> = {};
    for (const wt of this.listThreadWorktrees()) {
      if (!(wt.threadId in worktrees)) {
        worktrees[wt.threadId] = wt;
      }
    }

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

    const sharedContextByProject: Record<string, SharedContextState> = {};
    for (const pid of Object.keys(projects)) {
      sharedContextByProject[pid] = this.readSharedContext(pid);
    }

    const inboxItems: Record<string, CoordinatorInboxItem> = {};
    for (const item of this.listAllInboxItems()) {
      const th = threads[item.threadId];
      inboxItems[item.id] = th ? { ...item, projectId: th.projectId } : item;
    }

    const autonomous = this.readAutonomousStateMap();
    for (const pid of Object.keys(projects)) {
      if (!(pid in autonomous.turnsByProject)) {
        autonomous.turnsByProject[pid] = 0;
      }
      if (!(pid in autonomous.pausedByProject)) {
        autonomous.pausedByProject[pid] = false;
      }
    }

    const violations = this.readViolationsMap();

    const btwChips: Record<string, BtwChipItem> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM btw_chips ORDER BY ordinal ASC`)
      .all() as RawBtwChipRow[]) {
      const chip = mapBtwChipRow(row);
      btwChips[chip.id] = chip;
      const cur = nextOrdinalByThread[chip.threadId] ?? 0;
      nextOrdinalByThread[chip.threadId] = Math.max(cur, row.ordinal + 1);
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

    const activeTurnsByThread = new Map<string, Set<string>>();
    const activeTurnTrustByThread = new Map<string, TrustLevel>();
    const pendingHandoverByThread: Record<string, PendingFailoverHandover> = {};
    const handoverHistoryRows = this.reader
      .prepare(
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
      )
      .all() as Array<{ event_type: string; payload_json: string }>;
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
              (parsed["clearPendingHandover"] === true || parsed["reason"] === "cancelled_by_user")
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

    return {
      projects,
      repositories,
      detachedRepositories,
      threads,
      turns,
      messages,
      toolCalls,
      permissions,
      worktrees,
      conflicts,
      prs,
      nextOrdinalByThread,
      tasks,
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
    };
  }

  /** 親が非表示なら、チャットごとの状態と期限を保ったまま親だけを一覧に出す。 */
  readSidebar(now = Date.now()) {
    const projects: Record<string, Project> = {};
    const libraryItems: LibraryItem[] = [];
    const hiddenProjects = new Set<string>();
    for (const row of this.reader
      .prepare("SELECT * FROM projects ORDER BY created_at ASC")
      .all() as RawProjectRow[]) {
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
    for (const row of this.reader
      .prepare(
        "SELECT id, project_id, title, library_status, library_changed_at, library_version FROM threads WHERE role = 'chat' AND library_status <> 'active'",
      )
      .all() as Pick<RawThreadRow, "id" | "project_id" | "title" | keyof LibraryRow>[]) {
      const { library } = libraryFields(row);
      const projectId = row.project_id ?? CHAT_SCOPE;
      if (!library || hiddenProjects.has(projectId) || isTrashExpired(library, now)) continue;
      libraryItems.push({
        target: { kind: "chat", threadId: row.id },
        projectId,
        name: row.title,
        library,
      });
    }
    libraryItems.sort((a, b) => b.library.changedAt - a.library.changedAt);
    return { projects, libraryItems, threadSummaries: this.readAllThreadSummaries() };
  }

  /**
   * Builds a self-contained WorkspaceProjectionSnapshot on the read-only connection,
   * synchronously merging any in-memory live streaming text in the same event loop tick.
   */
  readWorkspaceSnapshot(
    projectId: string,
    liveInflightText?: ReadonlyMap<string, string>,
    safeMode?: SafeModeState,
  ): { readonly seq: number; readonly state: WorkspaceProjectionSnapshot } {
    const { projects, libraryItems, threadSummaries } = this.readSidebar();
    if (
      projectId &&
      projectId !== CHAT_SCOPE &&
      !Object.hasOwn(projects, projectId) &&
      this.reader.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)
    )
      projectId = CHAT_SCOPE;
    const seq = this.readLatestSeq(projectId);

    const repositories: Record<string, ProjectRepository> = {};
    const repoRows = (
      projectId
        ? this.reader
            .prepare(`SELECT * FROM project_repositories WHERE attached = 1 AND project_id = ?`)
            .all(projectId)
        : this.reader
            .prepare(
              `SELECT * FROM project_repositories WHERE attached = 1 AND project_id IN (SELECT id FROM projects WHERE library_status = 'active')`,
            )
            .all()
    ) as RawRepoRow[];
    for (const row of repoRows) {
      const r = mapRepo(row);
      repositories[r.id] = r;
    }

    const threads: Record<string, Thread> = {};
    const threadRows = (
      projectId
        ? this.reader
            .prepare(
              `SELECT * FROM threads WHERE project_id IS ? AND library_status = 'active' ORDER BY created_at ASC`,
            )
            .all(projectId === CHAT_SCOPE ? null : projectId)
        : this.reader
            .prepare(`SELECT * FROM threads WHERE ${VISIBLE_THREAD} ORDER BY created_at ASC`)
            .all()
    ) as RawThreadRow[];
    for (const row of threadRows) {
      const t = mapThread(row);
      threads[t.id] = t;
    }

    const threadIds = Object.keys(threads);
    const turns: Record<string, Turn> = {};
    const permissions: Record<string, Permission> = {};
    const items: Record<string, TimelineItem> = {};
    const timelineEntries: Record<string, Array<{ id: string; ordinal: number }>> = {};

    for (const tid of threadIds) {
      timelineEntries[tid] = [];
    }

    if (threadIds.length > 0) {
      const placeholders = threadIds.map(() => "?").join(", ");

      for (const row of this.reader
        .prepare(`SELECT * FROM turns WHERE thread_id IN (${placeholders}) ORDER BY started_at ASC`)
        .all(...threadIds) as RawTurnRow[]) {
        const turn = mapTurn(row);
        turns[turn.id] = turn;
      }

      for (const row of this.reader
        .prepare(
          `SELECT * FROM permissions WHERE thread_id IN (${placeholders}) ORDER BY created_at ASC`,
        )
        .all(...threadIds) as RawPermissionRow[]) {
        const perm = mapPermission(row);
        permissions[perm.id] = perm;
      }

      for (const row of this.reader
        .prepare(`SELECT * FROM messages WHERE thread_id IN (${placeholders}) ORDER BY ordinal ASC`)
        .all(...threadIds) as RawMessageRow[]) {
        const mapped = mapMessage(row);
        const liveText =
          mapped.status === "streaming" ? liveInflightText?.get(mapped.id) : undefined;
        const merged: MessageItem = liveText !== undefined ? { ...mapped, text: liveText } : mapped;
        items[merged.id] = merged;
        timelineEntries[merged.threadId]?.push({
          id: merged.id,
          ordinal: row.ordinal,
        });
      }

      for (const row of this.reader
        .prepare(
          `SELECT * FROM tool_calls WHERE thread_id IN (${placeholders}) ORDER BY ordinal ASC`,
        )
        .all(...threadIds) as RawToolCallRow[]) {
        const mapped = mapToolCall(row);
        items[mapped.id] = mapped;
        timelineEntries[mapped.threadId]?.push({
          id: mapped.id,
          ordinal: row.ordinal,
        });
      }

      for (const row of this.reader
        .prepare(
          `SELECT * FROM btw_chips WHERE thread_id IN (${placeholders}) ORDER BY ordinal ASC`,
        )
        .all(...threadIds) as RawBtwChipRow[]) {
        const mapped = mapBtwChipRow(row);
        items[mapped.id] = mapped;
        timelineEntries[mapped.threadId]?.push({
          id: mapped.id,
          ordinal: row.ordinal,
        });
      }
    }

    const timeline: Record<string, string[]> = {};
    for (const [tid, entries] of Object.entries(timelineEntries)) {
      entries.sort((a, b) => a.ordinal - b.ordinal);
      timeline[tid] = entries.map((e) => e.id);
    }

    const worktrees: Record<string, ThreadWorktreeInfo> = {};
    if (threadIds.length > 0) {
      const threadIdSet = new Set(threadIds);
      for (const wt of this.listThreadWorktrees()) {
        if (threadIdSet.has(wt.threadId) && !(wt.threadId in worktrees)) {
          worktrees[wt.threadId] = wt;
        }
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

    const tasks: Record<string, TaskItem> = {};
    for (const task of this.listTasks(projectId || undefined)) {
      tasks[task.id] = task;
    }

    const sharedContext = projectId
      ? this.readSharedContext(projectId)
      : { docs: {}, entries: [], proposals: [], overallVersion: 0 };

    const primaryCoord = Object.values(threads).find((t) => t.role === "coordinator");
    const inboxPendingCount = primaryCoord ? this.countPendingInboxItems(primaryCoord.id) : 0;

    const autonomous = this.readAutonomousStateMap(projectId || undefined);
    const autonomousPaused = projectId ? (autonomous.pausedByProject[projectId] ?? false) : false;
    const autonomousTurnsSinceUser = projectId ? (autonomous.turnsByProject[projectId] ?? 0) : 0;

    const arenas: Record<string, ArenaGroup> = {};
    for (const arena of this.listArenas(projectId || undefined)) {
      arenas[arena.id] = arena;
    }

    const engineCircuits = this.readEngineCircuits();

    const failoverSuggestions: Record<string, FailoverSuggestion> = {};
    for (const suggestion of this.listFailoverSuggestions(projectId || undefined)) {
      failoverSuggestions[suggestion.id] = suggestion;
    }

    const state: WorkspaceProjectionSnapshot = {
      projectId,
      libraryItems,
      projects,
      repositories,
      threads,
      threadSummaries,
      turns,
      permissions,
      timeline,
      items,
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
      subscriptions: this.readSubscriptionsMap(projectId || undefined),
      ...(safeMode !== undefined ? { safeMode } : {}),
    };

    return { seq, state };
  }

  private mapRawThreadSummaries(
    rows: readonly RawThreadRow[],
    pendingCounts: ReadonlyMap<string, number>,
    worktreeBranches: ReadonlyMap<string, string | null>,
  ): ProjectThreadSummary[] {
    const out: ProjectThreadSummary[] = [];
    for (const row of rows) {
      const mapped = mapThread(row);
      const branch = worktreeBranches.get(mapped.id) ?? null;
      out.push({
        ...libraryFields(row),
        id: mapped.id,
        projectId: mapped.projectId,
        role: mapped.role,
        origin: mapped.origin,
        title: mapped.title,
        preferredEngine: mapped.preferredEngine,
        status: mapped.status,
        ...(mapped.readOnly ? { readOnly: true } : {}),
        remindAt: mapped.remindAt,
        worktreeBranch: branch,
        pendingPermissionCount: pendingCounts.get(mapped.id) ?? 0,
        conflictCount: mapped.conflictThreadIds.length,
        updatedAt: mapped.updatedAt,
      });
    }
    return out;
  }

  readAllThreadSummaries(): Record<string, ProjectThreadSummary> {
    const threadRows = this.reader
      .prepare(`SELECT * FROM threads WHERE ${VISIBLE_THREAD} ORDER BY created_at ASC`)
      .all() as RawThreadRow[];
    const permRows = this.reader
      .prepare(
        `SELECT thread_id, COUNT(*) AS cnt FROM permissions WHERE status = 'pending' GROUP BY thread_id`,
      )
      .all() as Array<{ thread_id: string; cnt: number }>;
    const wtRows = this.reader
      .prepare(
        `SELECT tw.thread_id, tw.branch_name
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         ORDER BY tw.thread_id ASC, COALESCE(pr.is_primary, 0) DESC, tw.repo_id ASC`,
      )
      .all() as Array<{ thread_id: string; branch_name: string | null }>;
    const pendingCounts = new Map<string, number>();
    for (const row of permRows) {
      pendingCounts.set(row.thread_id, row.cnt);
    }
    const worktreeBranches = new Map<string, string | null>();
    for (const row of wtRows) {
      if (!worktreeBranches.has(row.thread_id)) {
        worktreeBranches.set(
          row.thread_id,
          row.branch_name && row.branch_name.length > 0 ? row.branch_name : null,
        );
      }
    }
    const out: Record<string, ProjectThreadSummary> = {};
    for (const summary of this.mapRawThreadSummaries(threadRows, pendingCounts, worktreeBranches)) {
      out[summary.id] = summary;
    }
    return out;
  }

  readThreadSummariesByIds(threadIds: readonly string[]): ProjectThreadSummary[] {
    const uniqueIds = Array.from(new Set(threadIds.filter((id) => id.length > 0)));
    if (uniqueIds.length === 0) {
      return [];
    }
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const threadRows = this.reader
      .prepare(
        `SELECT * FROM threads WHERE id IN (${placeholders}) AND ${VISIBLE_THREAD} ORDER BY created_at ASC`,
      )
      .all(...uniqueIds) as RawThreadRow[];
    const permRows = this.reader
      .prepare(
        `SELECT thread_id, COUNT(*) AS cnt FROM permissions WHERE thread_id IN (${placeholders}) AND status = 'pending' GROUP BY thread_id`,
      )
      .all(...uniqueIds) as Array<{ thread_id: string; cnt: number }>;
    const wtRows = this.reader
      .prepare(
        `SELECT tw.thread_id, tw.branch_name
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         WHERE tw.thread_id IN (${placeholders})
         ORDER BY tw.thread_id ASC, COALESCE(pr.is_primary, 0) DESC, tw.repo_id ASC`,
      )
      .all(...uniqueIds) as Array<{ thread_id: string; branch_name: string | null }>;
    const pendingCounts = new Map<string, number>();
    for (const row of permRows) {
      pendingCounts.set(row.thread_id, row.cnt);
    }
    const worktreeBranches = new Map<string, string | null>();
    for (const row of wtRows) {
      if (!worktreeBranches.has(row.thread_id)) {
        worktreeBranches.set(
          row.thread_id,
          row.branch_name && row.branch_name.length > 0 ? row.branch_name : null,
        );
      }
    }
    return this.mapRawThreadSummaries(threadRows, pendingCounts, worktreeBranches);
  }

  putBlob(
    content: Buffer | string,
    mimeType: string,
    now = Date.now(),
  ): { readonly sha256: string; readonly byteLength: number } {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const sha256 = createHash("sha256").update(buf).digest("hex");
    this.writer
      .prepare(
        `INSERT OR IGNORE INTO blobs (sha256, byte_length, mime_type, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sha256, buf.byteLength, mimeType, buf, now);
    return { sha256, byteLength: buf.byteLength };
  }

  getBlob(sha256: string): BlobRecord | null {
    const row = this.reader
      .prepare(
        `SELECT sha256, byte_length, mime_type, content, created_at FROM blobs WHERE sha256 = ?`,
      )
      .get(sha256) as RawBlobRow | undefined;
    if (!row) {
      return null;
    }
    return {
      sha256: row.sha256,
      byteLength: row.byte_length,
      mimeType: row.mime_type,
      content: Buffer.from(row.content),
      createdAt: row.created_at,
    };
  }

  listInflightTurns(): InflightTurnRecord[] {
    const rows = this.reader
      .prepare(
        `SELECT turns.*, threads.project_id AS _project_id
         FROM turns
         INNER JOIN threads ON threads.id = turns.thread_id
         WHERE turns.status IN ('requested', 'dispatched', 'streaming')
         ORDER BY turns.started_at ASC`,
      )
      .all() as Array<RawTurnRow & { _project_id: string | null }>;
    return rows.map((row) => ({
      turn: mapTurn(row),
      projectId: row._project_id ?? CHAT_SCOPE,
    }));
  }

  listPendingPermissions(): PendingPermissionRecord[] {
    const rows = this.reader
      .prepare(
        `SELECT permissions.*, threads.project_id AS _project_id
         FROM permissions
         INNER JOIN threads ON threads.id = permissions.thread_id
         WHERE permissions.status = 'pending'
         ORDER BY permissions.created_at ASC`,
      )
      .all() as Array<RawPermissionRow & { _project_id: string | null }>;
    return rows.map((row) => ({
      permission: mapPermission(row),
      projectId: row._project_id ?? CHAT_SCOPE,
    }));
  }

  hasPendingProjectWork(projectId: string): boolean {
    return !!this.reader
      .prepare(`SELECT 1 FROM pending_worker_launches WHERE project_id = ?
      UNION ALL SELECT 1 FROM outbox WHERE project_id = ? AND status IN ('pending','processing')
        AND effect_type IN ('CREATE_WORKTREE','REMOVE_WORKTREE','RUN_MERGE_TREE') LIMIT 1`)
      .get(projectId, projectId);
  }

  hasPendingWorktreeChange(projectId: string, repoId: string): boolean {
    return Boolean(
      this.reader
        .prepare(
          `SELECT 1 FROM outbox
       WHERE project_id = ? AND effect_type IN ('CREATE_WORKTREE', 'REMOVE_WORKTREE')
         AND status IN ('pending', 'processing') AND json_extract(payload_json,'$.repoId') = ?
       LIMIT 1`,
        )
        .get(projectId, repoId),
    );
  }

  listResumableIdempotentOutbox(): OutboxRow[] {
    const rows = this.reader
      .prepare(
        `SELECT * FROM outbox
         WHERE idempotency_class = 'idempotent'
           AND status IN ('pending', 'processing')
         ORDER BY created_seq ASC`,
      )
      .all() as RawOutboxRow[];
    return rows.map(mapOutbox);
  }

  listAllOutbox(): OutboxRow[] {
    const rows = this.reader
      .prepare(`SELECT * FROM outbox ORDER BY created_seq ASC`)
      .all() as RawOutboxRow[];
    return rows.map(mapOutbox);
  }

  abandonProcessingAtMostOnceOutbox(reason: string, now = Date.now()): number {
    const res = this.writer
      .prepare(
        `UPDATE outbox
         SET status = 'abandoned', last_error = ?, updated_at = ?
         WHERE idempotency_class = 'at-most-once'
           AND status IN ('pending', 'processing')`,
      )
      .run(reason, now);
    return res.changes;
  }

  updateOutboxStatus(
    id: string,
    status: OutboxStatus,
    lastError: string | null = null,
    now = Date.now(),
  ): void {
    this.writer
      .prepare(
        `UPDATE outbox
         SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(status, lastError, now, id);
  }

  updateOutboxPayloadAndStatus(
    id: string,
    payloadJson: string,
    status: OutboxStatus,
    lastError: string | null = null,
    now = Date.now(),
  ): void {
    this.writer
      .prepare(
        `UPDATE outbox
         SET payload_json = ?, status = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(payloadJson, status, lastError, now, id);
  }

  listProcesses(): ProcessRow[] {
    const rows = this.reader
      .prepare(`SELECT * FROM processes ORDER BY recorded_at ASC`)
      .all() as RawProcessRow[];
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
    this.writer
      .prepare(
        `INSERT OR REPLACE INTO processes (pid, pgid, start_time, thread_id, engine, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(entry.pid, entry.pgid, entry.startTime, entry.threadId, entry.engine, entry.recordedAt);
  }

  deleteProcess(pid: number): void {
    this.writer.prepare(`DELETE FROM processes WHERE pid = ?`).run(pid);
  }

  listRepositories(projectId?: string): ProjectRepository[] {
    if (projectId) {
      const rows = this.writer
        .prepare(`SELECT * FROM project_repositories WHERE attached = 1 AND project_id = ?`)
        .all(projectId) as RawRepoRow[];
      return rows.map(mapRepo);
    }
    const rows = this.reader
      .prepare(`SELECT * FROM project_repositories WHERE attached = 1`)
      .all() as RawRepoRow[];
    return rows.map(mapRepo);
  }

  listThreadWorktrees(): ThreadWorktreeRow[] {
    const rows = this.reader
      .prepare(
        `SELECT tw.*
         FROM thread_worktrees tw
         LEFT JOIN project_repositories pr ON pr.id = tw.repo_id
         ORDER BY tw.thread_id ASC, COALESCE(pr.is_primary, 0) DESC, tw.repo_id ASC`,
      )
      .all() as RawWorktreeRow[];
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
    this.writer
      .prepare(
        `INSERT OR REPLACE INTO thread_worktrees
           (thread_id, repo_id, worktree_path, branch_name, base_branch, base_remote_ref, base_commit)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
        ? this.reader
            .prepare(`SELECT * FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`)
            .get(threadId, repoId)
        : this.reader
            .prepare(`SELECT * FROM thread_worktrees WHERE thread_id = ? LIMIT 1`)
            .get(threadId)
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
    this.writer
      .prepare(`DELETE FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`)
      .run(threadId, repoId);
  }

  getActiveEngineSession(threadId: string): EngineSessionRow | null {
    const row = this.reader
      .prepare(
        `SELECT * FROM engine_sessions
         WHERE thread_id = ? AND status = 'active'
         ORDER BY generation DESC
         LIMIT 1`,
      )
      .get(threadId) as RawEngineSessionRow | undefined;
    return row ? mapEngineSession(row) : null;
  }

  getLatestEngineSession(threadId: string): EngineSessionRow | null {
    const row = this.reader
      .prepare(
        `SELECT * FROM engine_sessions
         WHERE thread_id = ?
         ORDER BY generation DESC
         LIMIT 1`,
      )
      .get(threadId) as RawEngineSessionRow | undefined;
    return row ? mapEngineSession(row) : null;
  }

  listEngineSessions(threadId: string): EngineSessionRow[] {
    const rows = this.reader
      .prepare(
        `SELECT * FROM engine_sessions
         WHERE thread_id = ?
         ORDER BY generation ASC`,
      )
      .all(threadId) as RawEngineSessionRow[];
    return rows.map(mapEngineSession);
  }

  getNextEngineSessionGeneration(threadId: string): number {
    const row = this.reader
      .prepare(
        `SELECT COALESCE(MAX(generation), 0) AS max_gen FROM engine_sessions WHERE thread_id = ?`,
      )
      .get(threadId) as { max_gen: number } | undefined;
    return (row?.max_gen ?? 0) + 1;
  }

  createEngineSession(input: EngineSessionRow): EngineSessionRow {
    const model = input.model ?? null;
    this.writer
      .prepare(
        `INSERT INTO engine_sessions
           (id, thread_id, engine, model, acp_session_id, generation, synced_through_seq,
            contract_version_injected, context_version_injected, cli_version, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
    const res = this.writer
      .prepare(
        `UPDATE engine_sessions
         SET status = ?
         WHERE thread_id = ? AND status = 'active'`,
      )
      .run(nextStatus, threadId);
    return res.changes;
  }

  updateEngineSessionStatus(id: string, status: EngineSessionStatus): void {
    this.writer.prepare(`UPDATE engine_sessions SET status = ? WHERE id = ?`).run(status, id);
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
    const sets: string[] = [];
    const params: unknown[] = [];
    if (update.syncedThroughSeq !== undefined) {
      sets.push("synced_through_seq = ?");
      params.push(update.syncedThroughSeq);
    }
    if (update.contractVersionInjected !== undefined) {
      sets.push("contract_version_injected = ?");
      params.push(update.contractVersionInjected);
    }
    if (update.contextVersionInjected !== undefined) {
      sets.push("context_version_injected = ?");
      params.push(update.contextVersionInjected);
    }
    if (update.acpSessionId !== undefined) {
      sets.push("acp_session_id = ?");
      params.push(update.acpSessionId);
    }
    if (update.cliVersion !== undefined) {
      sets.push("cli_version = ?");
      params.push(update.cliVersion);
    }
    if (update.model !== undefined) {
      sets.push("model = ?");
      params.push(update.model);
    }
    if (sets.length === 0) {
      return;
    }
    params.push(id);
    this.writer
      .prepare(`UPDATE engine_sessions SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
  }

  countTurnsForEngineSession(engineSessionId: string): number {
    const row = this.reader
      .prepare(`SELECT COUNT(*) AS cnt FROM turns WHERE engine_session_id = ?`)
      .get(engineSessionId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  listMessagesForThread(threadId: string): MessageItem[] {
    const rows = this.reader
      .prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal ASC`)
      .all(threadId) as RawMessageRow[];
    return rows.map(mapMessage);
  }

  listToolCallsForThread(threadId: string): ToolCallItem[] {
    const rows = this.reader
      .prepare(`SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal ASC`)
      .all(threadId) as RawToolCallRow[];
    return rows.map(mapToolCall);
  }

  reconstructThreadHistoryUpToSeq(
    projectId: string,
    threadId: string,
    maxSeq: number,
  ): { readonly messages: MessageItem[]; readonly toolCalls: ToolCallItem[] } {
    const messagesById = new Map<string, { ordinal: number; item: MessageItem }>();
    const toolCallsById = new Map<string, { ordinal: number; item: ToolCallItem }>();
    const rows = this.reader
      .prepare(
        `SELECT event_type, payload_json, created_at
         FROM event_log
         WHERE project_id = ? AND seq <= ?
           AND event_type IN (
             'MessageStarted',
             'MessageCompleted',
             'MessageInterrupted',
             'ToolCallStarted',
             'ToolCallCompleted'
           )
         ORDER BY seq ASC`,
      )
      .all(projectId, maxSeq) as Array<{
      event_type: string;
      payload_json: string;
      created_at: number;
    }>;

    for (const row of rows) {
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
        case "MessageCompleted": {
          if (parsed["threadId"] !== threadId || typeof parsed["messageId"] !== "string") {
            break;
          }
          const entry = messagesById.get(parsed["messageId"]);
          if (entry) {
            entry.item = {
              ...entry.item,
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
        case "ToolCallStarted": {
          const item = parsed["item"] as ToolCallItem | undefined;
          const ordinal = typeof parsed["ordinal"] === "number" ? parsed["ordinal"] : 0;
          if (item && item.threadId === threadId) {
            toolCallsById.set(item.id, { ordinal, item });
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
              outputBlobSha256:
                typeof parsed["outputBlobSha256"] === "string" ||
                parsed["outputBlobSha256"] === null
                  ? parsed["outputBlobSha256"]
                  : entry.item.outputBlobSha256,
            };
          }
          break;
        }
      }
    }

    const messages = [...messagesById.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((entry) => ({ ...entry.item, ordinal: entry.ordinal }));
    const toolCalls = [...toolCallsById.values()]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((entry) => ({ ...entry.item, ordinal: entry.ordinal }));
    return { messages, toolCalls };
  }

  listTurnsForThread(threadId: string, fromMessageOrdinal = 0): Turn[] {
    const rows = (
      fromMessageOrdinal > 0
        ? this.reader
            .prepare(`SELECT * FROM turns WHERE thread_id=?
          AND id IN (SELECT turn_id FROM messages WHERE thread_id=? AND ordinal>=?)
          ORDER BY started_at ASC`)
            .all(threadId, threadId, fromMessageOrdinal)
        : this.reader
            .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC")
            .all(threadId)
    ) as RawTurnRow[];
    return rows.map(mapTurn);
  }

  listTasks(projectId?: string): TaskItem[] {
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(`SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC`)
            .all(projectId)
        : this.reader.prepare(`SELECT * FROM tasks ORDER BY created_at ASC`).all()
    ) as RawTaskRow[];
    return rows.map(mapTask);
  }

  getTask(taskId: string): TaskItem | null {
    const row = this.reader.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as
      | RawTaskRow
      | undefined;
    return row ? mapTask(row) : null;
  }

  readSharedContext(projectId: string): SharedContextState {
    const docRows = this.reader
      .prepare(`SELECT * FROM shared_context_docs WHERE project_id = ? ORDER BY doc_name ASC`)
      .all(projectId) as RawSharedContextDocRow[];

    const entryRows = this.reader
      .prepare(
        `SELECT * FROM shared_context_entries WHERE project_id = ? ORDER BY version_added ASC, created_at ASC`,
      )
      .all(projectId) as RawSharedContextEntryRow[];

    const proposalRows = this.reader
      .prepare(
        `SELECT * FROM shared_context_proposals WHERE project_id = ? ORDER BY created_at ASC`,
      )
      .all(projectId) as RawSharedContextProposalRow[];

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

    // Read exact latest overallVersion from event_log if present
    let eventOverallVersion = 0;
    const latestCtxEv = this.reader
      .prepare(
        `SELECT payload_json FROM event_log
         WHERE project_id = ?
           AND event_type IN ('SharedContextDocUpdated', 'SharedContextEntryAppended')
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(projectId) as { payload_json: string } | undefined;
    if (latestCtxEv) {
      const parsed = parseJsonRecord(latestCtxEv.payload_json) as {
        overallVersion?: unknown;
      } | null;
      if (
        parsed &&
        typeof parsed.overallVersion === "number" &&
        Number.isFinite(parsed.overallVersion)
      ) {
        eventOverallVersion = parsed.overallVersion;
      }
    }

    return {
      docs,
      entries,
      proposals,
      overallVersion: Math.max(fallbackVersion, eventOverallVersion),
    };
  }

  readSharedContextState(projectId: string): SharedContextPromptSummary {
    const full = this.readSharedContext(projectId);
    const parts: string[] = [];

    for (const docName of ["goal", "architecture"] as const) {
      const doc = full.docs[docName];
      if (doc && doc.sections.length > 0) {
        parts.push(`### ${docName}`);
        for (const sec of doc.sections) {
          if (sec.heading) {
            parts.push(`#### ${sec.heading}`);
          }
          if (sec.body) {
            parts.push(sec.body);
          }
        }
      }
    }

    const mappedEntries: SharedContextEntryRow[] = full.entries.map((e) => ({
      id: e.id,
      docName: e.docName,
      title: e.title,
      body: e.body,
      versionAdded: e.versionAdded,
    }));

    const recentDecisions = mappedEntries.filter((e) => e.docName === "decisions").slice(-10);
    if (recentDecisions.length > 0) {
      parts.push("### decisions");
      for (const dec of recentDecisions) {
        parts.push(`- ${dec.title}: ${dec.body}`);
      }
    }

    return {
      version: full.overallVersion,
      snapshotText: parts.length > 0 ? parts.join("\n") : null,
      entries: mappedEntries,
    };
  }

  readSharedContextDelta(projectId: string, sinceVersion: number): string | null {
    const entries = this.reader
      .prepare(
        `SELECT * FROM shared_context_entries
         WHERE project_id = ? AND version_added > ?
         ORDER BY version_added ASC, created_at ASC`,
      )
      .all(projectId, sinceVersion) as RawSharedContextEntryRow[];

    if (entries.length === 0) {
      return null;
    }

    return entries
      .map((e) => `- [${e.doc_name} v${e.version_added}] ${e.title}: ${e.body}`)
      .join("\n");
  }

  listAllInboxItems(): CoordinatorInboxItem[] {
    const rows = this.reader
      .prepare(`SELECT * FROM coordinator_inbox ORDER BY created_seq ASC`)
      .all() as RawInboxRow[];
    return rows.map((row) => mapInboxRow(row));
  }

  // ---------------------------------------------------------------------------
  // Phase 5: Subscriptions (projected by EventSink) and paired device tokens
  // (daemon-wide, written directly; only SHA-256 hashes are ever stored).
  // ---------------------------------------------------------------------------

  listSubscriptions(projectId?: string): SubscriptionRecord[] {
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(
              `SELECT * FROM subscriptions WHERE project_id = ? ORDER BY created_at ASC, id ASC`,
            )
            .all(projectId)
        : this.reader.prepare(`SELECT * FROM subscriptions ORDER BY created_at ASC, id ASC`).all()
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
    const row = this.reader
      .prepare(`SELECT * FROM subscriptions WHERE id = ?`)
      .get(subscriptionId) as RawSubscriptionRow | undefined;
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
    const rows = this.reader
      .prepare(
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
      )
      .all(MAX_SUBSCRIPTION_DEDUPE_GENERATION_KEYS * 2) as DedupeRowWithCount[];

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
    this.writer
      .prepare(
        `INSERT INTO device_tokens
           (id, device_name, scope, token_hash, token_prefix, created_at, expires_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.deviceName,
        row.scope,
        row.tokenHash,
        row.tokenPrefix,
        row.createdAt,
        row.expiresAt,
        row.lastUsedAt,
        row.revokedAt,
      );
  }

  getDeviceToken(id: string): DeviceTokenRow | null {
    const row = this.writer.prepare(`SELECT * FROM device_tokens WHERE id = ?`).get(id) as
      | RawDeviceTokenRow
      | undefined;
    return row ? mapDeviceTokenRow(row) : null;
  }

  /** Exact-match lookup by SHA-256 hex; callers re-verify with a timing-safe comparison. */
  findDeviceTokenByHash(tokenHash: string): DeviceTokenRow | null {
    const row = this.writer
      .prepare(`SELECT * FROM device_tokens WHERE token_hash = ?`)
      .get(tokenHash) as RawDeviceTokenRow | undefined;
    return row ? mapDeviceTokenRow(row) : null;
  }

  listDeviceTokens(): DeviceTokenRow[] {
    const rows = this.writer
      .prepare(`SELECT * FROM device_tokens ORDER BY created_at ASC, id ASC`)
      .all() as RawDeviceTokenRow[];
    return rows.map(mapDeviceTokenRow);
  }

  touchDeviceToken(id: string, lastUsedAt: number): void {
    this.writer
      .prepare(`UPDATE device_tokens SET last_used_at = ? WHERE id = ?`)
      .run(lastUsedAt, id);
  }

  revokeDeviceToken(id: string, revokedAt: number): void {
    this.writer
      .prepare(`UPDATE device_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?`)
      .run(revokedAt, id);
  }

  listInboxItems(threadId: string, status?: InboxItemStatus): CoordinatorInboxItem[] {
    const rows = (
      status !== undefined
        ? this.reader
            .prepare(
              `SELECT * FROM coordinator_inbox
               WHERE thread_id = ? AND status = ?
               ORDER BY created_seq ASC`,
            )
            .all(threadId, status)
        : this.reader
            .prepare(
              `SELECT * FROM coordinator_inbox
               WHERE thread_id = ?
               ORDER BY created_seq ASC`,
            )
            .all(threadId)
    ) as RawInboxRow[];
    return rows.map((row) => mapInboxRow(row));
  }

  countPendingInboxItems(threadId: string): number {
    const row = this.reader
      .prepare(
        `SELECT COUNT(*) AS cnt FROM coordinator_inbox WHERE thread_id = ? AND status = 'pending'`,
      )
      .get(threadId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  listPendingInboxLines(threadId: string): string[] {
    const rows = this.reader
      .prepare(
        `SELECT * FROM coordinator_inbox
         WHERE thread_id = ? AND status = 'pending'
         ORDER BY created_seq ASC`,
      )
      .all(threadId) as RawInboxRow[];
    return rows.map((row) => `- [${row.kind}] ref=${row.ref_id} (rev=${row.ref_rev})`);
  }

  readAutonomousStateMap(projectId?: string): {
    readonly turnsByProject: Record<string, number>;
    readonly pausedByProject: Record<string, boolean>;
  } {
    const turnsByProject: Record<string, number> = {};
    const pausedByProject: Record<string, boolean> = {};

    const coordThreads = new Set<string>();
    const threadRows = (
      projectId !== undefined
        ? this.reader
            .prepare(`SELECT id FROM threads WHERE project_id = ? AND role = 'coordinator'`)
            .all(projectId)
        : this.reader.prepare(`SELECT id FROM threads WHERE role = 'coordinator'`).all()
    ) as Array<{ id: string }>;
    for (const row of threadRows) {
      coordThreads.add(row.id);
    }

    const eventRows = (
      projectId !== undefined
        ? this.reader
            .prepare(
              `SELECT project_id, event_type, payload_json FROM event_log
               WHERE project_id = ?
                 AND event_type IN ('TurnRequested', 'AutonomousLoopPaused', 'AutonomousLoopResumed', 'MainChatMigrated')
               ORDER BY seq ASC`,
            )
            .all(projectId)
        : this.reader
            .prepare(
              `SELECT project_id, event_type, payload_json FROM event_log
               WHERE event_type IN ('TurnRequested', 'AutonomousLoopPaused', 'AutonomousLoopResumed', 'MainChatMigrated')
               ORDER BY seq ASC`,
            )
            .all()
    ) as Array<{ project_id: string; event_type: string; payload_json: string }>;

    // 旧メインも移行イベントに到達するまで管理役だった。移行前の自律回数を保持し、
    // その後の Chat への発話で Coordinator の回数をリセットしない。
    for (const row of eventRows) {
      if (row.event_type !== "MainChatMigrated") continue;
      const threadId = parseJsonRecord(row.payload_json)?.["threadId"];
      if (typeof threadId === "string") coordThreads.add(threadId);
    }
    for (const row of eventRows) {
      const parsed = parseJsonRecord(row.payload_json);
      if (!parsed) {
        continue;
      }
      if (row.event_type === "MainChatMigrated") {
        const threadId = parsed["threadId"];
        if (typeof threadId === "string") coordThreads.delete(threadId);
      } else if (row.event_type === "TurnRequested") {
        const turn = parsed["turn"] as { threadId?: string; triggerKind?: string } | undefined;
        if (turn?.threadId && coordThreads.has(turn.threadId)) {
          if (turn.triggerKind === "user") {
            turnsByProject[row.project_id] = 0;
          } else if (turn.triggerKind === "inbox" || turn.triggerKind === "subscription") {
            turnsByProject[row.project_id] = (turnsByProject[row.project_id] ?? 0) + 1;
          }
        }
      } else if (row.event_type === "AutonomousLoopPaused") {
        pausedByProject[row.project_id] = true;
        if (typeof parsed["consecutiveTurns"] === "number") {
          turnsByProject[row.project_id] = parsed["consecutiveTurns"];
        }
      } else if (row.event_type === "AutonomousLoopResumed") {
        pausedByProject[row.project_id] = false;
        if (typeof parsed["consecutiveTurns"] === "number") {
          turnsByProject[row.project_id] = parsed["consecutiveTurns"];
        }
      }
    }

    return { turnsByProject, pausedByProject };
  }

  readViolationsMap(projectId?: string): Record<string, CoordinatorViolation[]> {
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(
              `SELECT project_id, payload_json FROM event_log
               WHERE project_id = ? AND event_type = 'CoordinatorViolationRecorded'
               ORDER BY seq ASC`,
            )
            .all(projectId)
        : this.reader
            .prepare(
              `SELECT project_id, payload_json FROM event_log
               WHERE event_type = 'CoordinatorViolationRecorded'
               ORDER BY seq ASC`,
            )
            .all()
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
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(
              `SELECT payload_json FROM event_log
               WHERE project_id = ? AND event_type = 'ConflictsUpdated'
               ORDER BY seq ASC`,
            )
            .all(projectId)
        : this.reader
            .prepare(
              `SELECT payload_json FROM event_log
               WHERE event_type = 'ConflictsUpdated'
               ORDER BY seq ASC`,
            )
            .all()
    ) as Array<{ payload_json: string }>;

    const map: Record<string, ThreadConflictInfo[]> = {};
    for (const row of rows) {
      const parsed = parseJsonRecord(row.payload_json) as {
        threadId?: string;
        conflicts?: ThreadConflictInfo[];
      } | null;
      if (parsed && typeof parsed.threadId === "string" && Array.isArray(parsed.conflicts)) {
        map[parsed.threadId] = parsed.conflicts;
      }
    }
    return map;
  }

  readPullRequestsMap(projectId?: string): Record<string, PullRequestInfo[]> {
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(
              `SELECT payload_json FROM event_log
               WHERE project_id = ? AND event_type = 'PullRequestCreated'
               ORDER BY seq ASC`,
            )
            .all(projectId)
        : this.reader
            .prepare(
              `SELECT payload_json FROM event_log
               WHERE event_type = 'PullRequestCreated'
               ORDER BY seq ASC`,
            )
            .all()
    ) as Array<{ payload_json: string }>;

    const map: Record<string, PullRequestInfo[]> = {};
    for (const row of rows) {
      const parsed = parseJsonRecord(row.payload_json) as { pr?: PullRequestInfo } | null;
      const pr = parsed?.pr;
      if (pr && typeof pr.threadId === "string" && typeof pr.prUrl === "string") {
        const existing = map[pr.threadId] ?? [];
        const filtered = existing.filter((item) => item.prUrl !== pr.prUrl);
        filtered.push(pr);
        map[pr.threadId] = filtered;
      }
    }
    return map;
  }

  listArenas(projectId?: string): ArenaGroup[] {
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(`SELECT * FROM arenas WHERE project_id = ? ORDER BY created_at ASC`)
            .all(projectId)
        : this.reader.prepare(`SELECT * FROM arenas ORDER BY created_at ASC`).all()
    ) as RawArenaRow[];
    return rows.map(mapArenaRow);
  }

  readEngineCircuits(): Partial<Record<EngineId, EngineCircuitStatus>> {
    const rows = this.reader
      .prepare(`SELECT * FROM engine_circuits`)
      .all() as RawEngineCircuitRow[];
    const out: Partial<Record<EngineId, EngineCircuitStatus>> = {};
    for (const row of rows) {
      const mapped = mapEngineCircuitRow(row);
      out[mapped.engine] = mapped;
    }
    return out;
  }

  listFailoverSuggestions(projectId?: string): FailoverSuggestion[] {
    const rows = (
      projectId !== undefined
        ? this.reader
            .prepare(
              `SELECT * FROM failover_suggestions WHERE project_id = ? ORDER BY created_at ASC`,
            )
            .all(projectId)
        : this.reader.prepare(`SELECT * FROM failover_suggestions ORDER BY created_at ASC`).all()
    ) as RawFailoverSuggestionRow[];
    return rows.map(mapFailoverSuggestionRow);
  }

  listBtwChips(threadId?: string): BtwChipItem[] {
    const rows = (
      threadId !== undefined
        ? this.reader
            .prepare(`SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal ASC`)
            .all(threadId)
        : this.reader.prepare(`SELECT * FROM btw_chips ORDER BY ordinal ASC`).all()
    ) as RawBtwChipRow[];
    return rows.map(mapBtwChipRow);
  }

  upsertPendingWorkerLaunch(row: PendingWorkerLaunchRow): void {
    this.writer
      .prepare(
        `INSERT OR REPLACE INTO pending_worker_launches
           (worker_thread_id, project_id, task_id, prompt, base_branch, base_remote_ref, from_commit,
            reason, permission_id, btw_meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
    this.writer
      .prepare(`DELETE FROM pending_worker_launches WHERE worker_thread_id = ?`)
      .run(workerThreadId);
  }

  listPendingWorkerLaunches(): PendingWorkerLaunchRow[] {
    const rows = this.reader
      .prepare(`SELECT * FROM pending_worker_launches ORDER BY created_at ASC`)
      .all() as RawPendingWorkerLaunchRow[];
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

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.hasDedicatedReader) {
      this.reader.close();
    }
    this.writer.close();
  }
}
