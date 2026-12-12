import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import type {
  EngineId,
  IdempotencyClass,
  MessageItem,
  OutboxEffectType,
  OutboxStatus,
  Permission,
  Project,
  ProjectRepository,
  SafeModeState,
  Thread,
  TimelineItem,
  ToolCallItem,
  Turn,
  WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import { MAIN_DB_SCHEMA_SQL } from "./schema.js";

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
  readonly baseCommit: string;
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

interface RawProjectRow {
  id: string;
  name: string;
  default_coordinator_engine: string;
  default_worker_engine: string;
  auto_failover_enabled: number;
  max_concurrent_workers: number;
  max_autonomous_turns: number;
  worktree_setup_script: string | null;
  created_at: number;
  updated_at: number;
}

interface RawRepoRow {
  id: string;
  project_id: string;
  root_path: string;
  default_base_branch: string;
  is_primary: number;
}

interface RawThreadRow {
  id: string;
  project_id: string;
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
  remind_at: number | null;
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
  base_commit: string;
}

interface RawBlobRow {
  sha256: string;
  byte_length: number;
  mime_type: string;
  content: Buffer;
  created_at: number;
}

function mapProject(row: RawProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    defaultCoordinatorEngine: row.default_coordinator_engine as EngineId,
    defaultWorkerEngine: row.default_worker_engine as EngineId,
    autoFailoverEnabled: row.auto_failover_enabled !== 0,
    maxConcurrentWorkers: row.max_concurrent_workers,
    maxAutonomousTurns: row.max_autonomous_turns,
    worktreeSetupScript: row.worktree_setup_script,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRepo(row: RawRepoRow): ProjectRepository {
  return {
    id: row.id,
    projectId: row.project_id,
    rootPath: row.root_path,
    defaultBaseBranch: row.default_base_branch,
    isPrimary: row.is_primary !== 0,
  };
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
  return {
    id: row.id,
    projectId: row.project_id,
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
    remindAt: row.remind_at,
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

  readLatestSeq(projectId?: string): number {
    if (projectId !== undefined) {
      const row = this.reader
        .prepare(
          `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log WHERE project_id = ?`,
        )
        .get(projectId) as { max_seq: number } | undefined;
      return row?.max_seq ?? 0;
    }
    const row = this.reader
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log`)
      .get() as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  readEventsSince(projectId: string, afterSeq = 0): StoredEventRow[] {
    const rows = this.reader
      .prepare(
        `SELECT seq, event_id, project_id, repo_id, aggregate_kind, aggregate_id,
                event_type, event_version, command_id, payload_json, created_at
         FROM event_log
         WHERE project_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(projectId, afterSeq) as RawEventRow[];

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
    const row = this.reader
      .prepare(`SELECT text FROM messages WHERE id = ?`)
      .get(messageId) as { text: string } | undefined;
    return row ? row.text : null;
  }

  readOrchestratorState(): OrchestratorState {
    const projects: Record<string, Project> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM projects`)
      .all() as RawProjectRow[]) {
      const p = mapProject(row);
      projects[p.id] = p;
    }

    const repositories: Record<string, ProjectRepository> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM project_repositories`)
      .all() as RawRepoRow[]) {
      const r = mapRepo(row);
      repositories[r.id] = r;
    }

    const threads: Record<string, Thread> = {};
    const nextOrdinalByThread: Record<string, number> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM threads`)
      .all() as RawThreadRow[]) {
      const t = mapThread(row);
      threads[t.id] = t;
      nextOrdinalByThread[t.id] = 0;
    }

    const turns: Record<string, Turn> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM turns`)
      .all() as RawTurnRow[]) {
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

    return {
      projects,
      repositories,
      threads,
      turns,
      messages,
      toolCalls,
      permissions,
      nextOrdinalByThread,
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
  ): { readonly seq: number; readonly state: WorkspaceProjectionSnapshot } {
    const seq = this.readLatestSeq(projectId);

    const projects: Record<string, Project> = {};
    for (const row of this.reader
      .prepare(`SELECT * FROM projects ORDER BY created_at ASC`)
      .all() as RawProjectRow[]) {
      const p = mapProject(row);
      projects[p.id] = p;
    }

    const repositories: Record<string, ProjectRepository> = {};
    const repoRows = (
      projectId
        ? this.reader
            .prepare(`SELECT * FROM project_repositories WHERE project_id = ?`)
            .all(projectId)
        : this.reader.prepare(`SELECT * FROM project_repositories`).all()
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
              `SELECT * FROM threads WHERE project_id = ? ORDER BY created_at ASC`,
            )
            .all(projectId)
        : this.reader
            .prepare(`SELECT * FROM threads ORDER BY created_at ASC`)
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
    const timelineEntries: Record<string, Array<{ id: string; ordinal: number }>> =
      {};

    for (const tid of threadIds) {
      timelineEntries[tid] = [];
    }

    if (threadIds.length > 0) {
      const placeholders = threadIds.map(() => "?").join(", ");

      for (const row of this.reader
        .prepare(
          `SELECT * FROM turns WHERE thread_id IN (${placeholders}) ORDER BY started_at ASC`,
        )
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
        .prepare(
          `SELECT * FROM messages WHERE thread_id IN (${placeholders}) ORDER BY ordinal ASC`,
        )
        .all(...threadIds) as RawMessageRow[]) {
        const mapped = mapMessage(row);
        const liveText =
          mapped.status === "streaming" ? liveInflightText?.get(mapped.id) : undefined;
        const merged: MessageItem =
          liveText !== undefined ? { ...mapped, text: liveText } : mapped;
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
    }

    const timeline: Record<string, string[]> = {};
    for (const [tid, entries] of Object.entries(timelineEntries)) {
      entries.sort((a, b) => a.ordinal - b.ordinal);
      timeline[tid] = entries.map((e) => e.id);
    }

    const state: WorkspaceProjectionSnapshot = {
      projectId,
      projects,
      repositories,
      threads,
      turns,
      permissions,
      timeline,
      items,
      ...(safeMode !== undefined ? { safeMode } : {}),
    };

    return { seq, state };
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
      .all() as Array<RawTurnRow & { _project_id: string }>;
    return rows.map((row) => ({
      turn: mapTurn(row),
      projectId: row._project_id,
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
      .all() as Array<RawPermissionRow & { _project_id: string }>;
    return rows.map((row) => ({
      permission: mapPermission(row),
      projectId: row._project_id,
    }));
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
      .run(
        entry.pid,
        entry.pgid,
        entry.startTime,
        entry.threadId,
        entry.engine,
        entry.recordedAt,
      );
  }

  deleteProcess(pid: number): void {
    this.writer.prepare(`DELETE FROM processes WHERE pid = ?`).run(pid);
  }

  listRepositories(): ProjectRepository[] {
    const rows = this.reader
      .prepare(`SELECT * FROM project_repositories`)
      .all() as RawRepoRow[];
    return rows.map(mapRepo);
  }

  listThreadWorktrees(): ThreadWorktreeRow[] {
    const rows = this.reader
      .prepare(`SELECT * FROM thread_worktrees`)
      .all() as RawWorktreeRow[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      repoId: row.repo_id,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      baseCommit: row.base_commit,
    }));
  }

  upsertThreadWorktree(row: ThreadWorktreeRow): void {
    this.writer
      .prepare(
        `INSERT OR REPLACE INTO thread_worktrees
           (thread_id, repo_id, worktree_path, branch_name, base_branch, base_commit)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.threadId,
        row.repoId,
        row.worktreePath,
        row.branchName,
        row.baseBranch,
        row.baseCommit,
      );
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
