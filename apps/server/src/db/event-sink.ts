import type { RepoGroupEvent } from "@anyprojects/contracts";
import {
  type ArenaGroup,
  type BtwChipItem,
  CHAT_SCOPE,
  type Decision,
  type DomainEvent,
  type EngineId,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  inferModelFamily,
  isPermissionMode,
  type MediaArtifact,
  type ModelFamily,
  type OutboxEffect,
  type Permission,
  type Project,
  type ProjectionOp,
  parseSlotRouteOverrides,
  type SubscriptionRecord,
  slotRouteOverridesFromProfiles,
  type Thread,
  type ThreadStatus,
  type ToolCallItem,
  type Turn,
  upcastGroupDispatchV1,
  upcastProjectIntakeV1,
  type VerificationRun,
  type WorkerRoutingMetadata,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import type Database from "better-sqlite3";
import { libraryFields, type MainDb, type StoredEventRow } from "./main-db.js";
import { mapPermissionPhase5Fields } from "./phase5-rows.js";
import {
  mapDecisionRow,
  mapElicitationRow,
  mapExecutionPlanNodeRow,
  mapExecutionPlanRow,
  mapVerificationRunRow,
  type RawDecisionRow,
  type RawElicitationRow,
  type RawExecutionPlanNodeRow,
  type RawExecutionPlanRow,
  type RawVerificationRunRow,
} from "./phase7-rows.js";

/** `slotRouteOverrides` 導入前のイベントは `profileId` 指定から補う。 */
function serializeSlotRouteOverrides(project: Project): string | null {
  const routes =
    project.slotRouteOverrides !== undefined
      ? parseSlotRouteOverrides(project.slotRouteOverrides)
      : slotRouteOverridesFromProfiles(
          project.slotProfileOverrides,
          "recommendation",
          project.updatedAt,
        );
  return routes ? JSON.stringify(routes) : null;
}

export interface EventUpcaster<TIn = unknown, TOut = unknown> {
  readonly eventType: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly upcast: (payload: TIn) => TOut;
}

export interface UpcastResult {
  readonly eventVersion: number;
  readonly payload: unknown;
}

/**
 * Forward-compatible event_version upcaster registry for durable event_log rows.
 */
export class EventUpcasterRegistry {
  private readonly upcasters = new Map<string, Map<number, EventUpcaster>>();

  register<TIn = unknown, TOut = unknown>(upcaster: EventUpcaster<TIn, TOut>): this {
    if (upcaster.toVersion <= upcaster.fromVersion) {
      throw new RangeError(
        `Upcaster for ${upcaster.eventType} must strictly increase version (${upcaster.fromVersion} -> ${upcaster.toVersion})`,
      );
    }
    let byVersion = this.upcasters.get(upcaster.eventType);
    if (!byVersion) {
      byVersion = new Map();
      this.upcasters.set(upcaster.eventType, byVersion);
    }
    if (byVersion.has(upcaster.fromVersion)) {
      throw new Error(
        `Duplicate upcaster registered for ${upcaster.eventType} v${upcaster.fromVersion}`,
      );
    }
    byVersion.set(upcaster.fromVersion, upcaster as EventUpcaster);
    return this;
  }

  upcast(eventType: string, version: number, payload: unknown): UpcastResult {
    const byVersion = this.upcasters.get(eventType);
    if (!byVersion?.has(version)) {
      return { eventVersion: version, payload };
    }
    let currentVersion = version;
    let currentPayload = payload;
    const visited = new Set<number>();
    while (byVersion.has(currentVersion)) {
      if (visited.has(currentVersion)) {
        throw new Error(`Cycle detected in event upcasters for ${eventType} at v${currentVersion}`);
      }
      visited.add(currentVersion);
      const step = byVersion.get(currentVersion);
      if (!step) {
        break;
      }
      currentPayload = step.upcast(currentPayload);
      currentVersion = step.toVersion;
    }
    return { eventVersion: currentVersion, payload: currentPayload };
  }
}

export interface EventSinkCommitInput {
  readonly commandId: string;
  readonly commandType: string;
  readonly projectId: string;
  readonly events: readonly DomainEvent[];
  readonly outboxEffects: readonly OutboxEffect[];
  readonly now?: number;
  /** Optional test hook invoked inside the transaction before commit to verify atomicity. */
  readonly beforeCommitHook?: () => void;
}

export interface CommittedEventRecord {
  readonly seq: number;
  readonly event: DomainEvent;
}

export interface EventSinkCommitResult {
  readonly duplicate: boolean;
  readonly prevSeq: number;
  readonly seq: number;
  readonly events: readonly CommittedEventRecord[];
  readonly ops: readonly ProjectionOp[];
}

export interface UpcastedStoredEvent extends Omit<StoredEventRow, "payloadJson"> {
  readonly payload: unknown;
}

/**
 * Atomic SQLite EventSink committing event_log + all projections + outbox + command_receipts
 * in a single ACID transaction.
 */
export class EventSink {
  private readonly db: MainDb;
  private readonly evaluatedV21Wakeups = new Set<string>();
  private readonly upcasters: EventUpcasterRegistry;

  private readonly stmtFindReceipt: Database.Statement;
  private readonly stmtInsertReceipt: Database.Statement;
  private readonly stmtMaxProjectSeq: Database.Statement;
  private readonly stmtInsertEvent: Database.Statement;
  private readonly stmtInsertOutbox: Database.Statement;

  private readonly stmtInsertProject: Database.Statement;
  private readonly stmtInsertRepo: Database.Statement;
  private readonly stmtAttachRepo: Database.Statement;
  private readonly stmtSharedWrite: Database.Statement;
  private readonly stmtDetachRepo: Database.Statement;
  private readonly stmtSetPrimaryRepo: Database.Statement;
  private readonly stmtResetCoordinatorCheckpoint: Database.Statement;
  private readonly stmtSupersedeActiveSessions: Database.Statement;
  private readonly stmtDeleteWorktreesByThread: Database.Statement;
  private readonly stmtUpdateProjectLibrary: Database.Statement;
  private readonly stmtUpdateThreadLibrary: Database.Statement;
  private stmtMoveChat: Database.Statement | null = null;
  private readonly stmtMigrateMainChatThread: Database.Statement;
  private stmtMigrateReassignInbox: Database.Statement | null = null;
  private stmtMigrateReassignWorktrees: Database.Statement | null = null;
  private stmtMigrateReassignBtwChips: Database.Statement | null = null;
  private stmtMigrateReassignChildWorkers: Database.Statement | null = null;
  private stmtMigrateSetForkSeq: Database.Statement | null = null;
  private stmtMigrateReassignPendingBtw: Database.Statement | null = null;
  private readonly stmtInsertThread: Database.Statement;
  private readonly stmtUpdateThreadEngine: Database.Statement;
  private readonly stmtUpdateThreadStatus: Database.Statement;
  private readonly stmtUpdateThreadCheckpoint: Database.Statement;
  private readonly stmtUpdateThreadConflicts: Database.Statement;
  private readonly stmtSelectThread: Database.Statement;

  private readonly stmtUpsertWorktree: Database.Statement;
  private readonly stmtDeleteWorktree: Database.Statement;
  private readonly stmtFindTaskByThread: Database.Statement;
  private readonly stmtInsertTaskForPr: Database.Statement;
  private readonly stmtUpsertTaskPr: Database.Statement;
  private readonly stmtUpsertTask: Database.Statement;
  private readonly stmtUpdateThreadFinished: Database.Statement;
  private readonly stmtUpdateThreadCheckpointSummary: Database.Statement;
  private readonly stmtCuration: Database.Statement;
  private readonly stmtRetire: Database.Statement;
  private readonly stmtUpsertSharedContextDoc: Database.Statement;
  private readonly stmtInsertSharedContextEntry: Database.Statement;
  private readonly stmtUpsertSharedContextProposal: Database.Statement;
  private readonly stmtInsertInboxItem: Database.Statement;
  private readonly stmtSupersedeInboxItem: Database.Statement;
  private readonly stmtDeliverInboxItem: Database.Statement;
  private readonly stmtRequeueInboxItem: Database.Statement;

  private readonly stmtInsertTurn: Database.Statement;
  private readonly stmtUpdateTurnDispatched: Database.Statement;
  private readonly stmtUpdateTurnStreaming: Database.Statement;
  private readonly stmtUpdateTurnCompleted: Database.Statement;
  private readonly stmtUpdateTurnFailed: Database.Statement;
  private readonly stmtUpdateTurnInterrupted: Database.Statement;

  private readonly stmtInsertMessage: Database.Statement;
  private readonly stmtUpdateMessageComplete: Database.Statement;
  private readonly stmtUpdateMessageInterrupted: Database.Statement;

  private readonly stmtInsertHtmlArtifact: Database.Statement;
  private readonly stmtInsertToolCall: Database.Statement;
  private readonly stmtUpdateToolCallMetadata: Database.Statement;
  private readonly stmtUpdateToolCallCompleted: Database.Statement;

  private readonly stmtInsertPermission: Database.Statement;
  private readonly stmtUpdatePermissionStatus: Database.Statement;
  private readonly stmtInsertElicitation: Database.Statement;
  private readonly stmtUpdateElicitationResolved: Database.Statement;
  private readonly stmtUpdateElicitationDeliveryStatus: Database.Statement;
  private readonly stmtUpdateElicitationStatus: Database.Statement;

  private readonly stmtUpdateThreadPermissionMode: Database.Statement;
  private readonly stmtUpdateProjectSettings: Database.Statement;
  private readonly stmtUpdateThreadRouting: Database.Statement;
  private readonly stmtUpdateThreadReminderScheduled: Database.Statement;
  private readonly stmtUpdateThreadReminderCancelled: Database.Statement;
  private readonly stmtUpdateThreadReminderTriggered: Database.Statement;
  private readonly stmtUpdateArenaLibrary: Database.Statement;
  private readonly stmtUpsertArena: Database.Statement;
  private readonly stmtUpsertEngineCircuit: Database.Statement;
  private readonly stmtUpsertFailoverSuggestion: Database.Statement;
  private readonly stmtUpsertBtwChip: Database.Statement;
  private readonly stmtUpdateBtwChipsStatusByWorker: Database.Statement;
  private readonly stmtUpdateBtwChipsEngineByWorker: Database.Statement;
  private readonly stmtUpsertSubscription: Database.Statement;
  private readonly stmtDeleteSubscription: Database.Statement;
  private readonly stmtDeleteSubscriptionDedupe: Database.Statement;
  private readonly stmtUpsertSubscriptionDedupe: Database.Statement;
  private readonly stmtIncrementSubscriptionDedupeCount: Database.Statement;

  private readonly stmtUpsertVerificationSpec: Database.Statement;
  private readonly stmtHasVerificationCommandsForRepo: Database.Statement;
  private readonly stmtUpdateThreadPendingVerificationTurn: Database.Statement;
  private readonly stmtClearThreadPendingVerificationTurn: Database.Statement;
  private readonly stmtResetThreadRepairAttempts: Database.Statement;
  private readonly stmtUpdateThreadRepairAttempts: Database.Statement;
  private readonly stmtUpdateThreadPlanAssignment: Database.Statement;
  private readonly stmtUpdateThreadManualCheckpoint: Database.Statement;
  private readonly stmtUpsertVerificationRun: Database.Statement;
  private readonly stmtUpdateVerificationStarted: Database.Statement;
  private readonly stmtUpdateVerificationApprovalRequested: Database.Statement;
  private readonly stmtUpdateVerificationInterrupted: Database.Statement;
  private readonly stmtUpsertReviewVerdict: Database.Statement;
  private readonly stmtUpsertDecision: Database.Statement;
  private readonly stmtUpdateDecisionInvalidated: Database.Statement;
  private readonly stmtUpsertExecutionPlan: Database.Statement;
  private readonly stmtUpdateExecutionPlanApproved: Database.Statement;
  private readonly stmtUpdateExecutionPlanStatus: Database.Statement;
  private readonly stmtSelectExecutionPlan: Database.Statement;
  private readonly stmtDeleteExecutionPlanNodes: Database.Statement;
  private readonly stmtUpsertExecutionPlanNode: Database.Statement;
  private readonly stmtSelectExecutionPlanNodes: Database.Statement;
  private readonly stmtUpsertRoutingOutcome: Database.Statement;
  private readonly stmtUpsertIntegrationTrain: Database.Statement;
  private readonly stmtUpsertWorkspaceVerificationRun: Database.Statement;
  private readonly stmtInsertMediaArtifact: Database.Statement;
  private readonly stmtEvictMediaArtifact: Database.Statement;
  private readonly stmtMoveMediaArtifactsProject: Database.Statement;

  private readonly txCommit: Database.Transaction<
    (input: EventSinkCommitInput, now: number) => EventSinkCommitResult
  >;

  constructor(
    mainDb: MainDb,
    upcasters = ["TurnCompleted", "TurnFailed", "TurnInterrupted"].reduce(
      (registry, eventType) =>
        registry.register({
          eventType,
          fromVersion: 1,
          toVersion: 2,
          upcast: (payload) => payload,
        }),
      new EventUpcasterRegistry()
        .register({
          eventType: "RepoGroupDispatchAccepted",
          fromVersion: 1,
          toVersion: 2,
          upcast: upcastGroupDispatchV1,
        })
        .register({
          eventType: "ProjectIntakeEnqueued",
          fromVersion: 1,
          toVersion: 2,
          upcast: upcastProjectIntakeV1,
        }),
    ),
  ) {
    this.db = mainDb;
    this.upcasters = upcasters;

    const w = this.db.writer;
    this.stmtFindReceipt = w.prepare(
      `SELECT result_seq FROM command_receipts WHERE command_id = ?`,
    );
    this.stmtInsertReceipt = w.prepare(
      `INSERT INTO command_receipts (command_id, command_type, result_seq, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtMaxProjectSeq = w.prepare(
      `SELECT MAX(
         COALESCE((SELECT MAX(seq) FROM event_log WHERE project_id = ?), 0),
         COALESCE((SELECT MAX(seq) FROM event_log WHERE event_type = 'EngineCircuitUpdated'), 0)
       ) AS max_seq`,
    );
    this.stmtInsertEvent = w.prepare(
      `INSERT INTO event_log
         (event_id, project_id, repo_id, aggregate_kind, aggregate_id,
          event_type, event_version, command_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsertOutbox = w.prepare(
      `INSERT INTO outbox
         (id, project_id, effect_type, idempotency_class, payload_json,
          status, attempts, last_error, created_seq, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)`,
    );

    this.stmtInsertProject = w.prepare(
      `INSERT INTO projects
         (id, name, default_coordinator_engine, default_worker_engine,
          auto_failover_enabled, max_concurrent_workers, max_autonomous_turns,
          worktree_setup_script, worktree_copy_paths, routing_preset, require_independent_review,
          slot_profile_overrides_json, slot_route_overrides_json, engine_account_overrides_json,
          auto_repair_enabled, max_repair_attempts, permission_mode,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsertRepo = w.prepare(
      `INSERT INTO project_repositories
         (id, project_id, root_path, checkout_identity, kind, default_base_branch, is_primary)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtAttachRepo = w.prepare(
      `INSERT INTO project_repositories
         (id, project_id, root_path, checkout_identity, kind, default_base_branch, is_primary, attached)
       VALUES (?, ?, ?, ?, ?, ?, 0, 1)
       ON CONFLICT(id) DO UPDATE SET attached = 1, shared_write=0, kind = excluded.kind, default_base_branch = excluded.default_base_branch
       WHERE attached = 0 AND project_id = excluded.project_id AND root_path = excluded.root_path
         AND checkout_identity = excluded.checkout_identity`,
    );
    this.stmtSharedWrite = w.prepare(
      "UPDATE project_repositories SET shared_write=? WHERE id=? AND kind='folder' AND attached=1",
    );
    this.stmtDetachRepo = w.prepare(`UPDATE project_repositories SET attached = 0 WHERE id = ?`);
    this.stmtSetPrimaryRepo = w.prepare(
      `UPDATE project_repositories
       SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END
       WHERE project_id = ? AND is_primary != CASE WHEN id = ? THEN 1 ELSE 0 END`,
    );
    this.stmtResetCoordinatorCheckpoint = w.prepare(
      `UPDATE threads SET latest_checkpoint_ref = NULL, revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtSupersedeActiveSessions = w.prepare(
      `UPDATE engine_sessions SET status = 'superseded' WHERE thread_id = ? AND status = 'active'`,
    );
    this.stmtDeleteWorktreesByThread = w.prepare(
      `DELETE FROM thread_worktrees WHERE thread_id = ? RETURNING repo_id`,
    );
    this.stmtUpdateProjectLibrary = w.prepare(
      `UPDATE projects
       SET name = ?, library_status = ?, library_changed_at = ?, library_version = ?, updated_at = ?
       WHERE id = ? AND library_version = ?`,
    );
    this.stmtUpdateThreadLibrary = w.prepare(
      `UPDATE threads
       SET title = ?, library_status = ?, library_changed_at = ?, library_version = ?,
           updated_at = ?, revision = revision + 1
       WHERE id = ? AND role = ? AND project_id IS ? AND library_version = ?`,
    );
    this.stmtMigrateMainChatThread = w.prepare(
      `UPDATE threads
       SET role = 'chat', title = ?, repo_id = NULL,
           latest_checkpoint_ref = NULL, latest_checkpoint_summary = NULL,
           finish_summary = NULL, finish_next_steps = NULL, conflict_thread_ids_json = '[]',
           revision = revision + 1
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtInsertThread = w.prepare(
      `INSERT INTO threads
         (id, project_id, repo_id, role, origin, arena_group_id, parent_thread_id,
          fork_from_seq, title, preferred_engine, preferred_model, preferred_effort,
          status, read_only, additional_write_repo_ids_json, permission_mode, requires_worktree, requires_detached_worktree, routing_json, used_families_json, remind_at, remind_note, finish_summary, finish_next_steps,
          latest_checkpoint_summary, latest_checkpoint_ref, conflict_thread_ids_json,
          repair_attempts_since_user, pending_verification_turn_id, plan_id, plan_node_id,
          revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateThreadEngine = w.prepare(
      `UPDATE threads
       SET preferred_engine = ?, preferred_model = ?, preferred_effort = ?,
           used_families_json = COALESCE(?, used_families_json),
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadStatus = w.prepare(
      `UPDATE threads
       SET status = ?, revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadCheckpoint = w.prepare(
      `UPDATE threads
       SET latest_checkpoint_ref = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.stmtUpdateThreadConflicts = w.prepare(
      `UPDATE threads
       SET conflict_thread_ids_json = ?, revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtSelectThread = w.prepare(`SELECT * FROM threads WHERE id = ?`);

    this.stmtUpsertWorktree = w.prepare(
      `INSERT OR REPLACE INTO thread_worktrees
         (thread_id, repo_id, worktree_path, branch_name, base_branch, base_remote_ref, base_commit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtDeleteWorktree = w.prepare(
      `DELETE FROM thread_worktrees WHERE thread_id = ? AND repo_id = ?`,
    );
    this.stmtFindTaskByThread = w.prepare(
      `SELECT id FROM tasks WHERE assigned_thread_id = ? LIMIT 1`,
    );
    this.stmtInsertTaskForPr = w.prepare(
      `INSERT OR IGNORE INTO tasks
         (id, project_id, title, assigned_thread_id, arena_group_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 'review', ?, ?)`,
    );
    this.stmtUpsertTaskPr = w.prepare(
      `INSERT OR REPLACE INTO task_prs (task_id, repo_id, pr_url) VALUES (?, ?, ?)`,
    );
    this.stmtUpsertTask = w.prepare(
      `INSERT OR REPLACE INTO tasks
         (id, project_id, title, assigned_thread_id, arena_group_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateThreadFinished = w.prepare(
      `UPDATE threads
       SET finish_summary = ?, finish_next_steps = ?, revision = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadCheckpointSummary = w.prepare(
      `UPDATE threads
       SET latest_checkpoint_summary = ?, finish_next_steps = ?, revision = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtCuration = w.prepare(
      `INSERT INTO shared_context_curations
         (project_id, proposal_id, proposal_json, status, applied_version, record_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, proposal_id) DO UPDATE SET
         proposal_json = excluded.proposal_json,
         status = excluded.status,
         applied_version = excluded.applied_version,
         record_json = excluded.record_json`,
    );
    this.stmtRetire = w.prepare(
      `UPDATE shared_context_entries SET status=?,retired_reason=?,absorbed_into=?,retired_at_version=? WHERE project_id=? AND id=?`,
    );
    this.stmtUpsertSharedContextDoc = w.prepare(
      `INSERT OR REPLACE INTO shared_context_docs
         (project_id, doc_name, version, sections_json, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.stmtInsertSharedContextEntry = w.prepare(
      `INSERT OR REPLACE INTO shared_context_entries
         (id, project_id, doc_name, author_role, source_thread_id, title, body, version_added, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertSharedContextProposal = w.prepare(
      `INSERT OR REPLACE INTO shared_context_proposals
         (id, project_id, worker_thread_id, target_doc, title, body, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsertInboxItem = w.prepare(
      `INSERT OR REPLACE INTO coordinator_inbox
         (id, thread_id, kind, ref_id, ref_rev, wakes, trust_level, status, delivered_turn_id, created_seq, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtSupersedeInboxItem = w.prepare(
      `UPDATE coordinator_inbox SET status = 'superseded' WHERE id = ?`,
    );
    this.stmtDeliverInboxItem = w.prepare(
      `UPDATE coordinator_inbox SET status = 'delivered', delivered_turn_id = ? WHERE id = ?`,
    );
    this.stmtRequeueInboxItem = w.prepare(
      `UPDATE coordinator_inbox SET status = 'pending', delivered_turn_id = NULL WHERE id = ?`,
    );

    this.stmtInsertTurn = w.prepare(
      `INSERT INTO turns
         (id, thread_id, engine_session_id, trigger_kind, trust_level, status,
          ordinal, preamble_blob_sha256, start_checkpoint_ref, end_checkpoint_ref,
          error_kind, error_detail, started_at, ended_at,
          execution_engine, execution_model, execution_effort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateTurnDispatched = w.prepare(
      `UPDATE turns
       SET status = 'dispatched', engine_session_id = ?,
           start_checkpoint_ref = ?, preamble_blob_sha256 = ?,
           execution_engine = CASE WHEN ? THEN ? ELSE execution_engine END,
           execution_model = CASE WHEN ? THEN ? ELSE execution_model END,
           execution_effort = CASE WHEN ? THEN ? ELSE execution_effort END
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateTurnStreaming = w.prepare(
      `UPDATE turns SET status = 'streaming' WHERE id = ? RETURNING *`,
    );
    this.stmtUpdateTurnCompleted = w.prepare(
      `UPDATE turns
       SET status = 'completed', end_checkpoint_ref = ?, ended_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateTurnFailed = w.prepare(
      `UPDATE turns
       SET status = 'failed', error_kind = ?, error_detail = ?,
           end_checkpoint_ref = ?, ended_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateTurnInterrupted = w.prepare(
      `UPDATE turns
       SET status = 'interrupted', error_detail = ?, ended_at = ?
       WHERE id = ?
       RETURNING *`,
    );

    this.stmtInsertMessage = w.prepare(
      `INSERT INTO messages
         (id, thread_id, turn_id, role, status, text, ordinal, created_at, attachments_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateMessageComplete = w.prepare(
      `UPDATE messages SET status = 'complete', text = ?, model = ? WHERE id = ?`,
    );
    this.stmtUpdateMessageInterrupted = w.prepare(
      `UPDATE messages SET status = 'interrupted', text = ? WHERE id = ?`,
    );

    this.stmtInsertHtmlArtifact = w.prepare(
      `INSERT INTO html_artifacts (id,project_id,thread_id,turn_id,title,byte_length,sha256,untrusted,ordinal,created_at,kind,surface_id,revision,submitted_revision)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id, thread_id=excluded.thread_id,
         turn_id=excluded.turn_id, title=excluded.title, byte_length=excluded.byte_length,
         sha256=excluded.sha256, untrusted=excluded.untrusted, ordinal=excluded.ordinal, created_at=excluded.created_at`,
    );
    this.stmtInsertToolCall = w.prepare(
      `INSERT INTO tool_calls
         (id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind,
          status, input_summary, output_summary, output_blob_sha256, ordinal, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT sha256 FROM blobs WHERE sha256=?), ?, ?)`,
    );
    this.stmtUpdateToolCallMetadata = w.prepare(
      `UPDATE tool_calls
       SET tool_name = COALESCE(?, tool_name),
           tool_kind = COALESCE(?, tool_kind),
           input_summary = COALESCE(?, input_summary)
       WHERE id = ? RETURNING *`,
    );
    this.stmtUpdateToolCallCompleted = w.prepare(
      `UPDATE tool_calls
       SET status = ?,
           failure_attribution_json = ?, output_summary = ?,
           output_blob_sha256 = (SELECT sha256 FROM blobs WHERE sha256=?),
           tool_name = COALESCE(?, tool_name),
           tool_kind = COALESCE(?, tool_kind),
           input_summary = COALESCE(?, input_summary)
       WHERE id = ? RETURNING *`,
    );

    this.stmtInsertPermission = w.prepare(
      `INSERT INTO permissions
         (id, thread_id, turn_id, engine_generation, acp_request_id,
          tool_name, tool_kind, input_summary, status, created_at, resolved_at,
          trust_level, origin, subscription_id, privileged, escalation_reason_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdatePermissionStatus = w.prepare(
      `UPDATE permissions SET status = ?, resolved_at = ? WHERE id = ? RETURNING *`,
    );
    this.stmtInsertElicitation = w.prepare(
      `INSERT INTO elicitations
         (id, thread_id, turn_id, engine_generation, acp_request_id, tool_call_id,
          source_kind, delivery, trust_level, subscription_id, message,
          requested_schema_json, has_secret_field, has_freeform_field, auto_resolution_at,
          status, delivery_status, response_action, response_content_json,
          created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateElicitationResolved = w.prepare(
      `UPDATE elicitations
       SET status = ?,
           delivery_status = 'pending',
           response_action = ?,
           response_content_json = ?,
           resolved_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateElicitationDeliveryStatus = w.prepare(
      `UPDATE elicitations
       SET delivery_status = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateElicitationStatus = w.prepare(
      `UPDATE elicitations
       SET status = ?,
           resolved_at = ?
       WHERE id = ?
       RETURNING *`,
    );

    this.stmtUpdateThreadPermissionMode = w.prepare(
      "UPDATE threads SET permission_mode = ?, revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *",
    );
    this.stmtUpdateProjectSettings = w.prepare(
      `UPDATE projects
       SET auto_failover_enabled = ?, worktree_setup_script = ?, worktree_copy_paths = ?,
           max_concurrent_workers = ?, max_autonomous_turns = ?,
           routing_preset = ?, require_independent_review = ?,
           slot_profile_overrides_json = ?, slot_route_overrides_json = ?, engine_account_overrides_json = ?,
           auto_repair_enabled = ?, max_repair_attempts = ?, permission_mode = ?,
           updated_at = ?
       WHERE id = ?`,
    );
    this.stmtUpdateThreadRouting = w.prepare(
      `UPDATE threads
       SET routing_json = ?, used_families_json = COALESCE(?, used_families_json), updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadReminderScheduled = w.prepare(
      `UPDATE threads
       SET status = CASE WHEN role='coordinator' THEN status ELSE 'reminded' END, remind_at = ?, remind_note = ?,scheduled_by=?,
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadReminderCancelled = w.prepare(
      `UPDATE threads
       SET status = CASE WHEN status = 'reminded' THEN 'idle' ELSE status END,
           remind_at = NULL, remind_note = NULL,scheduled_by='user',
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadReminderTriggered = w.prepare(
      `UPDATE threads
       SET status = CASE WHEN status = 'reminded' THEN 'idle' ELSE status END,
           remind_at = NULL, remind_note = NULL,scheduled_by='user',
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateArenaLibrary =
      w.prepare(`UPDATE arenas SET title = ?, library_status = ?, library_changed_at = ?, library_version = ?, updated_at = ?
WHERE id = ? AND project_id = ? AND library_version = ?`);
    this.stmtUpsertArena = w.prepare(
      `INSERT OR REPLACE INTO arenas
         (id, project_id, repo_id, title, prompt, base_commit, context_version,
          context_snapshot_sha256, source_thread_id, source_seq, engines_json,
          worker_thread_ids_json, status, winner_thread_id, dedup_key, created_at, updated_at, library_status, library_changed_at, library_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertEngineCircuit = w.prepare(
      `INSERT OR REPLACE INTO engine_circuits
         (engine, state, consecutive_quota_errors, opened_at, cooldown_until, last_error, limit_kind, provider_resets_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertFailoverSuggestion = w.prepare(
      `INSERT OR REPLACE INTO failover_suggestions
         (id, project_id, thread_id, failed_engine, suggested_engine, reason,
          status, trust_level, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertBtwChip = w.prepare(
      `INSERT OR REPLACE INTO btw_chips
         (id, project_id, thread_id, worker_thread_id, title, read_only, engine, status, ordinal, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateBtwChipsStatusByWorker = w.prepare(
      `UPDATE btw_chips SET status = ? WHERE worker_thread_id = ? RETURNING *`,
    );
    this.stmtUpdateBtwChipsEngineByWorker = w.prepare(
      `UPDATE btw_chips SET engine = ? WHERE worker_thread_id = ? RETURNING *`,
    );
    this.stmtUpsertSubscription = w.prepare(
      `INSERT INTO subscriptions
         (id, project_id, name, source, config_json, cursor_state_json, enabled,
          trust_level, last_triggered_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         project_id = excluded.project_id,
         name = excluded.name,
         source = excluded.source,
         config_json = excluded.config_json,
         cursor_state_json = excluded.cursor_state_json,
         enabled = excluded.enabled,
         trust_level = excluded.trust_level,
         last_triggered_at = excluded.last_triggered_at,
         last_error = excluded.last_error,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
    );
    this.stmtDeleteSubscription = w.prepare(`DELETE FROM subscriptions WHERE id = ?`);
    this.stmtDeleteSubscriptionDedupe = w.prepare(
      `DELETE FROM subscription_trigger_dedupe WHERE subscription_id = ?`,
    );
    this.stmtUpsertSubscriptionDedupe = w.prepare(
      `INSERT INTO subscription_trigger_dedupe
         (subscription_id, dedupe_key, inbox_item_id, triggered_at, event_seq)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (subscription_id, dedupe_key) DO UPDATE SET
         inbox_item_id = excluded.inbox_item_id,
         triggered_at = excluded.triggered_at,
         event_seq = excluded.event_seq`,
    );
    this.stmtIncrementSubscriptionDedupeCount = w.prepare(
      `UPDATE subscriptions
       SET dedupe_accepted_count = dedupe_accepted_count + 1
       WHERE id = ?`,
    );

    this.stmtUpsertVerificationSpec = w.prepare(
      `INSERT INTO repository_verification_specs
         (repo_id, project_id, commands_json, surface_globs_json, test_globs_json, artifact_globs_json, spec_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id) DO UPDATE SET
         project_id = excluded.project_id,
         commands_json = excluded.commands_json,
         surface_globs_json = excluded.surface_globs_json,
         test_globs_json = excluded.test_globs_json,
         artifact_globs_json = excluded.artifact_globs_json,
         spec_hash = excluded.spec_hash,
         updated_at = excluded.updated_at`,
    );
    this.stmtHasVerificationCommandsForRepo = w.prepare(
      `SELECT commands_json FROM repository_verification_specs WHERE repo_id = ?`,
    );
    this.stmtUpdateThreadPendingVerificationTurn = w.prepare(
      `UPDATE threads
       SET pending_verification_turn_id = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtClearThreadPendingVerificationTurn = w.prepare(
      `UPDATE threads
       SET pending_verification_turn_id = NULL, updated_at = ?
       WHERE id = ? AND pending_verification_turn_id = ?
       RETURNING *`,
    );
    this.stmtResetThreadRepairAttempts = w.prepare(
      `UPDATE threads
       SET repair_attempts_since_user = 0, updated_at = ?
       WHERE id = ? AND repair_attempts_since_user != 0
       RETURNING *`,
    );
    this.stmtUpdateThreadRepairAttempts = w.prepare(
      `UPDATE threads
       SET repair_attempts_since_user = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadPlanAssignment = w.prepare(
      `UPDATE threads
       SET plan_id = ?, plan_node_id = ?, updated_at = ?
       WHERE id = ? AND (plan_id IS NOT ? OR plan_node_id IS NOT ?)
       RETURNING *`,
    );
    this.stmtUpdateThreadManualCheckpoint = w.prepare(
      `UPDATE threads
       SET latest_checkpoint_ref = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpsertVerificationRun = w.prepare(
      `INSERT INTO verification_runs
         (id, project_id, repo_id, thread_id, turn_id, checkpoint_ref, base_ref, base_target,
          base_sha, head_tree_hash, merged_tree_hash, verified_commit_sha, spec_hash,
          requested_scope, adoptable, executed_command_ids_json, status, failure_kind,
          exit_code, failed_command_id, error_kind, log_blob_sha256, log_digest,
          surface_touched, upstream_locked_tests_touched, touched_surface_paths_json,
          test_delta_json, conflicting_files_json, sandbox_mode, env_fingerprint,
          red_green_proof_json, harvest_warnings_json, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         base_ref = excluded.base_ref,
         base_target = excluded.base_target,
         base_sha = excluded.base_sha,
         head_tree_hash = excluded.head_tree_hash,
         merged_tree_hash = excluded.merged_tree_hash,
         verified_commit_sha = excluded.verified_commit_sha,
         spec_hash = excluded.spec_hash,
         requested_scope = excluded.requested_scope,
         adoptable = excluded.adoptable,
         executed_command_ids_json = excluded.executed_command_ids_json,
         status = excluded.status,
         failure_kind = excluded.failure_kind,
         exit_code = excluded.exit_code,
         failed_command_id = excluded.failed_command_id,
         error_kind = excluded.error_kind,
         log_blob_sha256 = excluded.log_blob_sha256,
         log_digest = excluded.log_digest,
         surface_touched = excluded.surface_touched,
         upstream_locked_tests_touched = excluded.upstream_locked_tests_touched,
         touched_surface_paths_json = excluded.touched_surface_paths_json,
         test_delta_json = excluded.test_delta_json,
         conflicting_files_json = excluded.conflicting_files_json,
         sandbox_mode = excluded.sandbox_mode,
         env_fingerprint = excluded.env_fingerprint,
         red_green_proof_json = excluded.red_green_proof_json,
         harvest_warnings_json = excluded.harvest_warnings_json,
         started_at = excluded.started_at,
         ended_at = excluded.ended_at`,
    );
    this.stmtUpdateVerificationStarted = w.prepare(
      `UPDATE verification_runs
       SET status = 'running',
           base_ref = ?,
           base_sha = ?,
           head_tree_hash = ?,
           checkpoint_ref = COALESCE(?, checkpoint_ref),
           started_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateVerificationApprovalRequested = w.prepare(
      `UPDATE verification_runs
       SET status = 'awaiting_approval',
           merged_tree_hash = ?,
           verified_commit_sha = ?,
           surface_touched = ?,
           upstream_locked_tests_touched = ?,
           touched_surface_paths_json = ?,
           test_delta_json = ?,
           sandbox_mode = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateVerificationInterrupted = w.prepare(
      `UPDATE verification_runs
       SET status = 'interrupted', error_kind = ?, ended_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpsertReviewVerdict = w.prepare(
      `INSERT OR REPLACE INTO review_verdicts
         (id, project_id, repo_id, reviewer_thread_id, target_thread_id, target_tree_hash,
          verdict, independence, reviewer_family, summary, findings_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertDecision = w.prepare(
      `INSERT INTO decisions
         (id, project_id, thread_id, kind, status, trust_level, source_ref_id,
          risk_level, reason, question, options_json, recommended_option_id,
          evidence_json, blocking_scope_json, default_on_idle,
          chosen_option_id, response_note, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         trust_level = excluded.trust_level,
         risk_level = excluded.risk_level,
         reason = excluded.reason,
         question = excluded.question,
         options_json = excluded.options_json,
         recommended_option_id = excluded.recommended_option_id,
         evidence_json = excluded.evidence_json,
         blocking_scope_json = excluded.blocking_scope_json,
         default_on_idle = excluded.default_on_idle,
         chosen_option_id = excluded.chosen_option_id,
         response_note = excluded.response_note,
         resolved_at = excluded.resolved_at`,
    );
    this.stmtUpdateDecisionInvalidated = w.prepare(
      `UPDATE decisions
       SET status = ?, reason = COALESCE(?, reason), resolved_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpsertExecutionPlan = w.prepare(
      `INSERT OR REPLACE INTO execution_plans
         (id, project_id, coordinator_thread_id, title, goal, template, status,
          permission_envelope_json, revision, plan_version, linked_pr_urls_json, hold,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateExecutionPlanApproved = w.prepare(
      `UPDATE execution_plans
       SET status = 'running', revision = ?, permission_envelope_json = ?, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateExecutionPlanStatus = w.prepare(
      `UPDATE execution_plans SET status = ?, updated_at = ?,
       hold = CASE WHEN ? IN ('completed', 'cancelled') THEN 0 ELSE hold END WHERE id = ? RETURNING *`,
    );
    this.stmtSelectExecutionPlan = w.prepare(`SELECT * FROM execution_plans WHERE id = ?`);
    this.stmtDeleteExecutionPlanNodes = w.prepare(
      `DELETE FROM execution_plan_nodes WHERE plan_id = ?`,
    );
    this.stmtUpsertExecutionPlanNode = w.prepare(
      `INSERT OR REPLACE INTO execution_plan_nodes
         (plan_id, node_id, stage, title, prompt, repo_id, depends_on_json,
          scope_hints_json, lock_upstream_tests, locked_test_paths_json,
          requested_slot, assigned_thread_id, status, verified_run_id,
          proof_mode, repro_command_ids_json, synthesized_for_node_id, max_review_rounds,
          review_repair_remaining, rejected_head_tree_hashes_json, pending_repair_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtSelectExecutionPlanNodes = w.prepare(
      `SELECT * FROM execution_plan_nodes WHERE plan_id = ? ORDER BY rowid ASC`,
    );
    this.stmtUpsertRoutingOutcome = w.prepare(
      `INSERT INTO routing_outcomes
         (id, project_id, repo_id, thread_id, slot, profile_id, engine, family,
          first_pass_verified, repair_attempts, final_verified, adopted,
          arena_group_id, recorded_at, actual_model, actual_effort, review_reject_count,
          source, first_pass_reviewed, final_review_verdict, target_tree_hash, review_cycle_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         project_id = excluded.project_id,
         repo_id = excluded.repo_id,
         thread_id = excluded.thread_id,
         slot = excluded.slot,
         profile_id = excluded.profile_id,
         engine = excluded.engine,
         family = excluded.family,
         first_pass_verified = excluded.first_pass_verified,
         repair_attempts = excluded.repair_attempts,
         final_verified = excluded.final_verified,
         adopted = excluded.adopted,
         arena_group_id = excluded.arena_group_id,
         recorded_at = excluded.recorded_at,
         actual_model = excluded.actual_model,
         actual_effort = excluded.actual_effort,
         review_reject_count = excluded.review_reject_count,
         source = excluded.source,
         first_pass_reviewed = excluded.first_pass_reviewed,
         final_review_verdict = excluded.final_review_verdict,
         target_tree_hash = excluded.target_tree_hash,
         review_cycle_json = excluded.review_cycle_json`,
    );
    this.stmtUpsertIntegrationTrain = w.prepare(
      `INSERT INTO integration_trains
         (id, project_id, repo_id, plan_id, target_node_id, members_json,
          base_ref, base_sha, combined_tree_hash, verified_commit_sha,
          verification_run_id, spec_hash, adoptable, conflicting_thread_id,
          conflicting_files_json, pr_url, adopted_commit, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         plan_id = excluded.plan_id,
         target_node_id = excluded.target_node_id,
         members_json = excluded.members_json,
         base_ref = excluded.base_ref,
         base_sha = excluded.base_sha,
         combined_tree_hash = excluded.combined_tree_hash,
         verified_commit_sha = excluded.verified_commit_sha,
         verification_run_id = excluded.verification_run_id,
         spec_hash = excluded.spec_hash,
         adoptable = excluded.adoptable,
         conflicting_thread_id = excluded.conflicting_thread_id,
         conflicting_files_json = excluded.conflicting_files_json,
         pr_url = excluded.pr_url,
         adopted_commit = excluded.adopted_commit,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    );
    this.stmtUpsertWorkspaceVerificationRun = w.prepare(
      `INSERT INTO workspace_verification_runs
         (id, project_id, thread_id, turn_id, manifest_sha256, file_count, total_bytes,
          commands_json, executed_command_ids_json, status, exit_code, failed_command_id,
          log_blob_sha256, log_digest, sandbox_mode, harvest_warnings_json, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         manifest_sha256 = excluded.manifest_sha256,
         file_count = excluded.file_count,
         total_bytes = excluded.total_bytes,
         commands_json = excluded.commands_json,
         executed_command_ids_json = excluded.executed_command_ids_json,
         status = excluded.status,
         exit_code = excluded.exit_code,
         failed_command_id = excluded.failed_command_id,
         log_blob_sha256 = excluded.log_blob_sha256,
         log_digest = excluded.log_digest,
         sandbox_mode = excluded.sandbox_mode,
         harvest_warnings_json = excluded.harvest_warnings_json,
         started_at = excluded.started_at,
         ended_at = excluded.ended_at`,
    );
    this.stmtInsertMediaArtifact = w.prepare(
      `INSERT INTO media_artifacts
         (id, project_id, repo_id, thread_id, source_kind, source_id, command_id,
          kind, relative_path, label, mime_type, byte_length, sha256,
          width, height, duration_ms, trust_level, availability, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         project_id = excluded.project_id,
         repo_id = excluded.repo_id,
         label = excluded.label,
         availability = excluded.availability`,
    );
    this.stmtEvictMediaArtifact = w.prepare(
      `UPDATE media_artifacts SET availability = 'evicted' WHERE id = ?`,
    );
    this.stmtMoveMediaArtifactsProject = w.prepare(
      `UPDATE media_artifacts SET project_id = ? WHERE thread_id = ?`,
    );

    this.txCommit = w.transaction(
      (input: EventSinkCommitInput, now: number): EventSinkCommitResult => {
        const existingReceipt = this.stmtFindReceipt.get(input.commandId) as
          | { result_seq: number }
          | undefined;
        if (existingReceipt) {
          return {
            duplicate: true,
            prevSeq: existingReceipt.result_seq,
            seq: existingReceipt.result_seq,
            events: [],
            ops: [],
          };
        }

        const prevSeqRow = this.stmtMaxProjectSeq.get(input.projectId) as
          | { max_seq: number }
          | undefined;
        const prevSeq = prevSeqRow?.max_seq ?? 0;

        const committedEvents: CommittedEventRecord[] = [];
        const ops: ProjectionOp[] = [];
        let lastSeq = prevSeq;

        for (const event of input.events) {
          const info = this.stmtInsertEvent.run(
            event.eventId,
            event.projectId,
            event.repoId,
            event.aggregateKind,
            event.aggregateId,
            event.eventType,
            event.eventVersion,
            event.commandId,
            JSON.stringify(event.payload),
            event.createdAt,
          );
          const seq = Number(info.lastInsertRowid);
          lastSeq = seq;
          committedEvents.push({ seq, event });
          this.applyProjectionAndCollectOps(event, seq, ops);
        }

        for (const effect of input.outboxEffects) {
          const effectId = effect.id;
          if (
            (effect.effectType === "START_TURN" ||
              effect.effectType === "RUN_VERIFICATION" ||
              effect.effectType === "RUN_INTEGRATION_TRAIN" ||
              effect.effectType === "RUN_WORKSPACE_VERIFICATION") &&
            (effect.idempotencyClass as string) !== "at-most-once"
          ) {
            throw new Error(
              `Invariant violation: ${effect.effectType} outbox effect ${effectId} must have idempotencyClass 'at-most-once'`,
            );
          }
          this.stmtInsertOutbox.run(
            effect.id,
            effect.projectId,
            effect.effectType,
            effect.idempotencyClass,
            JSON.stringify(effect.payload),
            lastSeq,
            now,
          );
        }

        this.stmtInsertReceipt.run(input.commandId, input.commandType, lastSeq, now);

        if (input.beforeCommitHook) {
          input.beforeCommitHook();
        }

        return {
          duplicate: false,
          prevSeq,
          seq: lastSeq,
          events: committedEvents,
          ops,
        };
      },
    );
  }

  get upcasterRegistry(): EventUpcasterRegistry {
    return this.upcasters;
  }

  // 通常起動で再評価した対象だけ、以降の配送コミットで記録を消費する。
  trackEvaluatedV21Wakeups(projectIds: readonly string[]): void {
    for (const projectId of projectIds) {
      this.evaluatedV21Wakeups.add(projectId);
      this.db.clearV21WakeupIfDrained(projectId);
    }
  }

  commit(input: EventSinkCommitInput): EventSinkCommitResult {
    return this.txCommit(input, input.now ?? Date.now());
  }

  /** 所属変更を含む全体の再構築では null を渡し、全購読先を seq 順に再生する。 */
  readUpcastedEvents(projectId: string | null, afterSeq = 0): UpcastedStoredEvent[] {
    const rawEvents = this.db.readEventsSince(projectId, afterSeq);
    return rawEvents.map((row) => {
      const parsedPayload: unknown = JSON.parse(row.payloadJson);
      const upcasted = this.upcasters.upcast(row.eventType, row.eventVersion, parsedPayload);
      return {
        seq: row.seq,
        eventId: row.eventId,
        projectId: row.projectId,
        repoId: row.repoId,
        aggregateKind: row.aggregateKind,
        aggregateId: row.aggregateId,
        eventType: row.eventType,
        eventVersion: upcasted.eventVersion,
        commandId: row.commandId,
        createdAt: row.createdAt,
        payload: upcasted.payload,
      };
    });
  }

  private mapThreadRow(row: Record<string, unknown> | undefined): Thread | null {
    if (!row) {
      return null;
    }
    let conflictThreadIds: string[] = [];
    const rawConflicts = row.conflict_thread_ids_json;
    if (typeof rawConflicts === "string" && rawConflicts !== "[]" && rawConflicts.length > 2) {
      try {
        const parsed: unknown = JSON.parse(rawConflicts);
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
    let usedFamilies: ModelFamily[] | null = null;
    if (typeof row.used_families_json === "string" && row.used_families_json.length > 0) {
      try {
        const parsedFamilies: unknown = JSON.parse(row.used_families_json);
        if (Array.isArray(parsedFamilies)) {
          const valid = parsedFamilies.filter(
            (v): v is ModelFamily =>
              v === "anthropic" || v === "openai" || v === "google" || v === "xai",
          );
          if (valid.length > 0) {
            usedFamilies = valid;
          }
        }
      } catch {
        usedFamilies = null;
      }
    }
    return {
      ...libraryFields(row),
      id: String(row.id),
      projectId: row.project_id === null ? CHAT_SCOPE : String(row.project_id),
      ...(row.role === "chat"
        ? { repoId: null, chatContextStart: Number(row.chat_context_start ?? 0) }
        : {}),
      role: row.role as Thread["role"],
      ...(row.role === "worker" ? { repoId: (row.repo_id as string | null) ?? null } : {}),
      origin: row.origin as Thread["origin"],
      arenaGroupId: (row.arena_group_id as string | null) ?? null,
      parentThreadId: (row.parent_thread_id as string | null) ?? null,
      forkFromSeq: (row.fork_from_seq as number | null) ?? null,
      title: String(row.title),
      preferredEngine: row.preferred_engine as Thread["preferredEngine"],
      preferredModel: (row.preferred_model as string | null) ?? null,
      preferredEffort: (row.preferred_effort as string | null) ?? null,
      status: row.status as Thread["status"],
      permissionMode: isPermissionMode(row.permission_mode) ? row.permission_mode : null,
      queuedPrompt:
        typeof row.queued_prompt_json === "string" ? JSON.parse(row.queued_prompt_json) : null,
      startup: typeof row.startup_json === "string" ? JSON.parse(row.startup_json) : null,
      ...(typeof row.additional_write_repo_ids_json === "string"
        ? { additionalWriteRepoIds: JSON.parse(row.additional_write_repo_ids_json) as string[] }
        : {}),
      ...(Number(row.read_only ?? 0) !== 0 ? { readOnly: true } : {}),
      ...(row.requires_worktree ? { requiresWorktree: true } : {}),
      ...(Number(row.requires_detached_worktree ?? 0) !== 0
        ? { requiresDetachedWorktree: true }
        : {}),
      ...(routing !== null ? { routing } : {}),
      ...(usedFamilies !== null ? { usedFamilies } : {}),
      remindAt: (row.remind_at as number | null) ?? null,
      ...(row.scheduled_by === "coordinator"
        ? { scheduledBy: "coordinator" as const }
        : row.scheduled_by === "user"
          ? { scheduledBy: "user" as const }
          : {}),
      ...(row.remind_note !== undefined
        ? { remindNote: (row.remind_note as string | null) ?? null }
        : {}),
      finishSummary: (row.finish_summary as string | null) ?? null,
      finishNextSteps: (row.finish_next_steps as string | null) ?? null,
      latestCheckpointSummary: (row.latest_checkpoint_summary as string | null) ?? null,
      latestCheckpointRef: (row.latest_checkpoint_ref as string | null) ?? null,
      conflictThreadIds,
      repairAttemptsSinceUser: Number(row.repair_attempts_since_user ?? 0),
      pendingVerificationTurnId: (row.pending_verification_turn_id as string | null) ?? null,
      planId: (row.plan_id as string | null) ?? null,
      planNodeId: (row.plan_node_id as string | null) ?? null,
      revision: Number(row.revision),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private readThreadProjection(threadId: string): Thread | null {
    return this.mapThreadRow(
      this.stmtSelectThread.get(threadId) as Record<string, unknown> | undefined,
    );
  }

  private saveTurnAttention(
    payload: import("@anyprojects/contracts").TurnAttention & { turnId: string },
  ) {
    const { disposition, dispositionHeadline, dispositionReason, madeProgress } = payload;
    if (disposition !== undefined)
      this.db.writer
        .prepare(
          "UPDATE turns SET attention_json=json_set(json_patch(coalesce(attention_json,'{}'),?),'$.disposition',?,'$.dispositionHeadline',?,'$.dispositionReason',?) WHERE id=?",
        )
        .run(
          JSON.stringify({ reportedTokens: payload.reportedTokens, madeProgress }),
          disposition,
          dispositionHeadline ?? null,
          dispositionReason ?? null,

          payload.turnId,
        );
  }
  private mapTurnRow(row: Record<string, unknown> | undefined): Turn | null {
    if (!row) {
      return null;
    }
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      engineSessionId: (row.engine_session_id as string | null) ?? null,
      triggerKind: row.trigger_kind as Turn["triggerKind"],
      trustLevel: row.trust_level as Turn["trustLevel"],
      status: row.status as Turn["status"],
      preambleBlobSha256: (row.preamble_blob_sha256 as string | null) ?? null,
      startCheckpointRef: (row.start_checkpoint_ref as string | null) ?? null,
      ...(typeof row.attention_json === "string" ? JSON.parse(row.attention_json) : {}),
      endCheckpointRef: (row.end_checkpoint_ref as string | null) ?? null,
      errorKind: (row.error_kind as string | null) ?? null,
      errorDetail: (row.error_detail as string | null) ?? null,
      startedAt: Number(row.started_at),
      endedAt: (row.ended_at as number | null) ?? null,
      ...(row.execution_engine
        ? {
            executionEngine: row.execution_engine as EngineId,
            executionModel: (row.execution_model as string | null) ?? null,
            executionEffort: (row.execution_effort as string | null) ?? null,
          }
        : {}),
    };
  }

  private mapToolCallRow(row: Record<string, unknown> | undefined): ToolCallItem | null {
    if (!row) {
      return null;
    }
    return {
      kind: "toolCall",
      id: String(row.id),
      threadId: String(row.thread_id),
      turnId: String(row.turn_id),
      acpToolCallId: String(row.acp_tool_call_id),
      toolName: String(row.tool_name),
      toolKind: String(row.tool_kind),
      status: row.status as ToolCallItem["status"],
      inputSummary: String(row.input_summary),
      failureAttribution:
        typeof row.failure_attribution_json === "string"
          ? JSON.parse(row.failure_attribution_json)
          : null,
      outputSummary: (row.output_summary as string | null) ?? null,
      outputBlobSha256: (row.output_blob_sha256 as string | null) ?? null,
      ordinal: Number(row.ordinal),
      createdAt: Number(row.created_at),
    };
  }

  private mapPermissionRow(row: Record<string, unknown> | undefined): Permission | null {
    if (!row) {
      return null;
    }
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      turnId: String(row.turn_id),
      engineGeneration: Number(row.engine_generation),
      acpRequestId: String(row.acp_request_id),
      toolName: String(row.tool_name),
      toolKind: String(row.tool_kind),
      inputSummary: String(row.input_summary),
      status: row.status as Permission["status"],
      createdAt: Number(row.created_at),
      resolvedAt: (row.resolved_at as number | null) ?? null,
      ...(row.privileged === 1 ? { privileged: true } : {}),
      ...mapPermissionPhase5Fields({
        trust_level: (row.trust_level as string | null | undefined) ?? null,
        origin: (row.origin as string | null | undefined) ?? null,
        subscription_id: (row.subscription_id as string | null | undefined) ?? null,
        escalation_reason_json: (row.escalation_reason_json as string | null | undefined) ?? null,
      }),
    };
  }

  private emitBtwChipOps(rows: Array<Record<string, unknown>>, ops: ProjectionOp[]): void {
    if (rows.length === 0) {
      return;
    }
    if (rows.length > 1) {
      rows.sort((a, b) => Number(a.ordinal) - Number(b.ordinal));
    }
    for (const row of rows) {
      const chip: BtwChipItem = {
        kind: "btwChip",
        id: String(row.id),
        threadId: String(row.thread_id),
        workerThreadId: String(row.worker_thread_id),
        title: String(row.title),
        readOnly: Number(row.read_only ?? 0) !== 0,
        ...(row.engine ? { engine: row.engine as EngineId } : {}),
        ...(row.status ? { status: row.status as ThreadStatus } : {}),
      };
      ops.push({ op: "btw.updated", chip });
    }
  }

  static outputHook(db: MainDb, operationId: string, stdout: string, stderr: string) {
    return () => {
      const result = db.writer
        .prepare(
          "UPDATE privileged_commands SET stdout_summary=?,stderr_summary=? WHERE operation_id=? AND status='finished'",
        )
        .run(stdout, stderr, operationId);
      if (result.changes !== 1) throw new Error("invalid_input");
    };
  }

  private applyProjectionAndCollectOps(
    event: DomainEvent,
    eventSeq: number,
    ops: ProjectionOp[],
  ): void {
    switch (event.eventType) {
      case "RepoGroupCreated":
      case "RepoGroupUpdated":
      case "GroupProjectCloseProposed":
      case "RepoGroupDispatchAccepted":
      case "RepoGroupContextUpdated":
      case "ProjectIntakeSettled":
      case "ProjectIntakeReleased":
      case "ProjectIntakeReservationCancelled":
      case "ProjectIntakeEnqueued":
      case "ProjectGroupAssigned":
      case "ProjectClosed":
        persistGroupEvent(this.db.writer, event);
        break;
      case "ProjectCreated": {
        const { project, repository, primaryThread } = event.payload;
        this.stmtInsertProject.run(
          project.id,
          project.name,
          project.defaultCoordinatorEngine,
          project.defaultWorkerEngine,
          project.autoFailoverEnabled ? 1 : 0,
          project.maxConcurrentWorkers,
          project.maxAutonomousTurns,
          project.worktreeSetupScript,
          JSON.stringify(project.worktreeCopyPaths ?? []),
          project.routingPreset ?? "balanced",
          project.requireIndependentReview === false ? 0 : 1,
          project.slotProfileOverrides ? JSON.stringify(project.slotProfileOverrides) : null,
          serializeSlotRouteOverrides(project),
          project.engineAccountOverrides ? JSON.stringify(project.engineAccountOverrides) : null,
          project.autoRepairEnabled ? 1 : 0,
          project.maxRepairAttempts ?? 2,
          project.permissionMode ?? "standard",
          project.createdAt,
          project.updatedAt,
        );
        if (repository)
          this.stmtInsertRepo.run(
            repository.id,
            repository.projectId,
            repository.rootPath,
            repository.checkoutIdentity ?? null,
            repository.kind ?? "git",
            repository.defaultBaseBranch,
            repository.isPrimary ? 1 : 0,
          );
        this.insertThreadRow(primaryThread);
        if (project.repoGroupId)
          this.db.writer
            .prepare("UPDATE projects SET repo_group_id=? WHERE id=?")
            .run(project.repoGroupId, project.id);
        if (repository?.groupRepoId)
          this.db.writer
            .prepare("UPDATE project_repositories SET group_repo_id=?,shared_write=? WHERE id=?")
            .run(repository.groupRepoId, repository.sharedWrite ? 1 : 0, repository.id);
        ops.push(
          { op: "project.upserted", project, ...(repository ? { repository } : {}) },
          { op: "thread.upserted", thread: primaryThread },
        );
        break;
      }

      case "RepositoryAttached":
      case "RepositoryDetached":
      case "FolderSharedWriteChanged":
      case "PrimaryRepositoryChanged": {
        const { repository, primaryRepoId, resetCoordinatorIds } = event.payload;
        if (event.eventType === "RepositoryAttached") {
          const result = this.stmtAttachRepo.run(
            repository.id,
            repository.projectId,
            repository.rootPath,
            repository.checkoutIdentity ?? null,
            repository.kind ?? "git",
            repository.defaultBaseBranch,
          );
          if (result.changes !== 1)
            throw new Error("Repository checkout no longer matches its registration");
          if (repository.groupRepoId)
            this.db.writer
              .prepare("UPDATE project_repositories SET group_repo_id=?,shared_write=? WHERE id=?")
              .run(repository.groupRepoId, repository.sharedWrite ? 1 : 0, repository.id);
        } else if (event.eventType === "RepositoryDetached") {
          this.stmtDetachRepo.run(repository.id);
        } else if (event.eventType === "FolderSharedWriteChanged") {
          this.stmtSharedWrite.run(repository.sharedWrite ? 1 : 0, repository.id);
        }
        this.stmtSetPrimaryRepo.run(primaryRepoId, repository.projectId, primaryRepoId);
        for (const threadId of resetCoordinatorIds) {
          const updatedRow = this.stmtResetCoordinatorCheckpoint.get(event.createdAt, threadId) as
            | Record<string, unknown>
            | undefined;
          this.stmtSupersedeActiveSessions.run(threadId);
          const removed = this.stmtDeleteWorktreesByThread.all(threadId) as {
            repo_id: string;
          }[];
          for (const row of removed) {
            ops.push({ op: "worktree.removed", threadId, repoId: row.repo_id });
          }
          const thread = this.mapThreadRow(updatedRow);
          if (thread) ops.push({ op: "thread.upserted", thread });
        }
        ops.push({
          op: "repositories.changed",
          projectId: repository.projectId,
          repositories: this.db.listRepositories(repository.projectId),
        });
        break;
      }
      case "LibraryItemChanged": {
        const { target, name, library } = event.payload;
        const result =
          target.kind === "project"
            ? this.stmtUpdateProjectLibrary.run(
                name,
                library.status,
                library.changedAt,
                library.version,
                event.createdAt,
                event.projectId,
                library.version - 1,
              )
            : target.kind === "arena"
              ? this.stmtUpdateArenaLibrary.run(
                  name,
                  library.status,
                  library.changedAt,
                  library.version,
                  event.createdAt,
                  target.arenaGroupId,
                  event.projectId,
                  library.version - 1,
                )
              : this.stmtUpdateThreadLibrary.run(
                  name,
                  library.status,
                  library.changedAt,
                  library.version,
                  event.createdAt,
                  target.threadId,
                  target.kind,
                  event.projectId === CHAT_SCOPE ? null : event.projectId,
                  library.version - 1,
                );
        if (result.changes !== 1) throw new Error("Library item changed");
        // 追加・除外をまとめた購読の再同期を Gateway が行う。Git や Worker の状態は変更しない。
        break;
      }
      case "ChatLeft":
        break;
      case "ChatMoved":
      case "MainChatMigrated": {
        const { threadId } = event.payload;
        let updatedRow: Record<string, unknown> | undefined;
        if (event.eventType === "MainChatMigrated") {
          const writer = this.db.writer;
          const { coordinator, title } = event.payload;
          this.insertThreadRow(coordinator);
          // ユーザーの履歴は元の ID に残し、管理用の参照だけ新しい Coordinator に渡す。
          updatedRow = this.stmtMigrateMainChatThread.get(title, threadId) as
            | Record<string, unknown>
            | undefined;
          this.stmtMigrateReassignInbox ??= writer.prepare(
            "UPDATE coordinator_inbox SET thread_id=? WHERE thread_id=?",
          );
          this.stmtMigrateReassignWorktrees ??= writer.prepare(
            "UPDATE thread_worktrees SET thread_id=? WHERE thread_id=?",
          );
          this.stmtMigrateReassignBtwChips ??= writer.prepare(
            "UPDATE btw_chips SET thread_id=? WHERE thread_id=?",
          );
          this.stmtMigrateReassignChildWorkers ??= writer.prepare(
            "UPDATE threads SET parent_thread_id=? WHERE parent_thread_id=? AND role='worker' AND origin!='fork'",
          );
          this.stmtMigrateSetForkSeq ??= writer.prepare(
            `UPDATE threads SET fork_from_seq=?
             WHERE parent_thread_id=? AND origin='fork' AND fork_from_seq IS NULL`,
          );
          this.stmtMigrateReassignPendingBtw ??= writer.prepare(
            `UPDATE pending_worker_launches
             SET btw_meta_json=json_set(btw_meta_json, '$.coordinatorThreadId', ?)
             WHERE project_id=? AND json_valid(btw_meta_json)
             AND json_extract(btw_meta_json, '$.coordinatorThreadId')=?`,
          );
          this.stmtMigrateReassignInbox.run(coordinator.id, threadId);
          this.stmtMigrateReassignWorktrees.run(coordinator.id, threadId);
          this.stmtMigrateReassignBtwChips.run(coordinator.id, threadId);
          this.stmtMigrateReassignChildWorkers.run(coordinator.id, threadId);
          this.stmtMigrateSetForkSeq.run(event.payload.historyThroughSeq, threadId);
          this.stmtMigrateReassignPendingBtw.run(coordinator.id, event.projectId, threadId);
          ops.push({ op: "thread.upserted", thread: coordinator });
        } else {
          // Lazily prepared because EventSink is constructed before migrateChatThreads adds chat_context_start on legacy DBs.
          this.stmtMoveChat ??= this.db.writer.prepare(
            `UPDATE threads
             SET project_id = ?, chat_context_start = ?, revision = revision + 1, updated_at = ?
             WHERE id = ? AND role = 'chat' AND project_id IS ?
             RETURNING *`,
          );
          updatedRow = this.stmtMoveChat.get(
            event.projectId === CHAT_SCOPE ? null : event.projectId,
            event.payload.chatContextStart,
            event.createdAt,
            threadId,
            event.payload.previousProjectId,
          ) as Record<string, unknown> | undefined;
          if (!updatedRow) throw new Error("Chat membership has changed");
          this.db.writer
            .prepare(
              "UPDATE prompt_attachments SET project=? WHERE thread=? AND project=? AND id IN (SELECT json_extract(j.value,'$.id') FROM messages m,json_each(m.attachments_json) j WHERE m.thread_id=? UNION ALL SELECT json_extract(j.value,'$.id') FROM threads t,json_each(t.queued_prompt_json,'$.attachments') j WHERE t.id=?)",
            )
            .run(
              event.projectId,
              threadId,
              event.payload.previousProjectId ?? CHAT_SCOPE,
              threadId,
              threadId,
            );
          this.db.writer
            .prepare("UPDATE html_artifacts SET project_id=? WHERE thread_id=?")
            .run(event.projectId, threadId);
          this.db.writer
            .prepare("UPDATE surface_drafts SET project_id=? WHERE thread_id=?")
            .run(event.projectId, threadId);
          this.db.writer
            .prepare("UPDATE privileged_commands SET project_id = ? WHERE thread_id = ?")
            .run(event.projectId, threadId);
          this.stmtMoveMediaArtifactsProject.run(
            event.projectId === CHAT_SCOPE ? null : event.projectId,
            threadId,
          );
        }
        this.stmtSupersedeActiveSessions.run(threadId);
        const thread = this.mapThreadRow(updatedRow);
        if (thread) ops.push({ op: "thread.upserted", thread });
        break;
      }
      case "ThreadCreated": {
        this.insertThreadRow(event.payload.thread);
        if (event.payload.thread.id === `triage:${event.projectId}`) {
          this.db.writer
            .prepare(
              "UPDATE threads SET library_status='archived',library_changed_at=?,library_version=1 WHERE id=?",
            )
            .run(event.createdAt, event.payload.thread.id);
          break;
        }
        ops.push({ op: "thread.upserted", thread: event.payload.thread });
        break;
      }

      case "ThreadNextPromptChanged":
      case "ThreadStartupChanged": {
        const [column, value] =
          event.eventType === "ThreadNextPromptChanged"
            ? (["queued_prompt_json", event.payload.queuedPrompt] as const)
            : (["startup_json", event.payload.startup] as const);
        const row = this.db.writer
          .prepare(
            `UPDATE threads SET ${column}=?, revision=revision+1, updated_at=? WHERE id=? RETURNING *`,
          )
          .get(value ? JSON.stringify(value) : null, event.createdAt, event.payload.threadId);
        const thread = this.mapThreadRow(row as Record<string, unknown> | undefined);
        if (thread) ops.push({ op: "thread.upserted", thread });
        break;
      }
      case "ThreadPermissionModeUpdated": {
        const updated = this.mapThreadRow(
          this.stmtUpdateThreadPermissionMode.get(
            event.payload.permissionMode,
            event.createdAt,
            event.payload.threadId,
          ) as Record<string, unknown> | undefined,
        );
        if (updated) ops.push({ op: "thread.upserted", thread: updated });
        break;
      }
      case "ThreadEngineSwitched": {
        const prev = this.readThreadProjection(event.payload.threadId);
        let nextFamiliesJson: string | null = null;
        if (prev) {
          const mergedFamilies = new Set<ModelFamily>(prev.usedFamilies ?? []);
          mergedFamilies.add(inferModelFamily(prev.preferredEngine, prev.preferredModel));
          mergedFamilies.add(inferModelFamily(event.payload.engine, event.payload.model));
          nextFamiliesJson = JSON.stringify(Array.from(mergedFamilies));
        }
        const updatedRow = this.stmtUpdateThreadEngine.get(
          event.payload.engine,
          event.payload.model,
          event.payload.effort,
          nextFamiliesJson,
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        const chipRows = this.stmtUpdateBtwChipsEngineByWorker.all(
          event.payload.engine,
          event.payload.threadId,
        ) as Array<Record<string, unknown>>;
        this.emitBtwChipOps(chipRows, ops);
        break;
      }

      case "ThreadStatusChanged": {
        if (event.payload.status === "archived")
          this.db.writer
            .prepare(
              "UPDATE engine_sessions SET status='closed' WHERE thread_id=? AND status='active'",
            )
            .run(event.payload.threadId);
        const updatedRow = this.stmtUpdateThreadStatus.get(
          event.payload.status,
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        this.syncBtwChipStatusProjection(event.payload.threadId, event.payload.status, ops);
        break;
      }

      case "TurnRequested": {
        const { turn, surfaceSubmission } = event.payload;
        if (surfaceSubmission) {
          const { surfaceId, revision } = surfaceSubmission;
          this.db.writer
            .prepare(
              "UPDATE html_artifacts SET submitted_revision=? WHERE thread_id=? AND surface_id=?",
            )
            .run(revision, turn.threadId, surfaceId);
          const surface = this.db.latestSurface({
            threadId: turn.threadId,
            projectId: event.projectId,
            surfaceId,
          });
          if (surface) ops.push({ op: "htmlArtifact.presented", item: surface.item });
        }
        this.stmtInsertTurn.run(
          turn.id,
          turn.threadId,
          turn.engineSessionId,
          turn.triggerKind,
          turn.trustLevel,
          turn.status,
          turn.ordinal ?? null,
          turn.preambleBlobSha256,
          turn.startCheckpointRef,
          turn.endCheckpointRef,
          turn.errorKind,
          turn.errorDetail,
          turn.startedAt,
          turn.endedAt,
          turn.executionEngine ?? null,
          turn.executionModel ?? null,
          turn.executionEffort ?? null,
        );
        if (turn.backgroundSources || turn.backgroundParentId)
          this.db.writer.prepare("UPDATE turns SET attention_json=? WHERE id=?").run(
            JSON.stringify({
              backgroundSources: turn.backgroundSources,
              backgroundParentId: turn.backgroundParentId,
              progressBaseline: turn.progressBaseline,
            }),
            turn.id,
          );
        if (turn.threadId !== `triage:${event.projectId}`) ops.push({ op: "turn.upserted", turn });
        if (turn.triggerKind === "user") {
          const resetRow = this.stmtResetThreadRepairAttempts.get(event.createdAt, turn.threadId) as
            | Record<string, unknown>
            | undefined;
          const resetThread = this.mapThreadRow(resetRow);
          if (resetThread) {
            ops.push({ op: "thread.upserted", thread: resetThread });
          }
        }
        break;
      }

      case "TurnDispatched": {
        // 経路のない旧形式のイベントでは、作成時の記録を残す。
        const hasRoute = event.payload.executionEngine ? 1 : 0;
        const updatedRow = this.stmtUpdateTurnDispatched.get(
          event.payload.engineSessionId,
          event.payload.startCheckpointRef,
          event.payload.preambleBlobSha256,
          hasRoute,
          event.payload.executionEngine ?? null,
          hasRoute,
          event.payload.executionModel ?? null,
          hasRoute,
          event.payload.executionEffort ?? null,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapTurnRow(updatedRow);
        if (updated && updated.threadId !== `triage:${event.projectId}`) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnStreaming": {
        const updatedRow = this.stmtUpdateTurnStreaming.get(event.payload.turnId) as
          | Record<string, unknown>
          | undefined;
        const updated = this.mapTurnRow(updatedRow);
        if (updated && updated.threadId !== `triage:${event.projectId}`) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnUsageRecorded":
      case "TurnDispositionDeclared":
      case "BackgroundTurnFeedbackRecorded": {
        const row = this.db.writer
          .prepare(
            "UPDATE turns SET attention_json=json_patch(coalesce(attention_json,'{}'),?) WHERE id=? RETURNING *",
          )
          .get(JSON.stringify(event.payload.attention), event.payload.turnId) as
          | Record<string, unknown>
          | undefined;
        const turn = this.mapTurnRow(row);
        if (turn && turn.threadId !== `triage:${event.projectId}`)
          ops.push({ op: "turn.upserted", turn });
        break;
      }
      case "TurnCompleted": {
        this.saveTurnAttention(event.payload);
        const updatedRow = this.stmtUpdateTurnCompleted.get(
          event.payload.endCheckpointRef,
          event.payload.endedAt,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        if (event.payload.endCheckpointRef) {
          this.stmtUpdateThreadCheckpoint.run(
            event.payload.endCheckpointRef,
            event.payload.endedAt,
            event.payload.threadId,
          );
        }
        const clearedRow = this.stmtClearThreadPendingVerificationTurn.get(
          event.payload.endedAt,
          event.payload.threadId,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const clearedThread = this.mapThreadRow(clearedRow);
        if (clearedThread) {
          ops.push({ op: "thread.upserted", thread: clearedThread });
        }
        const updated = this.mapTurnRow(updatedRow);
        if (updated && updated.threadId !== `triage:${event.projectId}`) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnFailed": {
        this.saveTurnAttention(event.payload);
        const updatedRow = this.stmtUpdateTurnFailed.get(
          event.payload.errorKind,
          event.payload.errorDetail,
          event.payload.endCheckpointRef,
          event.payload.endedAt,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        if (event.payload.endCheckpointRef) {
          this.stmtUpdateThreadCheckpoint.run(
            event.payload.endCheckpointRef,
            event.payload.endedAt,
            event.payload.threadId,
          );
        }
        const clearedRow = this.stmtClearThreadPendingVerificationTurn.get(
          event.payload.endedAt,
          event.payload.threadId,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const clearedThread = this.mapThreadRow(clearedRow);
        if (clearedThread) {
          ops.push({ op: "thread.upserted", thread: clearedThread });
        }
        const updated = this.mapTurnRow(updatedRow);
        if (updated && updated.threadId !== `triage:${event.projectId}`) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnInterrupted": {
        this.saveTurnAttention(event.payload);
        const updatedRow = this.stmtUpdateTurnInterrupted.get(
          event.payload.reason,
          event.payload.endedAt,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const clearedRow = this.stmtClearThreadPendingVerificationTurn.get(
          event.payload.endedAt,
          event.payload.threadId,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const clearedThread = this.mapThreadRow(clearedRow);
        if (clearedThread) {
          ops.push({ op: "thread.upserted", thread: clearedThread });
        }
        const updated = this.mapTurnRow(updatedRow);
        if (updated && updated.threadId !== `triage:${event.projectId}`) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "MessageStarted": {
        const { item, ordinal } = event.payload;
        this.stmtInsertMessage.run(
          item.id,
          item.threadId,
          item.turnId,
          item.role,
          item.status,
          item.text,
          ordinal,
          item.createdAt ?? event.createdAt,
          item.attachments ? JSON.stringify(item.attachments) : null,
        );
        ops.push({ op: "message.started", item: { ...item, ordinal } });
        break;
      }

      case "MessageModelResolved": {
        const { messageId, model } = event.payload;
        this.db.writer
          .prepare("UPDATE messages SET model = ? WHERE id = ? AND model IS NOT ?")
          .run(model, messageId, model);
        ops.push({ op: "message.modelUpdated", id: messageId, model });
        break;
      }
      case "MessageCompleted": {
        this.stmtUpdateMessageComplete.run(
          event.payload.text,
          event.payload.model ?? null,
          event.payload.messageId,
        );
        ops.push({
          op: "message.completed",
          ...(event.payload.model ? { model: event.payload.model } : {}),
          id: event.payload.messageId,
          len: event.payload.length,
        });
        break;
      }

      case "MessageInterrupted": {
        this.stmtUpdateMessageInterrupted.run(event.payload.text, event.payload.messageId);
        ops.push({
          op: "message.interrupted",
          id: event.payload.messageId,
          text: event.payload.text,
        });
        break;
      }

      case "HtmlArtifactPresented": {
        const { item } = event.payload;
        this.stmtInsertHtmlArtifact.run(
          item.id,
          item.projectId,
          item.threadId,
          item.turnId,
          item.title,
          item.byteLength,
          item.sha256,
          Number(item.untrusted),
          item.ordinal,
          item.createdAt,
          item.kind === "interactive" ? "interactive" : "html",
          item.surfaceId ?? null,
          item.revision ?? null,
          item.submittedRevision ?? null,
        );
        ops.push({ op: "htmlArtifact.presented", item });
        break;
      }
      case "ToolCallStarted": {
        const { item, ordinal } = event.payload;
        this.stmtInsertToolCall.run(
          item.id,
          item.threadId,
          item.turnId,
          item.acpToolCallId,
          item.toolName,
          item.toolKind,
          item.status,
          item.inputSummary,
          item.outputSummary ?? null,
          item.outputBlobSha256,
          ordinal,
          item.createdAt ?? event.createdAt,
        );
        ops.push({ op: "toolCall.upserted", item: { ...item, ordinal } });
        break;
      }

      case "ToolCallUpdated": {
        const updatedRow = this.stmtUpdateToolCallMetadata.get(
          event.payload.toolName ?? null,
          event.payload.toolKind ?? null,
          event.payload.inputSummary ?? null,
          event.payload.toolCallId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapToolCallRow(updatedRow);
        if (updated) {
          ops.push({ op: "toolCall.upserted", item: updated });
        }
        break;
      }

      case "ToolCallCompleted": {
        const updatedRow = this.stmtUpdateToolCallCompleted.get(
          event.payload.status,
          event.payload.failureAttribution
            ? JSON.stringify(event.payload.failureAttribution)
            : null,
          event.payload.outputSummary ?? null,
          event.payload.outputBlobSha256,
          event.payload.toolName ?? null,
          event.payload.toolKind ?? null,
          event.payload.inputSummary ?? null,
          event.payload.toolCallId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapToolCallRow(updatedRow);
        if (updated) {
          ops.push({ op: "toolCall.upserted", item: updated });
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
        const { command } = event.payload;
        this.db.writer
          .prepare(`INSERT INTO privileged_commands(operation_id,project_id,thread_id,status,summary_json) VALUES(?,?,?,?,?)
 ON CONFLICT(operation_id) DO UPDATE SET status=excluded.status,summary_json=excluded.summary_json`)
          .run(
            command.operationId,
            command.projectId,
            command.threadId,
            command.status,
            JSON.stringify(command),
          );
        ops.push({ op: "privilegedCommand.upserted", command });
        break;
      }
      case "PermissionRequested": {
        const { permission } = event.payload;
        this.stmtInsertPermission.run(
          permission.id,
          permission.threadId,
          permission.turnId,
          permission.engineGeneration,
          permission.acpRequestId,
          permission.toolName,
          permission.toolKind,
          permission.inputSummary,
          permission.status,
          permission.createdAt,
          permission.resolvedAt,
          permission.trustLevel ?? null,
          permission.origin ?? null,
          permission.subscriptionId ?? null,
          permission.privileged ? 1 : 0,
          permission.escalationReason ? JSON.stringify(permission.escalationReason) : null,
        );
        ops.push({ op: "permission.upserted", permission });
        break;
      }

      case "PermissionResolved": {
        const updatedRow = this.stmtUpdatePermissionStatus.get(
          event.payload.decision,
          event.payload.resolvedAt,
          event.payload.permissionId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapPermissionRow(updatedRow);
        if (updated) {
          ops.push({ op: "permission.upserted", permission: updated });
        }
        break;
      }

      case "PermissionCancelled": {
        const updatedRow = this.stmtUpdatePermissionStatus.get(
          "cancelled",
          event.payload.resolvedAt,
          event.payload.permissionId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapPermissionRow(updatedRow);
        if (updated) {
          ops.push({ op: "permission.upserted", permission: updated });
        }
        break;
      }

      case "PermissionExpired": {
        const updatedRow = this.stmtUpdatePermissionStatus.get(
          "expired",
          event.payload.resolvedAt,
          event.payload.permissionId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapPermissionRow(updatedRow);
        if (updated) {
          ops.push({ op: "permission.upserted", permission: updated });
        }
        break;
      }

      case "ElicitationRequested": {
        const { elicitation } = event.payload;
        this.stmtInsertElicitation.run(
          elicitation.id,
          elicitation.threadId,
          elicitation.turnId,
          elicitation.engineGeneration,
          elicitation.acpRequestId,
          elicitation.toolCallId,
          elicitation.sourceKind,
          elicitation.delivery,
          elicitation.trustLevel,
          elicitation.subscriptionId ?? null,
          elicitation.message,
          JSON.stringify(elicitation.requestedSchema),
          elicitation.hasSecretField ? 1 : 0,
          elicitation.hasFreeformField ? 1 : 0,
          elicitation.autoResolutionAt,
          elicitation.status,
          elicitation.deliveryStatus,
          elicitation.responseAction,
          elicitation.responseContent ? JSON.stringify(elicitation.responseContent) : null,
          elicitation.createdAt,
          elicitation.resolvedAt,
        );
        ops.push({ op: "elicitation.upserted", elicitation });
        break;
      }

      case "ElicitationResolved": {
        const nextStatus =
          event.payload.action === "accept"
            ? "accepted"
            : event.payload.action === "decline"
              ? "declined"
              : "cancelled";
        const updatedRow = this.stmtUpdateElicitationResolved.get(
          nextStatus,
          event.payload.action,
          event.payload.responseContent ? JSON.stringify(event.payload.responseContent) : null,
          event.payload.resolvedAt,
          event.payload.elicitationId,
        ) as RawElicitationRow | undefined;
        if (updatedRow) {
          ops.push({ op: "elicitation.upserted", elicitation: mapElicitationRow(updatedRow) });
        }
        break;
      }

      case "ElicitationDelivered": {
        const updatedRow = this.stmtUpdateElicitationDeliveryStatus.get(
          "delivered",
          event.payload.elicitationId,
        ) as RawElicitationRow | undefined;
        if (updatedRow) {
          ops.push({ op: "elicitation.upserted", elicitation: mapElicitationRow(updatedRow) });
        }
        break;
      }

      case "ElicitationDeliveryFailed": {
        const updatedRow = this.stmtUpdateElicitationDeliveryStatus.get(
          event.payload.deliveryStatus ?? "failed",
          event.payload.elicitationId,
        ) as RawElicitationRow | undefined;
        if (updatedRow) {
          ops.push({ op: "elicitation.upserted", elicitation: mapElicitationRow(updatedRow) });
        }
        break;
      }

      case "ElicitationCancelled": {
        const updatedRow = this.stmtUpdateElicitationStatus.get(
          "cancelled",
          event.payload.resolvedAt,
          event.payload.elicitationId,
        ) as RawElicitationRow | undefined;
        if (updatedRow) {
          ops.push({ op: "elicitation.upserted", elicitation: mapElicitationRow(updatedRow) });
        }
        break;
      }

      case "ElicitationExpired": {
        const updatedRow = this.stmtUpdateElicitationStatus.get(
          "expired",
          event.payload.resolvedAt,
          event.payload.elicitationId,
        ) as RawElicitationRow | undefined;
        if (updatedRow) {
          ops.push({ op: "elicitation.upserted", elicitation: mapElicitationRow(updatedRow) });
        }
        break;
      }

      case "WorktreeCreated": {
        const { worktree } = event.payload;
        this.stmtUpsertWorktree.run(
          worktree.threadId,
          worktree.repoId,
          worktree.worktreePath,
          worktree.branchName,
          worktree.baseBranch,
          worktree.baseRemoteRef ?? null,
          worktree.baseCommit,
        );
        ops.push({ op: "worktree.created", worktree });
        break;
      }

      case "WorktreeRemoved": {
        this.stmtDeleteWorktree.run(event.payload.threadId, event.payload.repoId);
        ops.push({
          op: "worktree.removed",
          threadId: event.payload.threadId,
          repoId: event.payload.repoId,
        });
        break;
      }

      case "ConflictsUpdated": {
        const conflictIds = [...new Set(event.payload.conflicts.map((c) => c.conflictingThreadId))];
        const updatedRow = this.stmtUpdateThreadConflicts.get(
          JSON.stringify(conflictIds),
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        ops.push({
          op: "conflicts.updated",
          threadId: event.payload.threadId,
          conflicts: event.payload.conflicts,
        });
        if (updated) {
          ops.push({
            op: "thread.upserted",
            thread: { ...updated, conflictDetails: event.payload.conflicts },
          });
        }
        break;
      }

      case "WorkRequestUpserted": {
        const r = event.payload.workRequest;
        this.db.writer
          .prepare(
            "INSERT INTO work_requests(id,project_id,data_json) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json",
          )
          .run(r.id, r.projectId, JSON.stringify(r));
        break;
      }
      case "CoordinatorPromptIntakeUpserted": {
        const p = event.payload.intake;
        this.db.writer
          .prepare(
            "INSERT INTO coordinator_prompt_intakes(user_message_id,project_id,data_json) VALUES (?,?,?) ON CONFLICT(user_message_id) DO UPDATE SET data_json=excluded.data_json",
          )
          .run(p.userMessageId, p.projectId, JSON.stringify(p));
        break;
      }
      case "PullRequestMerged": {
        ops.push({ op: "pr.created", pr: event.payload.pr });
        break;
      }
      case "PullRequestCreated": {
        const { pr } = event.payload;
        const existingTask = this.stmtFindTaskByThread.get(pr.threadId) as
          | { id: string }
          | undefined;
        const taskId = existingTask?.id ?? pr.threadId;
        if (!existingTask) {
          this.stmtInsertTaskForPr.run(
            taskId,
            event.projectId,
            pr.title,
            pr.threadId,
            pr.createdAt,
            pr.createdAt,
          );
        }
        this.stmtUpsertTaskPr.run(taskId, pr.repoId, pr.prUrl);
        ops.push({ op: "pr.created", pr });
        break;
      }

      case "TaskUpserted": {
        const { task } = event.payload;
        this.stmtUpsertTask.run(
          task.id,
          task.projectId,
          task.title,
          task.assignedThreadId,
          task.arenaGroupId,
          task.status,
          task.createdAt,
          task.updatedAt,
        );
        ops.push({ op: "task.upserted", task });
        break;
      }

      case "WorkerFinished": {
        let updatedRow = this.stmtUpdateThreadFinished.get(
          event.payload.summary,
          event.payload.nextSteps,
          event.payload.revision,
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        if (
          event.payload.status === "done" &&
          event.payload.turnId !== null &&
          typeof updatedRow?.repo_id === "string" &&
          this.repoHasVerificationCommands(updatedRow.repo_id)
        ) {
          updatedRow = this.stmtUpdateThreadPendingVerificationTurn.get(
            event.payload.turnId,
            event.createdAt,
            event.payload.threadId,
          ) as Record<string, unknown> | undefined;
        }
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        break;
      }

      case "WorkerCheckpointRecorded": {
        const updatedRow = this.stmtUpdateThreadCheckpointSummary.get(
          event.payload.summary,
          event.payload.nextSteps,
          event.payload.revision,
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        break;
      }

      case "SharedContextCurationProposalUpserted":
      case "SharedContextCurated":
      case "SharedContextCurationReverted": {
        const { proposal } = event.payload;
        const record =
          event.eventType === "SharedContextCurationProposalUpserted" ? null : event.payload.record;
        this.stmtCuration.run(
          event.projectId,
          proposal.id,
          JSON.stringify(proposal),
          proposal.status,
          record?.overallVersion ?? null,
          record ? JSON.stringify(record) : null,
        );
        if (event.eventType === "SharedContextCurationProposalUpserted") {
          ops.push({ op: "context.curationProposalUpserted", proposal });
          break;
        }
        const { architecture, entries } = event.payload;
        if (architecture)
          this.stmtUpsertSharedContextDoc.run(
            event.projectId,
            "architecture",
            architecture.version,
            JSON.stringify(architecture.sections),
            event.createdAt,
          );
        for (const entry of entries)
          this.stmtRetire.run(
            entry.status ?? "active",
            entry.retiredReason ?? null,
            entry.absorbedInto ?? null,
            entry.retiredAtVersion ?? null,
            event.projectId,
            entry.id,
          );
        ops.push({ op: "context.curated", change: event.payload });
        break;
      }
      case "SharedContextDocUpdated": {
        const { doc, overallVersion } = event.payload;
        this.stmtUpsertSharedContextDoc.run(
          doc.projectId,
          doc.docName,
          doc.version,
          JSON.stringify(doc.sections),
          doc.updatedAt ?? event.createdAt,
        );
        ops.push({ op: "context.docUpdated", doc, overallVersion });
        break;
      }

      case "SharedContextEntryAppended": {
        const { entry, docVersion, overallVersion } = event.payload;
        this.stmtInsertSharedContextEntry.run(
          entry.id,
          entry.projectId,
          entry.docName,
          entry.authorRole,
          entry.sourceThreadId,
          entry.title,
          entry.body,
          entry.versionAdded,
          entry.createdAt,
        );
        this.stmtUpsertSharedContextDoc.run(
          entry.projectId,
          entry.docName,
          docVersion,
          "[]",
          entry.createdAt,
        );
        ops.push({ op: "context.entryAppended", entry, docVersion, overallVersion });
        break;
      }

      case "SharedContextProposalUpserted": {
        const { proposal } = event.payload;
        this.stmtUpsertSharedContextProposal.run(
          proposal.id,
          proposal.projectId,
          proposal.workerThreadId,
          proposal.targetDoc,
          proposal.title,
          proposal.body,
          proposal.status,
          proposal.createdAt,
        );
        ops.push({ op: "context.proposalUpserted", proposal });
        break;
      }

      case "InboxItemEnqueued": {
        const { item, supersededItemIds, pendingCount } = event.payload;
        for (const oldId of supersededItemIds) {
          this.stmtSupersedeInboxItem.run(oldId);
        }
        this.stmtInsertInboxItem.run(
          item.id,
          item.threadId,
          item.kind,
          item.refId,
          item.refRev,
          item.wakes ? 1 : 0,
          item.trustLevel,
          item.status,
          item.deliveredTurnId,
          item.createdSeq > 0 ? item.createdSeq : eventSeq,
          item.summary ?? null,
        );
        const workerNotice = item.kind === "worker_question" || item.kind === "worker_finished";
        if (item.subscriptionId || item.scheduledBy || workerNotice)
          this.db.writer.prepare("UPDATE coordinator_inbox SET trigger_json=? WHERE id=?").run(
            JSON.stringify({
              subscriptionId: item.subscriptionId,
              scheduledBy: item.scheduledBy,
              causeKey: item.causeKey,
              receivedSource: item.receivedSource,
              receivedAt: item.receivedAt ?? (workerNotice ? event.createdAt : undefined),
              coalescedFromIds: item.coalescedFromIds,
              failure: item.failure,
            }),
            item.id,
          );
        ops.push({ op: "inbox.summaryUpdated", threadId: item.threadId, pendingCount });
        break;
      }

      case "InboxBatchDelivered": {
        const { threadId, turnId, itemIds, pendingCount } = event.payload;
        for (const id of itemIds) {
          this.stmtDeliverInboxItem.run(turnId, id);
          this.db.writer
            .prepare(
              "UPDATE project_intakes SET delivered_turn_id=? WHERE id=? AND coordinator_thread_id=? AND delivered_turn_id IS NULL AND COALESCE(hold_status,'ready') IN ('ready','released')",
            )
            .run(turnId, id, threadId);
        }
        if (this.evaluatedV21Wakeups.has(event.projectId)) {
          this.db.clearV21WakeupIfDrained(event.projectId);
        }
        ops.push({ op: "inbox.summaryUpdated", threadId, pendingCount });
        break;
      }

      case "InboxBatchRequeued": {
        const { threadId, itemIds, pendingCount } = event.payload;
        for (const id of itemIds) {
          this.stmtRequeueInboxItem.run(id);
        }
        ops.push({ op: "inbox.summaryUpdated", threadId, pendingCount });
        break;
      }

      case "AutonomousLoopPaused": {
        ops.push({
          op: "autonomous.changed",
          paused: true,
          consecutiveTurns: event.payload.consecutiveTurns,
          maxAutonomousTurns: event.payload.maxAutonomousTurns,
          reason: event.payload.reason,
        });
        break;
      }

      case "AutonomousLoopResumed": {
        ops.push({
          op: "autonomous.changed",
          paused: false,
          consecutiveTurns: event.payload.consecutiveTurns,
        });
        break;
      }

      case "CoordinatorViolationRecorded": {
        ops.push({
          op: "coordinator.violationRecorded",
          violation: event.payload.violation,
        });
        break;
      }

      case "ProjectSettingsUpdated": {
        const { project } = event.payload;
        this.stmtUpdateProjectSettings.run(
          project.autoFailoverEnabled ? 1 : 0,
          project.worktreeSetupScript,
          JSON.stringify(project.worktreeCopyPaths ?? []),
          project.maxConcurrentWorkers,
          project.maxAutonomousTurns,
          project.routingPreset ?? "balanced",
          project.requireIndependentReview === false ? 0 : 1,
          project.slotProfileOverrides ? JSON.stringify(project.slotProfileOverrides) : null,
          serializeSlotRouteOverrides(project),
          project.engineAccountOverrides ? JSON.stringify(project.engineAccountOverrides) : null,
          project.autoRepairEnabled ? 1 : 0,
          project.maxRepairAttempts ?? 2,
          project.permissionMode ?? "standard",
          project.updatedAt,
          project.id,
        );
        ops.push({ op: "project.upserted", project });
        break;
      }

      case "BtwSpawned": {
        const { chip, ordinal } = event.payload;
        this.stmtUpsertBtwChip.run(
          chip.id,
          event.projectId,
          chip.threadId,
          chip.workerThreadId,
          chip.title,
          chip.readOnly ? 1 : 0,
          chip.engine ?? null,
          chip.status ?? null,
          ordinal,
          event.createdAt,
        );
        ops.push({ op: "btw.spawned", chip });
        break;
      }

      case "ArenaStarted":
      case "ArenaUpdated":
      case "ArenaWinnerAdopted":
      case "ArenaDiscarded": {
        const { arena } = event.payload;
        this.upsertArenaRow(arena);
        ops.push({ op: "arena.upserted", arena });
        break;
      }

      case "ReminderScheduled": {
        const updatedRow = this.stmtUpdateThreadReminderScheduled.get(
          event.payload.remindAt,
          event.payload.note,
          event.payload.scheduledBy ?? "user",
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
          this.syncBtwChipStatusProjection(event.payload.threadId, updated.status, ops);
        }
        break;
      }

      case "ReminderCancelled": {
        const updatedRow = this.stmtUpdateThreadReminderCancelled.get(
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
          this.syncBtwChipStatusProjection(event.payload.threadId, updated.status, ops);
        }
        break;
      }

      case "ReminderTriggered": {
        const updatedRow = this.stmtUpdateThreadReminderTriggered.get(
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
          this.syncBtwChipStatusProjection(event.payload.threadId, updated.status, ops);
        }
        break;
      }

      case "EngineCircuitUpdated": {
        const { circuit } = event.payload;
        this.stmtUpsertEngineCircuit.run(
          circuit.engine,
          circuit.state,
          circuit.consecutiveQuotaErrors,
          circuit.openedAt,
          circuit.cooldownUntil,
          circuit.lastError,
          circuit.limitKind ?? null,
          circuit.providerResetsAt ?? null,
        );
        ops.push({ op: "circuit.updated", circuit });
        break;
      }

      case "FailoverSuggested":
      case "FailoverResolved": {
        const { suggestion } = event.payload;
        this.stmtUpsertFailoverSuggestion.run(
          suggestion.id,
          suggestion.projectId,
          suggestion.threadId,
          suggestion.failedEngine,
          suggestion.suggestedEngine,
          suggestion.reason,
          suggestion.status,
          suggestion.trustLevel ?? null,
          suggestion.createdAt,
          suggestion.resolvedAt,
        );
        ops.push({ op: "failover.upserted", suggestion });
        break;
      }

      case "WorkerRouted": {
        const prev = this.readThreadProjection(event.payload.threadId);
        let nextFamiliesJson: string | null = null;
        if (prev) {
          const mergedFamilies = new Set<ModelFamily>(prev.usedFamilies ?? []);
          mergedFamilies.add(inferModelFamily(prev.preferredEngine, prev.preferredModel));
          mergedFamilies.add(event.payload.routing.family);
          nextFamiliesJson = JSON.stringify(Array.from(mergedFamilies));
        }
        const updatedRow = this.stmtUpdateThreadRouting.get(
          JSON.stringify(event.payload.routing),
          nextFamiliesJson,
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        break;
      }

      case "SubscriptionCreated":
      case "SubscriptionUpdated": {
        const { subscription } = event.payload;
        this.upsertSubscriptionRow(subscription);
        ops.push({ op: "subscription.upserted", subscription });
        break;
      }

      case "SubscriptionDeleted": {
        const { subscriptionId } = event.payload;
        this.stmtDeleteSubscription.run(subscriptionId);
        this.stmtDeleteSubscriptionDedupe.run(subscriptionId);
        ops.push({ op: "subscription.removed", subscriptionId });
        break;
      }

      case "SubscriptionTriggered": {
        const { subscription, trigger, inboxItemId } = event.payload;
        this.upsertSubscriptionRow(subscription);
        if (inboxItemId !== null) {
          this.stmtUpsertSubscriptionDedupe.run(
            subscription.id,
            trigger.dedupeKey,
            inboxItemId,
            event.createdAt,
            eventSeq,
          );
          this.stmtIncrementSubscriptionDedupeCount.run(subscription.id);
        }
        ops.push({ op: "subscription.upserted", subscription });
        break;
      }

      case "RepositoryVerificationSpecUpdated": {
        const { spec } = event.payload;
        this.stmtUpsertVerificationSpec.run(
          spec.repoId,
          spec.projectId,
          JSON.stringify(spec.commands),
          JSON.stringify(spec.surfaceGlobs),
          JSON.stringify(spec.testGlobs),
          spec.artifactGlobs !== undefined ? JSON.stringify(spec.artifactGlobs) : null,
          spec.specHash,
          spec.updatedAt,
        );
        ops.push({ op: "verificationSpec.upserted", spec });
        break;
      }

      case "RepositoryBaseAdvanced": {
        break;
      }

      case "ManualCheckpointCaptured": {
        const updatedRow = this.stmtUpdateThreadManualCheckpoint.get(
          event.payload.checkpointRef,
          event.payload.capturedAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        break;
      }

      case "VerificationQueued":
      case "VerificationRecorded": {
        const { run } = event.payload;
        this.upsertVerificationRunRow(run);
        ops.push({ op: "verificationRun.upserted", run });
        break;
      }

      case "VerificationStarted": {
        const updatedRow = this.stmtUpdateVerificationStarted.get(
          event.payload.baseRef,
          event.payload.baseSha,
          event.payload.headTreeHash,
          event.payload.checkpointRef ?? null,
          event.payload.startedAt,
          event.payload.runId,
        ) as RawVerificationRunRow | undefined;
        if (updatedRow) {
          ops.push({ op: "verificationRun.upserted", run: mapVerificationRunRow(updatedRow) });
        }
        break;
      }

      case "VerificationApprovalRequested": {
        const { testDelta } = event.payload;
        const updatedRow = this.stmtUpdateVerificationApprovalRequested.get(
          event.payload.mergedTreeHash,
          event.payload.verifiedCommitSha,
          testDelta.verificationSurfaceTouched ? 1 : 0,
          testDelta.upstreamLockedTestsTouched ? 1 : 0,
          JSON.stringify(testDelta.touchedSurfacePaths),
          JSON.stringify(testDelta),
          event.payload.sandboxMode,
          event.payload.runId,
        ) as RawVerificationRunRow | undefined;
        if (updatedRow) {
          ops.push({ op: "verificationRun.upserted", run: mapVerificationRunRow(updatedRow) });
        }
        break;
      }

      case "VerificationInterrupted": {
        const updatedRow = this.stmtUpdateVerificationInterrupted.get(
          event.payload.reason,
          event.payload.endedAt,
          event.payload.runId,
        ) as RawVerificationRunRow | undefined;
        if (updatedRow) {
          ops.push({ op: "verificationRun.upserted", run: mapVerificationRunRow(updatedRow) });
        }
        break;
      }

      case "ReviewVerdictRecorded": {
        const { verdict } = event.payload;
        this.stmtUpsertReviewVerdict.run(
          verdict.id,
          verdict.projectId,
          verdict.repoId,
          verdict.reviewerThreadId,
          verdict.targetThreadId,
          verdict.targetTreeHash,
          verdict.verdict,
          verdict.independence,
          verdict.reviewerFamily,
          verdict.summary,
          JSON.stringify(verdict.findings),
          verdict.createdAt,
        );
        ops.push({ op: "reviewVerdict.recorded", verdict });
        break;
      }

      case "RepairTurnScheduled": {
        const updatedRow = this.stmtUpdateThreadRepairAttempts.get(
          event.payload.attempt,
          event.createdAt,
          event.payload.threadId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapThreadRow(updatedRow);
        if (updated) {
          ops.push({ op: "thread.upserted", thread: updated });
        }
        break;
      }

      case "RepairLoopHalted": {
        break;
      }

      case "DecisionUpserted": {
        const { decision } = event.payload;
        this.upsertDecisionRow(decision);
        ops.push({ op: "decision.upserted", decision });
        break;
      }

      case "DecisionResolved": {
        const { decision } = event.payload;
        this.upsertDecisionRow(decision);
        ops.push({ op: "decision.upserted", decision });
        if (
          decision.kind === "repair_exhausted" &&
          decision.threadId &&
          event.payload.optionId !== "dismiss"
        ) {
          const resetRow = this.stmtResetThreadRepairAttempts.get(
            event.payload.resolvedAt,
            decision.threadId,
          ) as Record<string, unknown> | undefined;
          const resetThread = this.mapThreadRow(resetRow);
          if (resetThread) {
            ops.push({ op: "thread.upserted", thread: resetThread });
          }
        }
        break;
      }

      case "DecisionInvalidated": {
        const updatedRow = this.stmtUpdateDecisionInvalidated.get(
          event.payload.status,
          event.payload.reason,
          event.payload.invalidatedAt,
          event.payload.decisionId,
        ) as RawDecisionRow | undefined;
        if (updatedRow) {
          ops.push({ op: "decision.upserted", decision: mapDecisionRow(updatedRow) });
        }
        break;
      }

      case "ExecutionPlanSubmitted": {
        const { plan, nodes } = event.payload;
        this.upsertExecutionPlanRow(plan);
        this.stmtDeleteExecutionPlanNodes.run(plan.id);
        for (const node of nodes) {
          this.upsertExecutionPlanNodeRow(node, event.createdAt, ops);
        }
        ops.push({ op: "plan.upserted", plan, nodes });
        break;
      }

      case "ExecutionPlanApproved": {
        const updatedPlanRow = this.stmtUpdateExecutionPlanApproved.get(
          event.payload.revision,
          JSON.stringify(event.payload.permissionEnvelope),
          event.payload.approvedAt,
          event.payload.planId,
        ) as RawExecutionPlanRow | undefined;
        if (updatedPlanRow) {
          const plan = mapExecutionPlanRow(updatedPlanRow);
          const nodes = this.readExecutionPlanNodes(plan.id);
          ops.push({ op: "plan.upserted", plan, nodes });
        }
        break;
      }

      case "ExecutionPlanNodeUpdated": {
        const { planId, node, planStatus } = event.payload;
        this.upsertExecutionPlanNodeRow(node, event.createdAt, ops);
        if (planStatus !== undefined) {
          this.stmtUpdateExecutionPlanStatus.run(planStatus, event.createdAt, planStatus, planId);
        }
        const planRow = this.stmtSelectExecutionPlan.get(planId) as RawExecutionPlanRow | undefined;
        if (planRow) {
          const plan = mapExecutionPlanRow(planRow);
          const nodes = this.readExecutionPlanNodes(planId);
          ops.push({ op: "plan.upserted", plan, nodes });
        }
        break;
      }

      case "ExecutionPlanPatched": {
        const { plan, nodes } = event.payload;
        this.upsertExecutionPlanRow(plan);
        this.stmtDeleteExecutionPlanNodes.run(plan.id);
        for (const node of nodes) {
          this.upsertExecutionPlanNodeRow(node, event.createdAt, ops);
        }
        ops.push({ op: "plan.upserted", plan, nodes });
        break;
      }

      case "RoutingOutcomeRecorded": {
        const { outcome } = event.payload;
        this.stmtUpsertRoutingOutcome.run(
          outcome.id,
          outcome.projectId,
          outcome.repoId,
          outcome.threadId,
          outcome.slot,
          outcome.profileId,
          outcome.engine,
          outcome.family,
          outcome.firstPassVerified === null ? null : outcome.firstPassVerified ? 1 : 0,
          outcome.repairAttempts,
          outcome.finalVerified === null ? null : outcome.finalVerified ? 1 : 0,
          outcome.adopted ? 1 : 0,
          outcome.arenaGroupId,
          outcome.recordedAt,
          outcome.actualModel ?? null,
          outcome.actualEffort ?? null,
          outcome.reviewRejectCount ?? 0,
          outcome.source ?? null,
          outcome.firstPassReviewed == null ? null : Number(outcome.firstPassReviewed),
          outcome.finalReviewVerdict ?? null,
          outcome.targetTreeHash ?? null,
          outcome.reviewCycle ? JSON.stringify(outcome.reviewCycle) : null,
        );
        break;
      }

      case "IntegrationTrainUpdated": {
        const { train } = event.payload;
        this.upsertIntegrationTrainRow(train);
        ops.push({ op: "integrationTrain.upserted", train });
        break;
      }

      case "WorkspaceVerificationRecorded": {
        const { run } = event.payload;
        this.upsertWorkspaceVerificationRunRow(run);
        ops.push({ op: "workspaceVerificationRun.upserted", run });
        break;
      }

      case "MediaArtifactsRecorded": {
        const { projectId, threadId, artifacts } = event.payload;
        for (const artifact of artifacts) {
          this.insertMediaArtifactRow(artifact);
        }
        if (artifacts.length > 0) {
          ops.push({ op: "mediaArtifact.recorded", projectId, threadId, artifacts });
        }
        break;
      }

      case "MediaArtifactsEvicted": {
        const { projectId, artifactIds, evictedAt, reason } = event.payload;
        for (const artifactId of artifactIds) {
          this.stmtEvictMediaArtifact.run(artifactId);
        }
        if (artifactIds.length > 0) {
          ops.push({ op: "mediaArtifact.evicted", projectId, artifactIds, evictedAt, reason });
        }
        break;
      }

      default: {
        const exhaustive: never = event;
        throw new Error(`Unhandled domain event in EventSink: ${String(exhaustive)}`);
      }
    }
  }

  private upsertSubscriptionRow(subscription: SubscriptionRecord): void {
    this.stmtUpsertSubscription.run(
      subscription.id,
      subscription.projectId,
      subscription.name,
      subscription.source,
      JSON.stringify(subscription.config),
      subscription.cursorStateJson,
      subscription.enabled ? 1 : 0,
      subscription.trustLevel,
      subscription.lastTriggeredAt,
      subscription.lastError,
      subscription.createdAt,
      subscription.updatedAt,
    );
  }

  private syncBtwChipStatusProjection(
    workerThreadId: string,
    status: ThreadStatus,
    ops: ProjectionOp[],
  ): void {
    const chipRows = this.stmtUpdateBtwChipsStatusByWorker.all(status, workerThreadId) as Array<
      Record<string, unknown>
    >;
    this.emitBtwChipOps(chipRows, ops);
  }

  private upsertArenaRow(arena: ArenaGroup): void {
    this.stmtUpsertArena.run(
      arena.id,
      arena.projectId,
      arena.repoId ?? null,
      arena.title,
      arena.prompt,
      arena.baseCommit,
      arena.contextVersion,
      arena.contextSnapshotSha256 ?? null,
      arena.sourceThreadId,
      arena.sourceSeq,
      JSON.stringify(arena.engines),
      JSON.stringify(arena.workerThreadIds),
      arena.status,
      arena.winnerThreadId,
      arena.dedupKey ?? null,
      arena.createdAt,
      arena.updatedAt,
      arena.library?.status ?? "active",
      arena.library?.changedAt ?? 0,
      arena.library?.version ?? 0,
    );
  }

  private insertThreadRow(thread: Thread): void {
    const families = new Set<ModelFamily>(thread.usedFamilies ?? []);
    families.add(inferModelFamily(thread.preferredEngine, thread.preferredModel));
    if (thread.routing) {
      families.add(thread.routing.family);
    }
    this.stmtInsertThread.run(
      thread.id,
      thread.projectId === CHAT_SCOPE ? null : thread.projectId,
      thread.repoId ?? null,
      thread.role,
      thread.origin,
      thread.arenaGroupId,
      thread.parentThreadId,
      thread.forkFromSeq,
      thread.title,
      thread.preferredEngine,
      thread.preferredModel,
      thread.preferredEffort,
      thread.status,
      thread.readOnly ? 1 : 0,
      thread.additionalWriteRepoIds ? JSON.stringify(thread.additionalWriteRepoIds) : null,
      thread.permissionMode ?? null,
      thread.requiresWorktree ? 1 : 0,
      thread.requiresDetachedWorktree ? 1 : 0,
      thread.routing ? JSON.stringify(thread.routing) : null,
      JSON.stringify(Array.from(families)),
      thread.remindAt,
      thread.remindNote ?? null,
      thread.finishSummary,
      thread.finishNextSteps,
      thread.latestCheckpointSummary,
      thread.latestCheckpointRef,
      JSON.stringify(thread.conflictThreadIds),
      thread.repairAttemptsSinceUser ?? 0,
      thread.pendingVerificationTurnId ?? null,
      thread.planId ?? null,
      thread.planNodeId ?? null,
      thread.revision,
      thread.createdAt,
      thread.updatedAt,
    );
  }

  private repoHasVerificationCommands(repoId: string): boolean {
    const row = this.stmtHasVerificationCommandsForRepo.get(repoId) as
      | { commands_json: string }
      | undefined;
    if (!row) {
      return false;
    }
    try {
      const parsed: unknown = JSON.parse(row.commands_json);
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  }

  private upsertVerificationRunRow(run: VerificationRun): void {
    this.stmtUpsertVerificationRun.run(
      run.id,
      run.projectId,
      run.repoId,
      run.threadId,
      run.turnId,
      run.checkpointRef,
      run.baseRef,
      run.baseTarget ?? null,
      run.baseSha,
      run.headTreeHash,
      run.mergedTreeHash,
      run.verifiedCommitSha,
      run.specHash,
      run.requestedScope,
      run.adoptable ? 1 : 0,
      JSON.stringify(run.executedCommandIds),
      run.status,
      run.failureKind,
      run.exitCode,
      run.failedCommandId,
      run.errorKind,
      run.logBlobSha256,
      run.logDigest,
      run.testDelta.verificationSurfaceTouched ? 1 : 0,
      run.testDelta.upstreamLockedTestsTouched ? 1 : 0,
      JSON.stringify(run.testDelta.touchedSurfacePaths),
      JSON.stringify(run.testDelta),
      JSON.stringify(run.conflictingFiles),
      run.sandboxMode,
      run.envFingerprint,
      run.redGreenProof ? JSON.stringify(run.redGreenProof) : null,
      run.harvestWarnings !== undefined ? JSON.stringify(run.harvestWarnings) : null,
      run.startedAt,
      run.endedAt,
    );
  }

  private upsertDecisionRow(decision: Decision): void {
    this.stmtUpsertDecision.run(
      decision.id,
      decision.projectId === null || decision.projectId === CHAT_SCOPE ? null : decision.projectId,
      decision.threadId,
      decision.kind,
      decision.status,
      decision.trustLevel,
      decision.sourceRefId,
      decision.riskLevel ?? null,
      decision.reason ?? null,
      decision.question,
      JSON.stringify(decision.options),
      decision.recommendedOptionId,
      decision.evidence ? JSON.stringify(decision.evidence) : null,
      JSON.stringify(decision.blockingScope),
      decision.defaultOnIdle,
      decision.chosenOptionId,
      decision.responseNote,
      decision.createdAt,
      decision.resolvedAt,
    );
  }

  private upsertExecutionPlanRow(plan: ExecutionPlan): void {
    this.stmtUpsertExecutionPlan.run(
      plan.id,
      plan.projectId,
      plan.coordinatorThreadId,
      plan.title,
      plan.goal,
      plan.template,
      plan.status,
      JSON.stringify(plan.permissionEnvelope),
      plan.revision,
      plan.planVersion ?? 1,
      plan.linkedPrUrlsByRepoId ? JSON.stringify(plan.linkedPrUrlsByRepoId) : null,
      plan.hold ? 1 : 0,
      plan.createdAt,
      plan.updatedAt,
    );
  }

  private upsertExecutionPlanNodeRow(
    node: ExecutionPlanNode,
    updatedAt: number,
    ops: ProjectionOp[],
  ): void {
    this.stmtUpsertExecutionPlanNode.run(
      node.planId,
      node.nodeId,
      node.stage,
      node.title,
      node.prompt,
      node.repoId,
      JSON.stringify(node.dependsOn),
      JSON.stringify(node.scopeHints),
      node.lockUpstreamTests ? 1 : 0,
      JSON.stringify(node.lockedTestPaths),
      node.requestedSlot,
      node.assignedThreadId,
      node.status,
      node.verifiedRunId,
      node.proofMode ?? null,
      node.reproCommandIds ? JSON.stringify(node.reproCommandIds) : null,
      node.synthesizedForNodeId ?? null,
      node.maxReviewRounds ?? null,
      node.reviewRepairRemaining ?? null,
      JSON.stringify(node.rejectedHeadTreeHashes ?? []),
      node.status === "ready" ? (node.pendingRepairRunId ?? null) : null,
    );
    if (node.assignedThreadId) {
      const updatedThreadRow = this.stmtUpdateThreadPlanAssignment.get(
        node.planId,
        node.nodeId,
        updatedAt,
        node.assignedThreadId,
        node.planId,
        node.nodeId,
      ) as Record<string, unknown> | undefined;
      const updatedThread = this.mapThreadRow(updatedThreadRow);
      if (updatedThread) {
        ops.push({ op: "thread.upserted", thread: updatedThread });
      }
    }
  }

  private readExecutionPlanNodes(planId: string): ExecutionPlanNode[] {
    const rows = this.stmtSelectExecutionPlanNodes.all(planId) as RawExecutionPlanNodeRow[];
    return rows.map(mapExecutionPlanNodeRow);
  }

  private upsertIntegrationTrainRow(train: IntegrationTrain): void {
    this.stmtUpsertIntegrationTrain.run(
      train.id,
      train.projectId,
      train.repoId,
      train.planId,
      train.targetNodeId,
      JSON.stringify(train.members),
      train.baseRef,
      train.baseSha,
      train.combinedTreeHash,
      train.verifiedCommitSha,
      train.verificationRunId,
      train.specHash,
      train.adoptable ? 1 : 0,
      train.conflictingThreadId,
      JSON.stringify(train.conflictingFiles),
      train.prUrl,
      train.adoptedCommit,
      train.status,
      train.createdAt,
      train.updatedAt,
    );
  }

  private upsertWorkspaceVerificationRunRow(run: WorkspaceVerificationRun): void {
    this.stmtUpsertWorkspaceVerificationRun.run(
      run.id,
      run.projectId,
      run.threadId,
      run.turnId,
      run.manifestSha256,
      run.fileCount,
      run.totalBytes,
      JSON.stringify(run.commands),
      JSON.stringify(run.executedCommandIds),
      run.status,
      run.exitCode,
      run.failedCommandId,
      run.logBlobSha256,
      run.logDigest,
      run.sandboxMode,
      run.harvestWarnings !== undefined ? JSON.stringify(run.harvestWarnings) : null,
      run.startedAt,
      run.endedAt,
    );
  }

  private insertMediaArtifactRow(artifact: MediaArtifact): void {
    const sourceId =
      artifact.source.kind === "turn" ? artifact.source.turnId : artifact.source.runId;
    this.stmtInsertMediaArtifact.run(
      artifact.id,
      artifact.projectId === null || artifact.projectId === CHAT_SCOPE ? null : artifact.projectId,
      artifact.repoId ?? null,
      artifact.threadId,
      artifact.source.kind,
      sourceId,
      artifact.commandId ?? null,
      artifact.kind,
      artifact.relativePath,
      artifact.label ?? null,
      artifact.mimeType,
      artifact.byteLength,
      artifact.sha256,
      artifact.width ?? null,
      artifact.height ?? null,
      artifact.durationMs ?? null,
      artifact.trustLevel,
      artifact.availability,
      artifact.createdAt,
    );
  }
}
export function persistGroupEvent(db: Database.Database, event: RepoGroupEvent) {
  switch (event.eventType) {
    case "GroupProjectCloseProposed":
    case "RepoGroupDispatchAccepted":
      return; // 正本は @global のイベント
    case "RepoGroupCreated":
    case "RepoGroupUpdated": {
      const { group: g, repositories } = event.payload;
      const result = db
        .prepare(`INSERT INTO repo_groups(id,name,version,coordinator_thread_id,library_status,library_changed_at,library_version,max_concurrent_workers,permission_mode,default_coordinator_engine,default_worker_engine,routing_preset,slot_profile_overrides_json,slot_route_overrides_json,engine_account_overrides_json,worktree_setup_script,worktree_copy_paths,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,version=excluded.version,coordinator_thread_id=excluded.coordinator_thread_id,library_status=excluded.library_status,library_changed_at=excluded.library_changed_at,library_version=excluded.library_version,max_concurrent_workers=excluded.max_concurrent_workers,permission_mode=excluded.permission_mode,default_coordinator_engine=excluded.default_coordinator_engine,default_worker_engine=excluded.default_worker_engine,routing_preset=excluded.routing_preset,slot_profile_overrides_json=excluded.slot_profile_overrides_json,slot_route_overrides_json=excluded.slot_route_overrides_json,engine_account_overrides_json=excluded.engine_account_overrides_json,worktree_setup_script=excluded.worktree_setup_script,worktree_copy_paths=excluded.worktree_copy_paths,updated_at=excluded.updated_at WHERE version=excluded.version-1`)
        .run(
          g.id,
          g.name,
          g.version,
          g.coordinatorThreadId,
          g.library?.status ?? "active",
          g.library?.changedAt ?? 0,
          g.library?.version ?? 0,
          g.maxConcurrentWorkers,
          g.permissionMode ?? "standard",
          g.defaultCoordinatorEngine,
          g.defaultWorkerEngine,
          g.routingPreset ?? "balanced",
          JSON.stringify(g.slotProfileOverrides) ?? null,
          JSON.stringify(g.slotRouteOverrides) ?? null,
          JSON.stringify(g.engineAccountOverrides) ?? null,
          g.worktreeSetupScript,
          JSON.stringify(g.worktreeCopyPaths ?? []),
          g.createdAt,
          g.updatedAt,
        );
      if (!result.changes) throw new Error("Group version conflict");
      db.prepare(
        "DELETE FROM repo_group_repositories WHERE repo_group_id=? AND id NOT IN (SELECT value FROM json_each(?))",
      ).run(g.id, JSON.stringify(repositories.map((r) => r.id)));
      db.prepare(
        "UPDATE repo_group_repositories SET is_primary=0 WHERE repo_group_id=? AND is_primary=1",
      ).run(g.id);
      const put =
        db.prepare(`INSERT INTO repo_group_repositories(id,repo_group_id,root_path,checkout_identity,kind,default_base_branch,is_primary,shared_write,verification_spec_json) VALUES(?,?,?,?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET root_path=excluded.root_path,checkout_identity=excluded.checkout_identity,kind=excluded.kind,default_base_branch=excluded.default_base_branch,is_primary=excluded.is_primary,shared_write=excluded.shared_write,verification_spec_json=excluded.verification_spec_json WHERE repo_group_id=excluded.repo_group_id`);
      for (const r of repositories)
        if (
          !put.run(
            r.id,
            g.id,
            r.rootPath,
            r.checkoutIdentity ?? null,
            r.kind ?? "git",
            r.defaultBaseBranch,
            +r.isPrimary,
            r.sharedWrite ? 1 : 0,
            JSON.stringify(r.verificationSpec) ?? null,
          ).changes
        )
          throw new Error("Group repository mismatch");
      return;
    }
    case "RepoGroupContextUpdated": {
      const { doc: d, entries } = event.payload;
      if (
        !db
          .prepare(`INSERT INTO repo_group_context_docs(repo_group_id,doc_name,version,last_rewrite_version,sections_json,updated_at) VALUES(?,?,?,?,?,?)
 ON CONFLICT(repo_group_id,doc_name) DO UPDATE SET version=excluded.version,last_rewrite_version=excluded.last_rewrite_version,sections_json=excluded.sections_json,updated_at=excluded.updated_at WHERE version=excluded.version-1`)
          .run(
            d.repoGroupId,
            d.docName,
            d.version,
            d.lastRewriteVersion,
            JSON.stringify(d.sections),
            d.updatedAt,
          ).changes
      )
        throw new Error("Context version conflict");
      for (const e of entries)
        db.prepare(
          `INSERT INTO repo_group_context_entries(id,repo_group_id,doc_name,author_role,source_project_id,source_thread_id,title,body,status,retired_reason,absorbed_into,version_added,retired_at_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,retired_reason=excluded.retired_reason,absorbed_into=excluded.absorbed_into,retired_at_version=excluded.retired_at_version`,
        ).run(
          e.id,
          d.repoGroupId,
          d.docName,
          e.authorRole,
          e.sourceProjectId,
          e.sourceThreadId,
          e.title,
          e.body,
          e.status ?? "active",
          e.retiredReason ?? null,
          e.absorbedInto ?? null,
          e.versionAdded,
          e.retiredAtVersion ?? null,
          e.createdAt,
        );
      return;
    }
    case "ProjectGroupAssigned": {
      const { project: p, repositories } = event.payload;
      db.prepare("UPDATE projects SET repo_group_id=?,updated_at=? WHERE id=?").run(
        p.repoGroupId ?? null,
        p.updatedAt,
        p.id,
      );
      db.prepare("UPDATE project_repositories SET group_repo_id=NULL WHERE project_id=?").run(p.id);
      for (const r of repositories)
        if (r.groupRepoId)
          db.prepare(
            "UPDATE project_repositories SET group_repo_id=? WHERE id=? AND project_id=?",
          ).run(r.groupRepoId, r.id, p.id);
      db.prepare(
        "UPDATE engine_sessions SET status='superseded' WHERE status='active' AND thread_id IN (SELECT id FROM threads WHERE project_id=?)",
      ).run(p.id);
      return;
    }
    case "ProjectIntakeSettled":
    case "ProjectIntakeReleased":
    case "ProjectIntakeReservationCancelled": {
      const { intakeId, dispatchId } = event.payload;
      const key = [intakeId, event.projectId, dispatchId];
      const updated =
        event.eventType === "ProjectIntakeSettled"
          ? db
              .prepare(`UPDATE project_intakes SET settled_outcome=?,settled_at=?
          WHERE id=? AND project_id=? AND dispatch_id=? AND settled_outcome IS NULL AND settled_at IS NULL`)
              .run(event.payload.settledOutcome, event.payload.settledAt, ...key)
          : db
              .prepare(`UPDATE project_intakes SET hold_status=?
          WHERE id=? AND project_id=? AND dispatch_id=? AND hold_status='held' AND delivered_turn_id IS NULL`)
              .run(event.eventType === "ProjectIntakeReleased" ? "released" : "cancelled", ...key);
      if (updated.changes !== 1) throw new Error("INTAKE_TRANSITION_CONFLICT");
      return;
    }
    case "ProjectIntakeEnqueued": {
      const { intake: i } = event.payload;
      if (!i.id) throw new Error("MISSING_INTAKE_ID");
      db.prepare(
        `INSERT INTO project_intakes(id,dispatch_id,project_id,coordinator_thread_id,wire_body_sha256,body_text,created_at,origin_kind,origin_message_id,hold_status,after_intake_ids_json,release_gate) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        i.id,
        i.dispatchId,
        i.projectId,
        i.coordinatorThreadId,
        i.wireBodySha256,
        i.bodyText,
        i.createdAt,
        i.originKind,
        i.originMessageId,
        i.holdStatus,
        JSON.stringify(i.afterIntakeIds),
        i.releaseGate,
      );
      return;
    }
    case "ProjectClosed":
      return; // 同一コミットの LibraryItemChanged が書き込む
  }
}
