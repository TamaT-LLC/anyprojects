import {
  isEngineAccountOverridesPatch,
  mergeEngineAccountOverrides,
  normalizeWorktreeCopyPaths,
} from "@anyprojects/contracts";
import { mapPermissionPhase5Fields } from "../phase5-rows.js";
import {
  ALL_ROUTING_SLOTS,
  type ArenaGroup,
  type ArenaStatus,
  type BtwChipItem,
  CHAT_SCOPE,
  type CircuitBreakerState,
  type CoordinatorInboxItem,
  type EngineCircuitStatus,
  type EngineId,
  type EngineLimitKind,
  type EngineSessionStatus,
  type FailoverSuggestion,
  type FailoverSuggestionStatus,
  type HtmlArtifactSummary,
  type IdempotencyClass,
  type InboxItemKind,
  type InboxItemStatus,
  isPermissionMode,
  type LibraryState,
  type MaxRepairAttempts,
  type MessageItem,
  type ModelFamily,
  type OutboxEffectType,
  type OutboxStatus,
  type Permission,
  type Project,
  type ProjectRepository,
  parseSlotRouteOverrides,
  type RoutingPreset,
  type RoutingSlot,
  type SharedContextEntry,
  type SharedContextProposalStatus,
  type SharedContextProposalTargetDoc,
  type SharedContextSection,
  type SlotRouteOverrides,
  type TaskItem,
  type TaskStatus,
  type Thread,
  type ThreadStatus,
  type ToolCallItem,
  type TrustLevel,
  type Turn,
  type WorkerRoutingMetadata,
} from "./contracts.js";
import type { EngineSessionRow, OutboxRow } from "./types.js";

export interface LibraryRow {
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

export interface RawProjectRow extends LibraryRow {
  repo_group_id?: string | null;
  alias?: string | null;
  id: string;
  name: string;
  default_coordinator_engine: string;
  default_worker_engine: string;
  auto_failover_enabled: number;
  max_concurrent_workers: number;
  max_autonomous_turns: number;
  worktree_setup_script: string | null;
  worktree_copy_paths: string;
  routing_preset?: string | null;
  require_independent_review?: number | null;
  slot_profile_overrides_json?: string | null;
  slot_route_overrides_json?: string | null;
  engine_account_overrides_json?: string | null;
  auto_repair_enabled?: number | null;
  permission_mode?: string;
  max_repair_attempts?: number | null;
  created_at: number;
  updated_at: number;
}

export interface RawRepoRow {
  group_repo_id?: string | null;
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

export interface RawThreadRow extends LibraryRow {
  queued_prompt_json?: string | null;
  startup_json?: string | null;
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

export interface RawThreadSummaryRow extends LibraryRow {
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

export interface RawTurnRow {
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

export interface RawMessageRow {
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

export interface RawToolCallRow {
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

export interface RawPermissionRow {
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

export interface RawEventRow {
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

export interface RawOutboxRow {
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

export interface RawProcessRow {
  pid: number;
  pgid: number;
  start_time: string;
  thread_id: string;
  engine: string;
  recorded_at: number;
}

export interface RawWorktreeRow {
  thread_id: string;
  repo_id: string;
  worktree_path: string;
  branch_name: string | null;
  base_branch: string;
  base_remote_ref?: string | null;
  base_commit: string;
}

export interface RawEngineSessionRow {
  id: string;
  thread_id: string;
  engine: EngineId;
  model?: string | null;
  account_id: string;
  acp_session_id: string | null;
  generation: number;
  synced_through_seq: number;
  contract_version_injected: number | null;
  context_version_injected: number | null;
  cli_version: string;
  status: EngineSessionStatus;
  created_at: number;
}

export interface RawSharedContextDocRow {
  project_id: string;
  doc_name: string;
  version: number;
  sections_json: string;
  updated_at: number;
}

export interface RawSharedContextEntryRow {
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

export interface RawInboxRow {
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

export interface RawTaskRow {
  id: string;
  project_id: string;
  title: string;
  assigned_thread_id: string | null;
  arena_group_id: string | null;
  status: TaskStatus;
  created_at: number;
  updated_at: number;
}

export interface RawSharedContextProposalRow {
  id: string;
  project_id: string;
  worker_thread_id: string;
  target_doc: SharedContextProposalTargetDoc;
  title: string;
  body: string;
  status: SharedContextProposalStatus;
  created_at: number;
}

export interface RawBlobRow {
  sha256: string;
  byte_length: number;
  mime_type: string;
  content: Buffer;
  created_at: number;
}

export interface RawArenaRow extends LibraryRow {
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

export interface RawEngineCircuitRow {
  engine: EngineId;
  state: CircuitBreakerState;
  consecutive_quota_errors: number;
  opened_at: number | null;
  cooldown_until: number | null;
  last_error: string | null;
  limit_kind?: EngineLimitKind | null;
  provider_resets_at?: number | null;
}

export interface RawFailoverSuggestionRow {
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

export interface RawPendingWorkerLaunchRow {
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

export interface RawBtwChipRow {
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

export function parseSlotProfileOverrides(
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

function storedAccounts(raw: string | null | undefined) {
  if (!raw) return undefined;
  try {
    const patch: unknown = JSON.parse(raw);
    return isEngineAccountOverridesPatch(patch)
      ? mergeEngineAccountOverrides(undefined, patch)
      : undefined;
  } catch {
    return undefined;
  }
}

function storedCopyPaths(raw: string): readonly string[] {
  try {
    return normalizeWorktreeCopyPaths(JSON.parse(raw)) ?? [];
  } catch {
    return [];
  }
}

export function mapProject(row: RawProjectRow): Project {
  const slotProfileOverrides = parseSlotProfileOverrides(row.slot_profile_overrides_json);
  const slotRouteOverrides = parseStoredSlotRouteOverrides(row.slot_route_overrides_json);
  const engineAccountOverrides = storedAccounts(row.engine_account_overrides_json);
  return {
    ...(row.repo_group_id ? { repoGroupId: row.repo_group_id } : {}),
    ...(row.alias ? { alias: row.alias } : {}),
    ...libraryFields(row),
    id: row.id,
    name: row.name,
    defaultCoordinatorEngine: row.default_coordinator_engine as EngineId,
    defaultWorkerEngine: row.default_worker_engine as EngineId,
    autoFailoverEnabled: row.auto_failover_enabled !== 0,
    maxConcurrentWorkers: row.max_concurrent_workers,
    maxAutonomousTurns: row.max_autonomous_turns,
    worktreeSetupScript: row.worktree_setup_script,
    worktreeCopyPaths: storedCopyPaths(row.worktree_copy_paths),
    routingPreset: (row.routing_preset as RoutingPreset | null | undefined) ?? "balanced",
    requireIndependentReview:
      row.require_independent_review !== undefined && row.require_independent_review !== null
        ? row.require_independent_review !== 0
        : true,
    ...(slotProfileOverrides !== undefined ? { slotProfileOverrides } : {}),
    ...(slotRouteOverrides !== undefined ? { slotRouteOverrides } : {}),
    ...(engineAccountOverrides ? { engineAccountOverrides } : {}),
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

export function mapRepo(row: RawRepoRow): ProjectRepository {
  return {
    ...(row.group_repo_id ? { groupRepoId: row.group_repo_id } : {}),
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

export function mapThread(row: RawThreadRow): Thread {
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
    queuedPrompt:
      typeof row.queued_prompt_json === "string" ? JSON.parse(row.queued_prompt_json) : null,
    startup: typeof row.startup_json === "string" ? JSON.parse(row.startup_json) : null,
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

export function mapTurn(row: RawTurnRow): Turn {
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

export function mapMessage(row: RawMessageRow): MessageItem {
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

export interface RawHtmlArtifactRow {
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

export function mapHtmlArtifact(row: RawHtmlArtifactRow): HtmlArtifactSummary {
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

export function mapToolCall(row: RawToolCallRow): ToolCallItem {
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

export function mapPermission(row: RawPermissionRow): Permission {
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

export function mapOutbox(row: RawOutboxRow): OutboxRow {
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

export function mapEngineSession(
  row: RawEngineSessionRow,
): EngineSessionRow & { readonly accountId: string } {
  return {
    id: row.id,
    threadId: row.thread_id,
    engine: row.engine,
    model: row.model ?? null,
    accountId: row.account_id,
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

export function mapTask(row: RawTaskRow): TaskItem {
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

export function parseSharedContextSections(sectionsJson: string): SharedContextSection[] {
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

export function mapInboxRow(
  row: RawInboxRow,
  projectId?: string,
  summary?: string,
): CoordinatorInboxItem {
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

export function parseJsonRecord(json: string): Record<string, unknown> | null {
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

export function parseStringArray(json: string): string[] {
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

export function mapArenaRow(row: RawArenaRow): ArenaGroup {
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

export function mapEngineCircuitRow(row: RawEngineCircuitRow): EngineCircuitStatus {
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

export function mapFailoverSuggestionRow(row: RawFailoverSuggestionRow): FailoverSuggestion {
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

export function mapBtwChipRow(row: RawBtwChipRow): BtwChipItem {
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
