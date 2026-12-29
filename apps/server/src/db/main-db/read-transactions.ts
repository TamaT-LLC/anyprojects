import type { OrchestratorState } from "../../orchestrator/state-machine.js";
import type { Database, DbConnection } from "./connection.js";
import type {
  LibraryItem,
  Project,
  ProjectThreadSummary,
  SafeModeState,
  SharedContextState,
  WorkspaceProjectionSnapshot,
} from "./contracts.js";
import { readOrchestratorStateImpl } from "./orchestrator-state.js";
import type { ProjectionQueries } from "./projection-queries.js";
import { readSharedContextImpl, readSharedContextStateImpl } from "./shared-context.js";
import {
  readAllThreadSummariesImpl,
  readSidebarImpl,
  readThreadSummariesByIdsImpl,
} from "./thread-summaries.js";
import { readThreadHistoryImpl, readThreadTimelinePageImpl } from "./timeline.js";
import type {
  ReadWorkspaceSnapshotOptions,
  SharedContextPromptSummary,
  ThreadHistoryResult,
  ThreadTimelinePageResult,
} from "./types.js";
import { readWorkspaceSnapshotImpl } from "./workspace-snapshot.js";

/** 各公開読み取りの開始時点で一貫したスナップショットを取得する。 */
export class ReadTransactions {
  readonly readOrchestratorState: Database.Transaction<() => OrchestratorState>;
  readonly readSidebar: Database.Transaction<
    (now: number) => {
      readonly projects: Record<string, Project>;
      readonly libraryItems: LibraryItem[];
      readonly threadSummaries: Record<string, ProjectThreadSummary>;
    }
  >;
  readonly readWorkspaceSnapshot: Database.Transaction<
    (
      projectId: string,
      liveInflightText?: ReadonlyMap<string, string>,
      safeMode?: SafeModeState,
      options?: ReadWorkspaceSnapshotOptions,
    ) => { readonly seq: number; readonly state: WorkspaceProjectionSnapshot }
  >;
  readonly readThreadHistory: Database.Transaction<
    (threadId: string, liveInflightText?: ReadonlyMap<string, string>) => ThreadHistoryResult | null
  >;
  readonly readThreadTimelinePage: Database.Transaction<
    (
      projectId: string,
      threadId: string,
      beforeOrdinal: number,
      limit: number,
      liveInflightText?: ReadonlyMap<string, string>,
    ) => ThreadTimelinePageResult | null
  >;
  readonly readAllThreadSummaries: Database.Transaction<() => Record<string, ProjectThreadSummary>>;
  readonly readThreadSummariesByIds: Database.Transaction<
    (uniqueIds: readonly string[]) => ProjectThreadSummary[]
  >;
  readonly readSharedContext: Database.Transaction<(projectId: string) => SharedContextState>;
  readonly readSharedContextState: Database.Transaction<
    (projectId: string) => SharedContextPromptSummary
  >;

  constructor(db: DbConnection, queries: ProjectionQueries) {
    this.readOrchestratorState = db.reader.transaction(() =>
      readOrchestratorStateImpl(db, queries),
    );
    this.readSidebar = db.reader.transaction((now: number) => readSidebarImpl(db, now));
    this.readWorkspaceSnapshot = db.reader.transaction(
      (
        projectId: string,
        liveInflightText?: ReadonlyMap<string, string>,
        safeMode?: SafeModeState,
        options?: ReadWorkspaceSnapshotOptions,
      ) => readWorkspaceSnapshotImpl(db, queries, projectId, liveInflightText, safeMode, options),
    );
    this.readThreadHistory = db.reader.transaction(
      (threadId: string, liveInflightText?: ReadonlyMap<string, string>) =>
        readThreadHistoryImpl(db, threadId, liveInflightText),
    );
    this.readThreadTimelinePage = db.reader.transaction(
      (
        projectId: string,
        threadId: string,
        beforeOrdinal: number,
        limit: number,
        liveInflightText?: ReadonlyMap<string, string>,
      ) =>
        readThreadTimelinePageImpl(db, projectId, threadId, beforeOrdinal, limit, liveInflightText),
    );
    this.readAllThreadSummaries = db.reader.transaction(() => readAllThreadSummariesImpl(db));
    this.readThreadSummariesByIds = db.reader.transaction((uniqueIds: readonly string[]) =>
      readThreadSummariesByIdsImpl(db, uniqueIds),
    );
    this.readSharedContext = db.reader.transaction((projectId: string) =>
      readSharedContextImpl(db, projectId),
    );
    this.readSharedContextState = db.reader.transaction((projectId: string) =>
      readSharedContextStateImpl(db, projectId),
    );
  }
}
