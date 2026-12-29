import type {
  Elicitation,
  EngineId,
  EngineSessionStatus,
  IdempotencyClass,
  OutboxEffectType,
  OutboxStatus,
  Permission,
  SharedContextEntryDocName,
  TimelineItem,
  Turn,
} from "./contracts.js";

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
