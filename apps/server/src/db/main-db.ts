import type { OrchestratorState } from "../orchestrator/state-machine.js";
import type { DeviceTokenRow } from "../remote/pairing.js";
import * as maintenance from "./main-db/blobs-and-maintenance.js";
import { type Database, type DbConnection, openDatabase } from "./main-db/connection.js";
import {
  type ArenaGroup,
  type BtwChipItem,
  type CoordinatorInboxItem,
  type CoordinatorViolation,
  DEFAULT_TIMELINE_PAGE_LIMIT,
  type Decision,
  type ElicitationFormSchema,
  type EngineCircuitStatus,
  type EngineConsumptionSummary,
  type EngineId,
  type EngineSessionStatus,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type FailoverSuggestion,
  type HtmlArtifactSummary,
  type InboxItemStatus,
  type IntegrationTrain,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  type MediaArtifact,
  type MessageItem,
  type OutboxStatus,
  type PairedDeviceRecord,
  type PrivilegedCommandSummary,
  type PrivilegedSessionView,
  type ProjectRepository,
  type ProjectThreadSummary,
  type PromptAttachment,
  type PullRequestInfo,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type RoutingOutcome,
  type SafeModeState,
  type SharedContextState,
  type SubscriptionRecord,
  type SurfaceDraftReply,
  type SurfaceDraftRequest,
  type SurfaceTarget,
  type TaskItem,
  type ThreadConflictInfo,
  type ToolCallItem,
  type Turn,
  type VerificationRun,
  type WorkspaceProjectionSnapshot,
  type WorkspaceVerificationRun,
} from "./main-db/contracts.js";
import * as activity from "./main-db/coordinator-activity.js";
import * as devices from "./main-db/devices-and-push.js";
import * as sessions from "./main-db/engine-sessions.js";
import * as usage from "./main-db/engine-usage.js";
import * as events from "./main-db/event-log.js";
import * as artifacts from "./main-db/html-artifacts.js";
import * as media from "./main-db/media.js";
import {
  groupContextOffset,
  projectGroupLinks,
  repositoryGroupLinks,
  withGroupContext,
  withGroupPrompt,
} from "./main-db/orchestrator-state.js";
import * as recovery from "./main-db/outbox-and-recovery.js";
import { ReadTransactions } from "./main-db/read-transactions.js";
import * as repositories from "./main-db/repositories-and-worktrees.js";
import * as context from "./main-db/shared-context.js";
import * as subscriptions from "./main-db/subscriptions.js";
import * as tasks from "./main-db/tasks-and-inbox.js";
import * as history from "./main-db/thread-history.js";
import type {
  BlobRecord,
  EngineSessionRow,
  InflightTurnRecord,
  MainDbMaintenanceOptions,
  MainDbMaintenanceResult,
  OutboxRow,
  PendingElicitationRecord,
  PendingPermissionRecord,
  PendingWorkerLaunchRow,
  ProcessRow,
  ReadWorkspaceSnapshotOptions,
  SharedContextPromptSummary,
  StoredEventRow,
  ThreadHistoryResult,
  ThreadTimelinePageResult,
  ThreadWorktreeRow,
  TurnTokenUsageRecord,
  WalCheckpointResult,
} from "./main-db/types.js";
import * as verification from "./main-db/verification-and-plans.js";
import type {
  ActivePushSubscriptionRecord,
  CompanionSettingsRecord,
  PushSubscriptionRecord,
} from "./phase5-rows.js";

export {
  EXPIRE_TOOL_OUTPUTS_SQL,
  PRUNE_ORPHANED_BLOBS_SQL,
} from "./main-db/blobs-and-maintenance.js";

export { libraryFields } from "./main-db/row-mappers.js";

export type {
  BlobRecord,
  EngineSessionRow,
  InflightTurnRecord,
  MainDbMaintenanceOptions,
  MainDbMaintenanceResult,
  OutboxRow,
  PendingElicitationRecord,
  PendingPermissionRecord,
  PendingWorkerLaunchRow,
  ProcessRow,
  ReadWorkspaceSnapshotOptions,
  SharedContextEntryRow,
  SharedContextPromptSummary,
  StoredEventRow,
  ThreadHistoryResult,
  ThreadTimelinePageResult,
  ThreadWorktreeRow,
  TurnTokenUsageRecord,
  WalCheckpointResult,
} from "./main-db/types.js";

/** 公開 API とトランザクションの入口。すべての処理で同じ接続を共有する。 */
export class MainDb {
  readonly writer: Database.Database;
  readonly reader: Database.Database;
  readonly hasDedicatedReader: boolean;
  readonly dbPath: string;
  private readonly readerStmts = new Map<string, Database.Statement>();
  private readonly writerStmts = new Map<string, Database.Statement>();
  private readonly db: DbConnection;
  private readonly reads: ReadTransactions;
  private readonly txRevokeDeviceToken: Database.Transaction<
    (id: string, revokedAt: number) => void
  >;

  constructor(dbPath: string) {
    this.db = {
      ...openDatabase(dbPath),
      closed: false,
      engineSessionSyncStmts: new Map(),
      deviceTokenActiveCache: new Map(),
      prepareRead: (sql) => this.prepareRead(sql),
      prepareWrite: (sql) => this.prepareWrite(sql),
    };
    this.dbPath = dbPath;
    this.writer = this.db.writer;
    this.reader = this.db.reader;
    this.hasDedicatedReader = this.db.hasDedicatedReader;
    this.reads = new ReadTransactions(this.db, this);
    this.txRevokeDeviceToken = devices.createRevokeDeviceTokenTransaction(this.db);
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

  listActivePrivilegedCommands(): PrivilegedCommandSummary[] {
    return recovery.listActivePrivilegedCommands(this.db);
  }

  readPrivilegedCommand(operationId: string): PrivilegedSessionView | undefined {
    return recovery.readPrivilegedCommand(this.db, operationId);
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
    return events.getCommandReceipt(this.db, commandId);
  }

  readLatestSeq(projectId?: string): number {
    return events.readLatestSeq(this.db, projectId);
  }

  readLatestSeqBefore(projectId: string, beforeSeq: number): number {
    return events.readLatestSeqBefore(this.db, projectId, beforeSeq);
  }

  readCircuitEventSeqsInRange(afterSeq: number, upToSeq: number): number[] {
    return events.readCircuitEventSeqsInRange(this.db, afterSeq, upToSeq);
  }

  resolveTurnEndSeq(projectId: string, threadId: string, turnId: string): number | undefined {
    const row = this.db
      .prepareRead(
        `SELECT seq FROM event_log
       WHERE project_id = ? AND aggregate_kind = 'turn' AND aggregate_id = ?
         AND event_type IN ('TurnCompleted', 'TurnFailed', 'TurnInterrupted')
         AND json_extract(payload_json, '$.threadId') = ?
       ORDER BY seq ASC LIMIT 1`,
      )
      .get(projectId, turnId, threadId) as { seq: number } | undefined;
    return row?.seq;
  }

  resolveThreadCheckpointAtSeq(
    projectId: string,
    threadId: string,
    maxSeq: number,
    repoId?: string,
  ): string | null {
    return events.resolveThreadCheckpointAtSeq(this.db, projectId, threadId, maxSeq, repoId);
  }

  hasThreadActivityAfterSeq(projectId: string, threadId: string, afterSeq: number): boolean {
    return events.hasThreadActivityAfterSeq(this.db, projectId, threadId, afterSeq);
  }

  readEventsSince(projectId: string | null, afterSeq = 0): StoredEventRow[] {
    return events.readEventsSince(this.db, projectId, afterSeq);
  }

  readMessageBody(messageId: string): string | null {
    return history.readMessageBody(this.db, messageId);
  }

  readMessageThreadId(messageId: string): string | null {
    return history.readMessageThreadId(this.db, messageId);
  }

  listMessageAttachmentsForThread(threadId: string): PromptAttachment[] {
    return history.listMessageAttachmentsForThread(this.db, threadId);
  }

  readOrchestratorState(): OrchestratorState {
    return this.reads.readOrchestratorState();
  }

  /** 親が非表示なら、チャットごとの状態と期限を保ったまま親だけを一覧に出す。 */
  readSidebar(now = Date.now()) {
    return this.reader.transaction(() => {
      const sidebar = this.reads.readSidebar(now);
      projectGroupLinks(this.db, sidebar.projects);
      return sidebar;
    })();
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
    return this.reader.transaction(() => {
      const snapshot = this.reads.readWorkspaceSnapshot(
        projectId,
        liveInflightText,
        safeMode,
        options,
      );
      projectGroupLinks(this.db, snapshot.state.projects);
      repositoryGroupLinks(this.db, snapshot.state.repositories, projectId);
      return snapshot;
    })();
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
    return this.reads.readThreadHistory(threadId, liveInflightText);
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
    return this.reads.readThreadTimelinePage(
      projectId,
      threadId,
      beforeOrdinal,
      limit,
      liveInflightText,
    );
  }

  readAllThreadSummaries(): Record<string, ProjectThreadSummary> {
    return this.reads.readAllThreadSummaries();
  }

  readThreadSummariesByIds(threadIds: readonly string[]): ProjectThreadSummary[] {
    const uniqueIds = Array.from(new Set(threadIds.filter((id) => id.length > 0)));
    if (uniqueIds.length === 0) {
      return [];
    }
    return this.reads.readThreadSummariesByIds(uniqueIds);
  }

  putBlob(
    content: Buffer | string,
    mimeType: string,
    now = Date.now(),
  ): { readonly sha256: string; readonly byteLength: number } {
    return maintenance.putBlob(this.db, content, mimeType, now);
  }

  getBlob(sha256: string): BlobRecord | null {
    return maintenance.getBlob(this.db, sha256);
  }

  listInflightTurns(): InflightTurnRecord[] {
    return recovery.listInflightTurns(this.db);
  }

  listRunningToolCallsOnClosedTurns(): { toolCallId: string; turnId: string }[] {
    return recovery.listRunningToolCallsOnClosedTurns(this.db);
  }

  listPendingPermissions(): PendingPermissionRecord[] {
    return recovery.listPendingPermissions(this.db);
  }

  listPendingElicitations(): PendingElicitationRecord[] {
    return recovery.listPendingElicitations(this.db);
  }

  listUnconfirmedResolvedElicitations(): PendingElicitationRecord[] {
    return recovery.listUnconfirmedResolvedElicitations(this.db);
  }

  hasPendingProjectWork(projectId: string): boolean {
    return recovery.hasPendingProjectWork(this.db, projectId);
  }

  hasPendingWorktreeChange(projectId: string, repoId: string): boolean {
    return recovery.hasPendingWorktreeChange(this.db, projectId, repoId);
  }

  listResumableIdempotentOutbox(): OutboxRow[] {
    return recovery.listResumableIdempotentOutbox(this.db);
  }

  listAllOutbox(): OutboxRow[] {
    return recovery.listAllOutbox(this.db);
  }

  abandonProcessingAtMostOnceOutbox(reason: string, now = Date.now()): number {
    return recovery.abandonProcessingAtMostOnceOutbox(this.db, reason, now);
  }

  updateOutboxStatus(
    id: string,
    status: OutboxStatus,
    lastError: string | null = null,
    now = Date.now(),
  ): void {
    recovery.updateOutboxStatus(this.db, id, status, lastError, now);
  }

  updateOutboxPayloadAndStatus(
    id: string,
    payloadJson: string,
    status: OutboxStatus,
    lastError: string | null = null,
    now = Date.now(),
  ): void {
    recovery.updateOutboxPayloadAndStatus(this.db, id, payloadJson, status, lastError, now);
  }

  listProcesses(): ProcessRow[] {
    return recovery.listProcesses(this.db);
  }

  recordProcess(entry: ProcessRow): void {
    recovery.recordProcess(this.db, entry);
  }

  deleteProcess(pid: number): void {
    recovery.deleteProcess(this.db, pid);
  }

  clearProcesses(): void {
    recovery.clearProcesses(this.db);
  }

  listRepositories(projectId?: string): ProjectRepository[] {
    return this.linkedRepositories(projectId, false);
  }

  private linkedRepositories(projectId: string | undefined, activeOnly: boolean) {
    // EventSink は未コミットの関連付けを writer から参照する。
    const connection = projectId ? this.writer : this.reader;
    return connection.transaction(() => {
      const items = activeOnly
        ? repositories.listActiveProjectRepositories(this.db)
        : repositories.listRepositories(this.db, projectId);
      repositoryGroupLinks(
        projectId ? { prepareRead: this.db.prepareWrite } : this.db,
        Object.fromEntries(items.map((r) => [r.id, r])),
        projectId,
      );
      return items;
    })();
  }

  visibleSpaceThreadIds(ids: readonly string[]) {
    return repositories.visibleSpaceThreadIds(this.db, ids);
  }

  readSpaceCatalogSummaries(_noHiddenProjects = false) {
    return repositories.readSpaceCatalogSummaries(this.db, this);
  }

  /** Lists attached repositories belonging to active (non-archived, non-trashed) projects. */
  listActiveProjectRepositories(): ProjectRepository[] {
    return this.linkedRepositories(undefined, true);
  }

  listThreadWorktrees(): ThreadWorktreeRow[] {
    return repositories.listThreadWorktrees(this.db);
  }

  upsertThreadWorktree(row: ThreadWorktreeRow): void {
    repositories.upsertThreadWorktree(this.db, row);
  }

  getThreadWorktree(threadId: string, repoId?: string): ThreadWorktreeRow | null {
    return repositories.getThreadWorktree(this.db, threadId, repoId);
  }

  deleteThreadWorktree(threadId: string, repoId: string): void {
    repositories.deleteThreadWorktree(this.db, threadId, repoId);
  }

  getActiveEngineSession(threadId: string): EngineSessionRow | null {
    return sessions.getActiveEngineSession(this.db, threadId);
  }

  getLatestEngineSession(threadId: string): EngineSessionRow | null {
    return sessions.getLatestEngineSession(this.db, threadId);
  }

  listEngineSessions(threadId: string): EngineSessionRow[] {
    return sessions.listEngineSessions(this.db, threadId);
  }

  getNextEngineSessionGeneration(threadId: string): number {
    return sessions.getNextEngineSessionGeneration(this.db, threadId);
  }

  createEngineSession(input: EngineSessionRow): EngineSessionRow {
    return sessions.createEngineSession(this.db, input);
  }

  supersedeUnpinnedEngineSessions(engine: EngineId): void {
    sessions.supersedeUnpinnedEngineSessions(this.db, engine);
  }

  supersedeDeletedAccountSessions(engine: EngineId, accountId: string): void {
    sessions.supersedeDeletedAccountSessions(this.db, engine, accountId);
  }

  supersedeActiveEngineSessions(
    threadId: string,
    nextStatus: "superseded" | "expired" | "crashed" = "superseded",
  ): number {
    return sessions.supersedeActiveEngineSessions(this.db, threadId, nextStatus);
  }

  updateEngineSessionStatus(id: string, status: EngineSessionStatus): void {
    sessions.updateEngineSessionStatus(this.db, id, status);
  }

  markEngineSessionCrashedIfActive(id: string): void {
    sessions.markEngineSessionCrashedIfActive(this.db, id);
  }

  updateEngineSessionSync(id: string, update: sessions.EngineSessionSyncUpdate): void {
    sessions.updateEngineSessionSync(this.db, id, update);
  }

  countTurnsForEngineSession(engineSessionId: string): number {
    return sessions.countTurnsForEngineSession(this.db, engineSessionId);
  }

  listTurnTriggers(threadId: string) {
    return history.listTurnTriggers(this.db, threadId);
  }

  listMessagesForThread(threadId: string): MessageItem[] {
    return history.listMessagesForThread(this.db, threadId);
  }

  /** Fast existence check for >1 messages without loading message text bodies. */
  hasMultipleMessagesForThread(threadId: string): boolean {
    return history.hasMultipleMessagesForThread(this.db, threadId);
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
    return history.listRecentMessageExcerptsForThread(this.db, threadId, limit, maxChars);
  }

  listHtmlArtifactsForThread(threadId: string): HtmlArtifactSummary[] {
    return artifacts.listHtmlArtifactsForThread(this.db, threadId);
  }

  readHtmlArtifact(
    projectId: string,
    threadId: string,
    artifactId: string,
  ): HtmlArtifactSummary | undefined {
    return artifacts.readHtmlArtifact(this.db, projectId, threadId, artifactId);
  }

  readSurfaceSchema(artifactId: string): ElicitationFormSchema | undefined {
    return artifacts.readSurfaceSchema(this.db, artifactId);
  }

  latestSurface(target: SurfaceTarget) {
    return artifacts.latestSurface(this.db, target);
  }

  // HtmlArtifactPresented の投影直後、同じ書き込みトランザクションでのみ呼ぶ。
  installSurfaceSchema(target: SurfaceTarget, artifactId: string, schema: ElicitationFormSchema) {
    return artifacts.installSurfaceSchema(this.db, target, artifactId, schema);
  }

  surfaceDraft(request: SurfaceDraftRequest): SurfaceDraftReply {
    return artifacts.surfaceDraft(this.db, this, request);
  }

  htmlArtifactUsage(threadId: string, turnId: string) {
    return artifacts.htmlArtifactUsage(this.db, threadId, turnId);
  }

  referencesHtmlArtifact(sha256: string): boolean {
    return artifacts.referencesHtmlArtifact(this.db, sha256);
  }

  listToolCallsForThread(threadId: string): ToolCallItem[] {
    return history.listToolCallsForThread(this.db, threadId);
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
    return history.reconstructThreadHistoryUpToSeq(this.db, projectId, threadId, maxSeq);
  }

  listTurnsForThread(threadId: string, fromMessageOrdinal = 0): Turn[] {
    return history.listTurnsForThread(this.db, threadId, fromMessageOrdinal);
  }

  /** Point lookup for the first user message text on a single turn. */
  getFirstUserMessageTextForTurn(threadId: string, turnId: string): string | null {
    return history.getFirstUserMessageTextForTurn(this.db, threadId, turnId);
  }

  /** Point lookup for the most recent non-null turn end checkpoint ref on a thread. */
  getLatestEndCheckpointRefForThread(threadId: string): string | null {
    return history.getLatestEndCheckpointRefForThread(this.db, threadId);
  }

  listTasks(projectId?: string): TaskItem[] {
    return tasks.listTasks(this.db, projectId);
  }

  getTask(taskId: string): TaskItem | null {
    return tasks.getTask(this.db, taskId);
  }

  readSharedContext(projectId: string, requested?: keyof SharedContextState["docs"]) {
    return this.reader.transaction(() =>
      withGroupContext(this.db, projectId, this.reads.readSharedContext(projectId), requested),
    )();
  }

  readSharedContextState(projectId: string): SharedContextPromptSummary {
    return this.reader.transaction(() =>
      withGroupPrompt(this.db, projectId, this.reads.readSharedContextState(projectId)),
    )();
  }

  readSharedContextDelta(
    projectId: string,
    sinceVersion: number,
    throughVersion = Number.MAX_SAFE_INTEGER,
  ): string | null {
    return this.reader.transaction(() => {
      const offset = groupContextOffset(this.db, projectId);
      return context.readSharedContextDelta(
        this.db,
        projectId,
        sinceVersion - offset,
        throughVersion - offset,
      );
    })();
  }

  listAllInboxItems(): CoordinatorInboxItem[] {
    return tasks.listAllInboxItems(this.db);
  }

  listSubscriptions(projectId?: string): SubscriptionRecord[] {
    return subscriptions.listSubscriptions(this.db, projectId);
  }

  getSubscription(subscriptionId: string): SubscriptionRecord | null {
    return subscriptions.getSubscription(this.db, subscriptionId);
  }

  readSubscriptionsMap(projectId?: string): Record<string, SubscriptionRecord> {
    const map: Record<string, SubscriptionRecord> = {};
    for (const sub of this.listSubscriptions(projectId)) {
      map[sub.id] = sub;
    }
    return map;
  }

  insertDeviceToken(row: DeviceTokenRow): void {
    devices.insertDeviceToken(this.db, row);
  }

  getDeviceToken(id: string): DeviceTokenRow | null {
    return devices.getDeviceToken(this.db, id);
  }

  /** Lightweight active check on the WAL reader connection with bounded 5s TTL cache for hot-path per-frame WS auth. */
  isDeviceTokenActive(id: string, nowMs: number = Date.now()): boolean {
    return devices.isDeviceTokenActive(this.db, id, nowMs);
  }

  /** Clears cached device-token active entries (e.g. after out-of-band DB changes). */
  invalidateDeviceTokenCache(id?: string): void {
    devices.invalidateDeviceTokenCache(this.db, id);
  }

  /** Exact-match lookup by SHA-256 hex; callers re-verify with a timing-safe comparison. */
  findDeviceTokenByHash(tokenHash: string): DeviceTokenRow | null {
    return devices.findDeviceTokenByHash(this.db, tokenHash);
  }

  listDeviceTokens(): DeviceTokenRow[] {
    return devices.listDeviceTokens(this.db);
  }

  /** Narrow snapshot projection omitting sensitive key/hash columns (`token_hash`, `public_key_spki`, `route_hint_key_hex`). */
  listPairedDeviceRecords(): PairedDeviceRecord[] {
    return devices.listPairedDeviceRecords(this.db);
  }

  touchDeviceToken(id: string, lastUsedAt: number): void {
    devices.touchDeviceToken(this.db, id, lastUsedAt);
  }

  revokeDeviceToken(id: string, revokedAt: number): void {
    this.txRevokeDeviceToken(id, revokedAt);
    this.db.deviceTokenActiveCache.delete(id);
  }

  upsertPushSubscription(input: devices.PushSubscriptionInput): PushSubscriptionRecord {
    return devices.upsertPushSubscription(this.db, input);
  }

  deletePushSubscription(
    deviceId: string,
    pushToken?: string,
    expectedRelayUrl?: string | null,
    expectedUpdatedAt?: number,
  ): number {
    return devices.deletePushSubscription(
      this.db,
      deviceId,
      pushToken,
      expectedRelayUrl,
      expectedUpdatedAt,
    );
  }

  deletePushSubscriptionByToken(pushToken: string): number {
    return devices.deletePushSubscriptionByToken(this.db, pushToken);
  }

  deletePushSubscriptionsForDeviceOrToken(
    deviceId: string,
    pushToken?: string,
    nowMs: number = Date.now(),
  ): number {
    return devices.deletePushSubscriptionsForDeviceOrToken(
      this.db,
      this,
      deviceId,
      pushToken,
      nowMs,
    );
  }

  listPushSubscriptionsForDevice(deviceId: string): PushSubscriptionRecord[] {
    return devices.listPushSubscriptionsForDevice(this.db, deviceId);
  }

  /** Primary-key point lookup for a single active push subscription (joined with non-revoked/non-expired device). */
  getActivePushSubscription(
    deviceId: string,
    pushToken: string,
    nowMs: number = Date.now(),
  ): ActivePushSubscriptionRecord | null {
    return devices.getActivePushSubscription(this.db, deviceId, pushToken, nowMs);
  }

  /** Returns active push subscriptions joined with non-revoked, non-expired devices. */
  listActivePushSubscriptions(nowMs: number = Date.now()): ActivePushSubscriptionRecord[] {
    return devices.listActivePushSubscriptions(this.db, nowMs);
  }

  getCompanionSettings(): CompanionSettingsRecord {
    return devices.getCompanionSettings(this.db);
  }

  saveCompanionSettings(settings: CompanionSettingsRecord): CompanionSettingsRecord {
    return devices.saveCompanionSettings(this.db, settings);
  }

  listInboxItems(threadId: string, status?: InboxItemStatus): CoordinatorInboxItem[] {
    return tasks.listInboxItems(this.db, threadId, status);
  }

  countPendingInboxItems(threadId: string): number {
    return tasks.countPendingInboxItems(this.db, threadId);
  }

  listPendingInboxLines(threadId: string): string[] {
    return tasks.listPendingInboxLines(this.db, threadId);
  }

  listPendingV21Wakeups(): string[] {
    return tasks.listPendingV21Wakeups(this.db);
  }

  // タイマー予約だけでは消費しない。配送と同じトランザクションで最後の起動通知を確認する。
  clearV21WakeupIfDrained(projectId: string): void {
    tasks.clearV21WakeupIfDrained(this.db, projectId);
  }

  readAutonomousStateMap(projectId?: string): {
    readonly turnsByProject: Record<string, number>;
    readonly pausedByProject: Record<string, boolean>;
  } {
    return activity.readAutonomousStateMap(this.db, projectId);
  }

  readViolationsMap(projectId?: string): Record<string, CoordinatorViolation[]> {
    return activity.readViolationsMap(this.db, projectId);
  }

  readConflictsMap(projectId?: string): Record<string, ThreadConflictInfo[]> {
    return activity.readConflictsMap(this.db, projectId);
  }

  readPullRequestsMap(projectId?: string): Record<string, PullRequestInfo[]> {
    return activity.readPullRequestsMap(this.db, projectId);
  }

  listArenas(projectId?: string): ArenaGroup[] {
    return repositories.listArenas(this.db, projectId);
  }

  readEngineCircuits(): Partial<Record<EngineId, EngineCircuitStatus>> {
    return usage.readEngineCircuits(this.db);
  }

  recordTurnTokenUsage(entries: readonly TurnTokenUsageRecord[]): void {
    usage.recordTurnTokenUsage(this.db, entries);
  }

  queryEngineConsumptionSummary(nowMs: number): Record<EngineId, EngineConsumptionSummary> {
    return usage.queryEngineConsumptionSummary(this.db, nowMs);
  }

  listFailoverSuggestions(projectId?: string): FailoverSuggestion[] {
    return usage.listFailoverSuggestions(this.db, projectId);
  }

  listBtwChips(threadId?: string): BtwChipItem[] {
    return history.listBtwChips(this.db, threadId);
  }

  upsertPendingWorkerLaunch(row: PendingWorkerLaunchRow): void {
    recovery.upsertPendingWorkerLaunch(this.db, row);
  }

  deletePendingWorkerLaunch(workerThreadId: string): void {
    recovery.deletePendingWorkerLaunch(this.db, workerThreadId);
  }

  listPendingWorkerLaunches(): PendingWorkerLaunchRow[] {
    return recovery.listPendingWorkerLaunches(this.db);
  }

  listInflightVerificationRuns(): VerificationRun[] {
    return verification.listInflightVerificationRuns(this.db);
  }

  listPendingPermissionDecisions(): Decision[] {
    return verification.listPendingPermissionDecisions(this.db);
  }

  listPendingElicitationDecisions(): Decision[] {
    return verification.listPendingElicitationDecisions(this.db);
  }

  getDecision(id: string): Decision | null {
    return verification.getDecision(this.db, id);
  }

  listDecisions(filter?: verification.DecisionFilter): Decision[] {
    return verification.listDecisions(this.db, filter);
  }

  getVerificationRun(id: string): VerificationRun | null {
    return verification.getVerificationRun(this.db, id);
  }

  listVerificationRuns(filter?: verification.VerificationRunFilter): VerificationRun[] {
    return verification.listVerificationRuns(this.db, filter);
  }

  getRepositoryVerificationSpec(repoId: string): RepositoryVerificationSpec | null {
    return verification.getRepositoryVerificationSpec(this.db, repoId);
  }

  listRepositoryVerificationSpecs(projectId?: string): RepositoryVerificationSpec[] {
    return verification.listRepositoryVerificationSpecs(this.db, projectId);
  }

  listReviewVerdicts(projectId?: string): ReviewVerdict[] {
    return verification.listReviewVerdicts(this.db, projectId);
  }

  getExecutionPlan(id: string): ExecutionPlan | null {
    return verification.getExecutionPlan(this.db, id);
  }

  listExecutionPlans(projectId?: string): ExecutionPlan[] {
    return verification.listExecutionPlans(this.db, projectId);
  }

  listExecutionPlanNodes(planId?: string): ExecutionPlanNode[] {
    return verification.listExecutionPlanNodes(this.db, planId);
  }

  listRoutingOutcomes(projectId?: string): RoutingOutcome[] {
    return verification.listRoutingOutcomes(this.db, projectId);
  }

  getIntegrationTrain(id: string): IntegrationTrain | null {
    return verification.getIntegrationTrain(this.db, id);
  }

  listIntegrationTrains(filter?: verification.IntegrationTrainFilter): IntegrationTrain[] {
    return verification.listIntegrationTrains(this.db, filter);
  }

  listInflightIntegrationTrains(): IntegrationTrain[] {
    return verification.listInflightIntegrationTrains(this.db);
  }

  getWorkspaceVerificationRun(id: string): WorkspaceVerificationRun | null {
    return verification.getWorkspaceVerificationRun(this.db, id);
  }

  listWorkspaceVerificationRuns(
    filter?: verification.WorkspaceVerificationRunFilter,
  ): WorkspaceVerificationRun[] {
    return verification.listWorkspaceVerificationRuns(this.db, filter);
  }

  listInflightWorkspaceVerificationRuns(): WorkspaceVerificationRun[] {
    return verification.listInflightWorkspaceVerificationRuns(this.db);
  }

  listMediaArtifactsForSnapshot(projectId: string): MediaArtifact[] {
    return media.listMediaArtifactsForSnapshot(this.db, projectId);
  }

  listMediaArtifactsByThread(
    threadId: string,
    beforeCreatedAt?: number,
    limit = MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  ): MediaArtifact[] {
    return media.listMediaArtifactsByThread(this.db, threadId, beforeCreatedAt, limit);
  }

  findAvailableProjectMedia(projectId: string, name: string): MediaArtifact | null {
    return media.findAvailableProjectMedia(this.db, projectId, name);
  }

  getMediaArtifactById(id: string): MediaArtifact | null {
    return media.getMediaArtifactById(this.db, id);
  }

  countAvailableRefsBySha256(sha256: string): number {
    return media.countAvailableRefsBySha256(this.db, sha256);
  }

  listEvictableMediaArtifacts(): MediaArtifact[] {
    return media.listEvictableMediaArtifacts(this.db);
  }

  listAllAvailableMediaSha256s(): string[] {
    return media.listAllAvailableMediaSha256s(this.db);
  }

  /**
   * Runs a non-blocking SQLite WAL checkpoint (`PASSIVE` or `TRUNCATE`) and optionally
   * shrinks idle page-cache memory on both writer and reader connections.
   */
  checkpointWal(
    mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE",
    options?: maintenance.WalCheckpointOptions,
  ): WalCheckpointResult | null {
    return maintenance.checkpointWal(this.db, mode, options);
  }

  /**
   * Prunes old unreferenced rows from `blobs` across all 5 referencing tables
   * (`turns`, `tool_calls`, `verification_runs`, `workspace_verification_runs`, `arenas`).
   */
  pruneOrphanedBlobs(options?: maintenance.PruneBlobsOptions): number {
    return maintenance.pruneOrphanedBlobs(this.db, options);
  }

  /**
   * Prunes aged `command_receipts` older than `olderThanMs` while preserving at least
   * the `keepRecent` most recent receipts for idempotent retry safety.
   */
  pruneOldCommandReceipts(options?: maintenance.PruneReceiptsOptions): number {
    return maintenance.pruneOldCommandReceipts(this.db, options);
  }

  /**
   * Prunes aged terminal `outbox` rows (`done`, `failed`, `abandoned`) without ever
   * touching `pending` or `processing` rows or `event_log`.
   */
  pruneCompletedOutbox(options?: maintenance.PruneOutboxOptions): number {
    return maintenance.pruneCompletedOutbox(this.db, options);
  }

  expireAgedToolOutputBlobs(now: number, limit = 500): number {
    return maintenance.expireAgedToolOutputBlobs(this.db, now, limit);
  }

  /**
   * Runs bounded idle maintenance: prunes aged orphaned blobs, aged command receipts,
   * and aged terminal outbox rows, then executes a non-blocking WAL truncate checkpoint
   * and shrinks idle SQLite page-cache memory.
   */
  runPeriodicMaintenance(options?: MainDbMaintenanceOptions): MainDbMaintenanceResult {
    return maintenance.runPeriodicMaintenance(this.db, this, options);
  }

  close(): void {
    if (this.db.closed) {
      return;
    }
    this.db.closed = true;
    this.readerStmts.clear();
    this.writerStmts.clear();
    this.db.engineSessionSyncStmts.clear();
    this.db.deviceTokenActiveCache.clear();
    if (this.hasDedicatedReader) {
      this.reader.close();
    }
    this.writer.close();
  }
}
