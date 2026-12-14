import {
  type ArenaGroup,
  type BtwChipItem,
  CHAT_SCOPE,
  type DomainEvent,
  type EngineId,
  inferModelFamily,
  type ModelFamily,
  type OutboxEffect,
  type Permission,
  type ProjectionOp,
  type SubscriptionRecord,
  type Thread,
  type ThreadStatus,
  type ToolCallItem,
  type Turn,
  type WorkerRoutingMetadata,
} from "@anyprojects/contracts";
import type Database from "better-sqlite3";
import { libraryFields, type MainDb, type StoredEventRow } from "./main-db.js";
import { mapPermissionPhase5Fields } from "./phase5-rows.js";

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
  private readonly upcasters: EventUpcasterRegistry;

  private readonly stmtFindReceipt: Database.Statement;
  private readonly stmtInsertReceipt: Database.Statement;
  private readonly stmtMaxProjectSeq: Database.Statement;
  private readonly stmtInsertEvent: Database.Statement;
  private readonly stmtInsertOutbox: Database.Statement;

  private readonly stmtInsertProject: Database.Statement;
  private readonly stmtInsertRepo: Database.Statement;
  private readonly stmtAttachRepo: Database.Statement;
  private readonly stmtDetachRepo: Database.Statement;
  private readonly stmtSetPrimaryRepo: Database.Statement;
  private readonly stmtResetCoordinatorCheckpoint: Database.Statement;
  private readonly stmtSupersedeActiveSessions: Database.Statement;
  private readonly stmtDeleteWorktreesByThread: Database.Statement;
  private readonly stmtUpdateProjectLibrary: Database.Statement;
  private readonly stmtUpdateChatLibrary: Database.Statement;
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

  private readonly stmtInsertToolCall: Database.Statement;
  private readonly stmtUpdateToolCallCompleted: Database.Statement;

  private readonly stmtInsertPermission: Database.Statement;
  private readonly stmtUpdatePermissionStatus: Database.Statement;

  private readonly stmtUpdateProjectSettings: Database.Statement;
  private readonly stmtUpdateThreadRouting: Database.Statement;
  private readonly stmtUpdateThreadReminderScheduled: Database.Statement;
  private readonly stmtUpdateThreadReminderCancelled: Database.Statement;
  private readonly stmtUpdateThreadReminderTriggered: Database.Statement;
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
  private readonly txCommit: Database.Transaction<
    (input: EventSinkCommitInput, now: number) => EventSinkCommitResult
  >;

  constructor(mainDb: MainDb, upcasters = new EventUpcasterRegistry()) {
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
          worktree_setup_script, routing_preset, require_independent_review,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtInsertRepo = w.prepare(
      `INSERT INTO project_repositories
         (id, project_id, root_path, checkout_identity, default_base_branch, is_primary)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtAttachRepo = w.prepare(
      `INSERT INTO project_repositories
         (id, project_id, root_path, checkout_identity, default_base_branch, is_primary, attached)
       VALUES (?, ?, ?, ?, ?, 0, 1)
       ON CONFLICT(id) DO UPDATE SET attached = 1, default_base_branch = excluded.default_base_branch
       WHERE attached = 0 AND project_id = excluded.project_id AND root_path = excluded.root_path
         AND checkout_identity = excluded.checkout_identity`,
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
    this.stmtUpdateChatLibrary = w.prepare(
      `UPDATE threads
       SET title = ?, library_status = ?, library_changed_at = ?, library_version = ?,
           updated_at = ?, revision = revision + 1
       WHERE id = ? AND role = 'chat' AND project_id IS ? AND library_version = ?`,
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
          status, read_only, requires_worktree, requires_detached_worktree, routing_json, used_families_json, remind_at, remind_note, finish_summary, finish_next_steps,
          latest_checkpoint_summary, latest_checkpoint_ref, conflict_thread_ids_json,
          revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          error_kind, error_detail, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateTurnDispatched = w.prepare(
      `UPDATE turns
       SET status = 'dispatched', engine_session_id = ?,
           start_checkpoint_ref = ?, preamble_blob_sha256 = ?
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
         (id, thread_id, turn_id, role, status, text, ordinal, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateMessageComplete = w.prepare(
      `UPDATE messages SET status = 'complete', text = ? WHERE id = ?`,
    );
    this.stmtUpdateMessageInterrupted = w.prepare(
      `UPDATE messages SET status = 'interrupted', text = ? WHERE id = ?`,
    );

    this.stmtInsertToolCall = w.prepare(
      `INSERT INTO tool_calls
         (id, thread_id, turn_id, acp_tool_call_id, tool_name, tool_kind,
          status, input_summary, output_blob_sha256, ordinal, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateToolCallCompleted = w.prepare(
      `UPDATE tool_calls SET status = ?, output_blob_sha256 = ? WHERE id = ? RETURNING *`,
    );

    this.stmtInsertPermission = w.prepare(
      `INSERT INTO permissions
         (id, thread_id, turn_id, engine_generation, acp_request_id,
          tool_name, tool_kind, input_summary, status, created_at, resolved_at,
          trust_level, origin, subscription_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdatePermissionStatus = w.prepare(
      `UPDATE permissions SET status = ?, resolved_at = ? WHERE id = ? RETURNING *`,
    );

    this.stmtUpdateProjectSettings = w.prepare(
      `UPDATE projects
       SET auto_failover_enabled = ?, worktree_setup_script = ?,
           max_concurrent_workers = ?, max_autonomous_turns = ?,
           routing_preset = ?, require_independent_review = ?, updated_at = ?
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
       SET status = 'reminded', remind_at = ?, remind_note = ?,
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadReminderCancelled = w.prepare(
      `UPDATE threads
       SET status = CASE WHEN status = 'reminded' THEN 'idle' ELSE status END,
           remind_at = NULL, remind_note = NULL,
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpdateThreadReminderTriggered = w.prepare(
      `UPDATE threads
       SET status = CASE WHEN status = 'reminded' THEN 'idle' ELSE status END,
           remind_at = NULL, remind_note = NULL,
           revision = revision + 1, updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    this.stmtUpsertArena = w.prepare(
      `INSERT OR REPLACE INTO arenas
         (id, project_id, repo_id, title, prompt, base_commit, context_version,
          context_snapshot_sha256, source_thread_id, source_seq, engines_json,
          worker_thread_ids_json, status, winner_thread_id, dedup_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertEngineCircuit = w.prepare(
      `INSERT OR REPLACE INTO engine_circuits
         (engine, state, consecutive_quota_errors, opened_at, cooldown_until, last_error)
       VALUES (?, ?, ?, ?, ?, ?)`,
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
            effect.effectType === "START_TURN" &&
            (effect.idempotencyClass as string) !== "at-most-once"
          ) {
            throw new Error(
              `Invariant violation: START_TURN outbox effect ${effectId} must have idempotencyClass 'at-most-once'`,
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
      ...(Number(row.read_only ?? 0) !== 0 ? { readOnly: true } : {}),
      ...(row.requires_worktree ? { requiresWorktree: true } : {}),
      ...(Number(row.requires_detached_worktree ?? 0) !== 0
        ? { requiresDetachedWorktree: true }
        : {}),
      ...(routing !== null ? { routing } : {}),
      ...(usedFamilies !== null ? { usedFamilies } : {}),
      remindAt: (row.remind_at as number | null) ?? null,
      ...(row.remind_note !== undefined
        ? { remindNote: (row.remind_note as string | null) ?? null }
        : {}),
      finishSummary: (row.finish_summary as string | null) ?? null,
      finishNextSteps: (row.finish_next_steps as string | null) ?? null,
      latestCheckpointSummary: (row.latest_checkpoint_summary as string | null) ?? null,
      latestCheckpointRef: (row.latest_checkpoint_ref as string | null) ?? null,
      conflictThreadIds,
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
      endCheckpointRef: (row.end_checkpoint_ref as string | null) ?? null,
      errorKind: (row.error_kind as string | null) ?? null,
      errorDetail: (row.error_detail as string | null) ?? null,
      startedAt: Number(row.started_at),
      endedAt: (row.ended_at as number | null) ?? null,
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
      ...mapPermissionPhase5Fields({
        trust_level: (row.trust_level as string | null | undefined) ?? null,
        origin: (row.origin as string | null | undefined) ?? null,
        subscription_id: (row.subscription_id as string | null | undefined) ?? null,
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

  private applyProjectionAndCollectOps(
    event: DomainEvent,
    eventSeq: number,
    ops: ProjectionOp[],
  ): void {
    switch (event.eventType) {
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
          project.routingPreset ?? "balanced",
          project.requireIndependentReview === false ? 0 : 1,
          project.createdAt,
          project.updatedAt,
        );
        if (repository)
          this.stmtInsertRepo.run(
            repository.id,
            repository.projectId,
            repository.rootPath,
            repository.checkoutIdentity ?? null,
            repository.defaultBaseBranch,
            repository.isPrimary ? 1 : 0,
          );
        this.insertThreadRow(primaryThread);
        ops.push(
          { op: "project.upserted", project, ...(repository ? { repository } : {}) },
          { op: "thread.upserted", thread: primaryThread },
        );
        break;
      }

      case "RepositoryAttached":
      case "RepositoryDetached":
      case "PrimaryRepositoryChanged": {
        const { repository, primaryRepoId, resetCoordinatorIds } = event.payload;
        if (event.eventType === "RepositoryAttached") {
          const result = this.stmtAttachRepo.run(
            repository.id,
            repository.projectId,
            repository.rootPath,
            repository.checkoutIdentity ?? null,
            repository.defaultBaseBranch,
          );
          if (result.changes !== 1)
            throw new Error("Repository checkout no longer matches its registration");
        } else if (event.eventType === "RepositoryDetached") {
          this.stmtDetachRepo.run(repository.id);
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
            : this.stmtUpdateChatLibrary.run(
                name,
                library.status,
                library.changedAt,
                library.version,
                event.createdAt,
                target.threadId,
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
        }
        this.stmtSupersedeActiveSessions.run(threadId);
        const thread = this.mapThreadRow(updatedRow);
        if (thread) ops.push({ op: "thread.upserted", thread });
        break;
      }
      case "ThreadCreated": {
        this.insertThreadRow(event.payload.thread);
        ops.push({ op: "thread.upserted", thread: event.payload.thread });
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
        const { turn } = event.payload;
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
        );
        ops.push({ op: "turn.upserted", turn });
        break;
      }

      case "TurnDispatched": {
        const updatedRow = this.stmtUpdateTurnDispatched.get(
          event.payload.engineSessionId,
          event.payload.startCheckpointRef,
          event.payload.preambleBlobSha256,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapTurnRow(updatedRow);
        if (updated) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnStreaming": {
        const updatedRow = this.stmtUpdateTurnStreaming.get(event.payload.turnId) as
          | Record<string, unknown>
          | undefined;
        const updated = this.mapTurnRow(updatedRow);
        if (updated) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnCompleted": {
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
        const updated = this.mapTurnRow(updatedRow);
        if (updated) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnFailed": {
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
        const updated = this.mapTurnRow(updatedRow);
        if (updated) {
          ops.push({ op: "turn.upserted", turn: updated });
        }
        break;
      }

      case "TurnInterrupted": {
        const updatedRow = this.stmtUpdateTurnInterrupted.get(
          event.payload.reason,
          event.payload.endedAt,
          event.payload.turnId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapTurnRow(updatedRow);
        if (updated) {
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
        );
        ops.push({ op: "message.started", item: { ...item, ordinal } });
        break;
      }

      case "MessageCompleted": {
        this.stmtUpdateMessageComplete.run(event.payload.text, event.payload.messageId);
        ops.push({
          op: "message.completed",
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
          item.outputBlobSha256,
          ordinal,
          item.createdAt ?? event.createdAt,
        );
        ops.push({ op: "toolCall.upserted", item: { ...item, ordinal } });
        break;
      }

      case "ToolCallCompleted": {
        const updatedRow = this.stmtUpdateToolCallCompleted.get(
          event.payload.status,
          event.payload.outputBlobSha256,
          event.payload.toolCallId,
        ) as Record<string, unknown> | undefined;
        const updated = this.mapToolCallRow(updatedRow);
        if (updated) {
          ops.push({ op: "toolCall.upserted", item: updated });
        }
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
        const updatedRow = this.stmtUpdateThreadFinished.get(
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
        ops.push({ op: "inbox.summaryUpdated", threadId: item.threadId, pendingCount });
        break;
      }

      case "InboxBatchDelivered": {
        const { threadId, turnId, itemIds, pendingCount } = event.payload;
        for (const id of itemIds) {
          this.stmtDeliverInboxItem.run(turnId, id);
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
          project.maxConcurrentWorkers,
          project.maxAutonomousTurns,
          project.routingPreset ?? "balanced",
          project.requireIndependentReview === false ? 0 : 1,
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
      thread.revision,
      thread.createdAt,
      thread.updatedAt,
    );
  }
}
