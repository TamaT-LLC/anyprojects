import type {
  GroupProjection,
  Project,
  ProjectIntakeCard,
  ProjectionOp,
} from "@anyprojects/contracts";
import type { OrchestratorState } from "../../orchestrator/state-machine.js";
import { secretOwner } from "./auth.js";
import {
  broadcastLocks,
  releasePreview,
  replayReadiness,
  sidebarFrame,
  updateClientSubscription,
} from "./client-index.js";
import type {
  CachedDbSnapshot,
  ClientSubscriptionState,
  DeltaHistoryEntry,
  SnapshotBroadcastCache,
} from "./client-state.js";
import { getClientBufferedAmount, sendSerializedFrame } from "./delivery.js";
import type { GatewayState } from "./gateway-state.js";
import { WebSocket } from "./platform.js";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type DeliveryTransport,
  isHidden,
  LOCAL_AUTH_CONTEXT,
  type MediaDeliveryMode,
  type RemoteAuthContext,
  type ServerFrame,
  type WorkspaceProjectionSnapshot,
} from "./protocol.js";
import type { SnapshotExtras } from "./types.js";
import { getLiveEntryText, scheduleFlush } from "./utf16-stream.js";

export const MAX_DELTA_REPLAY_BATCH = 200;

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

export function createSnapshotBroadcastCache(): SnapshotBroadcastCache {
  return {
    dbSnapshots: new Map(),
    compactDbSnapshots: new Map(),
    localDirectFrames: new Map(),
    compactLocalDirectFrames: new Map(),
  };
}

export function handleSubscribe(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "subscribe" }>,
  options?: {
    readonly snapshotCache?: SnapshotBroadcastCache;
  },
): void {
  const wasSubscribed = client.subscribed;
  const prevProjectId = client.projectId;
  const prevLiveThreads = new Set(client.liveThreads);

  // Resolve default project when client sends empty projectId on first connect
  const currentState = gateway.commandQueue.getState();
  let targetProjectId = frame.projectId;
  if (!targetProjectId) {
    let hasAnyProject = false;
    for (const id in currentState.projects) {
      const project = currentState.projects[id];
      if (!project) continue;
      hasAnyProject = true;
      if (!isHidden(project)) {
        targetProjectId = project.id;
        break;
      }
    }
    if (!targetProjectId && hasAnyProject) {
      targetProjectId = CHAT_SCOPE;
    }
  }
  const redirected = isHidden(currentState.projects[targetProjectId]);
  if (redirected) targetProjectId = CHAT_SCOPE;

  if (targetProjectId !== prevProjectId) releasePreview(gateway, client);
  if (frame.excludeArchivedHistory !== undefined) {
    client.excludeArchivedHistory = frame.excludeArchivedHistory;
  }
  const excludeArchivedHistory = client.excludeArchivedHistory === true;
  const nextLiveThreads = new Set<string>(redirected ? [] : frame.liveThreads);
  const sameEpoch = !redirected && frame.epoch === gateway.epoch;
  const sameProject =
    targetProjectId !== "" &&
    (prevProjectId === targetProjectId || (frame.lastSeq !== undefined && sameEpoch));

  const hasGroupData =
    Object.keys(currentState.repoGroups ?? {}).length > 0 ||
    Object.keys(currentState.projectIntakeReceipts ?? {}).length > 0;
  if (sameEpoch && sameProject && frame.lastSeq !== undefined && (!hasGroupData || wasSubscribed)) {
    const latestSeq = gateway.mainDb.readLatestSeq(targetProjectId);
    const catchUpDeltas = findCatchUpDeltas(gateway, targetProjectId, frame.lastSeq, latestSeq);

    if (catchUpDeltas !== null) {
      updateClientSubscription(gateway, client, true, targetProjectId, nextLiveThreads);

      for (const delta of catchUpDeltas) {
        gateway.hooks.sendFrame(client.ws, {
          t: "delta",
          prevSeq: delta.prevSeq,
          seq: delta.seq,
          ops: scopedOps(
            currentState,
            client.authContext?.mode === "remote" && client.authContext.scope === "supervisor",
            targetProjectId,
            delta.ops,
          ),
        });
      }
      client.lastSentSeq = latestSeq;
      gateway.lastSeqByProject.set(
        targetProjectId,
        Math.max(gateway.lastSeqByProject.get(targetProjectId) ?? 0, latestSeq),
      );

      // Send `stream.reset` for any live streaming message in subscribed liveThreads
      // that was newly subscribed or during reconnect catch-up.
      for (const entry of gateway.liveBuffers.values()) {
        if (entry.completed || entry.projectId !== targetProjectId) {
          continue;
        }
        if (!nextLiveThreads.has(entry.threadId)) {
          continue;
        }
        const newlyAddedThread = !prevLiveThreads.has(entry.threadId);
        const needsReconnectSync = catchUpDeltas.length > 0 || !prevProjectId;
        if (newlyAddedThread || needsReconnectSync) {
          const fullText = getLiveEntryText(entry);
          gateway.hooks.sendFrame(client.ws, {
            t: "stream.reset",
            mid: entry.messageId,
            text: fullText,
          });
          client.sentOff.set(entry.messageId, fullText.length);
        }
      }

      // Skip redundant cross-project sidebar reload on pure liveThreads updates (thread switches),
      // while keeping reconnect catch-up and explicit re-subscribes synchronized.
      const isPureLiveThreadsUpdate =
        wasSubscribed &&
        prevProjectId === targetProjectId &&
        catchUpDeltas.length === 0 &&
        !stringSetsEqual(prevLiveThreads, nextLiveThreads);
      replayReadiness(gateway, client);
      broadcastLocks(gateway, new Set([client]), false);
      if (!isPureLiveThreadsUpdate) {
        const sidebar = sidebarFrame(gateway);
        const supervisor =
          client.authContext?.mode === "remote" && client.authContext.scope === "supervisor";
        gateway.hooks.sendFrame(
          client.ws,
          hasGroupData
            ? {
                ...sidebar,
                ...groupProjection(currentState, supervisor, targetProjectId),
                ...(supervisor && sidebar.projects
                  ? { projects: sidebar.projects.map((p) => supervisorProject(currentState, p)) }
                  : {}),
              }
            : sidebar,
        );
      }
      return;
    }
  }

  if (gateway.subscribeRefreshHandler) {
    gateway.subscribeRefreshHandler.call(gateway.owner, targetProjectId);
  }

  // Full synchronous snapshot with in-memory live streaming text merged in same event loop tick
  const snap = gateway.hooks.buildSerializedSnapshotFrame(
    client,
    targetProjectId,
    redirected ? frame.projectId : undefined,
    options?.snapshotCache,
    frame.requestId,
    excludeArchivedHistory,
    nextLiveThreads,
  );

  updateClientSubscription(gateway, client, true, targetProjectId, nextLiveThreads);
  client.lastSentSeq = snap.seq;
  if (targetProjectId) {
    gateway.lastSeqByProject.set(
      targetProjectId,
      Math.max(gateway.lastSeqByProject.get(targetProjectId) ?? 0, snap.seq),
    );
  }
  client.sentOff.clear();

  // Seed sentOff for every streaming item included in the snapshot so subsequent stream frames
  // resume seamlessly from the exact UTF-16 offset without duplication.
  for (const [mid, len] of snap.streamingLengths) {
    client.sentOff.set(mid, len);
  }

  // If any live buffer in subscribed threads still has unsent text for this client
  // (e.g. live-only message not yet present in snapshot items), mark it dirty for flush.
  let markedDirty = false;
  for (const entry of gateway.liveBuffers.values()) {
    if (
      !entry.completed &&
      entry.projectId === targetProjectId &&
      nextLiveThreads.has(entry.threadId) &&
      (client.sentOff.get(entry.messageId) ?? 0) < entry.totalLen
    ) {
      gateway.dirtyLiveBuffers.add(entry);
      markedDirty = true;
    }
  }
  if (markedDirty) {
    scheduleFlush(gateway);
  }

  const trackedClient = gateway.clients.get(client.ws);
  if (trackedClient) {
    // snapshot に全 Project のスレッドが含まれるため、追加分だけを共有する。
    const cache = options?.snapshotCache;
    const catalog =
      cache?.spaceCatalog ??
      JSON.stringify({
        t: "threadSummaries",
        summaries: [],
        ...gateway.mainDb.readSpaceCatalogSummaries(),
      } satisfies ServerFrame);
    if (cache) cache.spaceCatalog = catalog;
    if (!sendSerializedFrame(gateway, trackedClient, snap.json)) return;
    // 大きな snapshot が送信待ちの場合は送信進捗を待って最新のカタログを読む。
    trackedClient.pendingSpaceCatalog =
      gateway.extremeSocketBufferedBytes > 0 &&
      getClientBufferedAmount(gateway, client.ws, trackedClient) >
        gateway.extremeSocketBufferedBytes;
    if (!trackedClient.pendingSpaceCatalog) {
      sendSerializedFrame(gateway, trackedClient, catalog);
      broadcastLocks(gateway, new Set([client]), false);
    }
    replayReadiness(gateway, client);
    return;
  }
  if (client.ws.readyState === WebSocket.OPEN) {
    client.ws.send(snap.json);
  }
}

function findCatchUpDeltas(
  gateway: GatewayState,
  projectId: string,
  lastSeq: number,
  latestSeq: number,
): DeltaHistoryEntry[] | null {
  if (lastSeq > latestSeq) {
    return null;
  }
  if (lastSeq === latestSeq) {
    return [];
  }
  const history = gateway.deltaHistory.get(projectId);
  if (!history || history.length === 0) {
    return null;
  }
  gateway.deltaHistory.delete(projectId);
  gateway.deltaHistory.set(projectId, history);
  const matching: DeltaHistoryEntry[] = [];
  let expectedPrev = lastSeq;
  const startIdx = Math.max(0, history.length - MAX_DELTA_REPLAY_BATCH);
  for (let i = startIdx; i < history.length; i += 1) {
    const entry = history[i];
    if (!entry || entry.seq <= lastSeq) {
      continue;
    }
    if (entry.prevSeq !== expectedPrev) {
      return null;
    }
    matching.push(entry);
    expectedPrev = entry.seq;
  }
  if (expectedPrev !== latestSeq) {
    return null;
  }
  const circuitSeqs = gateway.mainDb.readCircuitEventSeqsInRange(lastSeq, latestSeq);
  for (const cSeq of circuitSeqs) {
    const covered = matching.some(
      (entry) =>
        entry.prevSeq < cSeq &&
        cSeq <= entry.seq &&
        entry.ops.some((op) => op.op === "circuit.updated"),
    );
    if (!covered) {
      return null;
    }
  }
  return matching;
}

function hasIncludedArchivedThreads(
  gateway: GatewayState,
  includeThreadIds?: ReadonlySet<string>,
): boolean {
  if (!includeThreadIds || includeThreadIds.size === 0) {
    return false;
  }
  const threads = gateway.commandQueue.getState().threads;
  for (const tid of includeThreadIds) {
    if (threads[tid]?.status === "archived") {
      return true;
    }
  }
  return false;
}

function getCachedDbSnapshot(
  gateway: GatewayState,
  projectId: string,
  cache?: SnapshotBroadcastCache,
  excludeArchivedHistory = false,
  includeThreadIds?: ReadonlySet<string>,
  hasIncludedArchived?: boolean,
): CachedDbSnapshot {
  const includesArchived =
    hasIncludedArchived ??
    (excludeArchivedHistory && hasIncludedArchivedThreads(gateway, includeThreadIds));
  const snapshotMap = excludeArchivedHistory ? cache?.compactDbSnapshots : cache?.dbSnapshots;
  if (!includesArchived) {
    const cached = snapshotMap?.get(projectId);
    if (cached) {
      return cached;
    }
  }
  let liveTextMap: ReadonlyMap<string, string>;
  if (cache) {
    if (cache.liveTextMap === undefined) {
      cache.liveTextMap = gateway.owner.getLiveTextMap();
    }
    liveTextMap = cache.liveTextMap;
  } else {
    liveTextMap = gateway.owner.getLiveTextMap();
  }
  const snap = gateway.mainDb.readWorkspaceSnapshot(
    projectId,
    liveTextMap,
    gateway.safeMode,
    excludeArchivedHistory
      ? {
          excludeArchivedHistory: true,
          ...(includeThreadIds ? { includeThreadIds } : {}),
        }
      : undefined,
  );
  const streamingLengths: Array<readonly [string, number]> = [];
  for (const itemId in snap.state.items) {
    const item = snap.state.items[itemId];
    if (item && item.kind === "message" && item.status === "streaming") {
      streamingLengths.push([item.id, item.text.length]);
    }
  }
  const entry: CachedDbSnapshot = {
    seq: snap.seq,
    state: snap.state,
    streamingLengths,
  };
  if (!includesArchived) {
    snapshotMap?.set(projectId, entry);
  }
  return entry;
}

export function buildSerializedSnapshotFrame(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  projectId: string,
  redirectedFrom: string | undefined,
  cache?: SnapshotBroadcastCache,
  requestId?: string,
  excludeArchivedHistory = false,
  includeThreadIds?: ReadonlySet<string>,
): {
  readonly seq: number;
  readonly streamingLengths: readonly (readonly [string, number])[];
  readonly json: string;
} {
  const hasIncludedArchived =
    excludeArchivedHistory && hasIncludedArchivedThreads(gateway, includeThreadIds);
  const baseSnap = getCachedDbSnapshot(
    gateway,
    projectId,
    cache,
    excludeArchivedHistory,
    includeThreadIds,
    hasIncludedArchived,
  );
  // Test stubs calling private `handleSubscribe` directly may omit `authContext` / `deliveryTransport`.
  const authContext: RemoteAuthContext =
    (client as { readonly authContext?: RemoteAuthContext }).authContext ?? LOCAL_AUTH_CONTEXT;
  const isLocal = authContext.mode === "local";
  const deliveryTransport: DeliveryTransport =
    (client as { readonly deliveryTransport?: DeliveryTransport }).deliveryTransport ??
    (isLocal ? "local" : "direct_remote");
  const mediaDeliveryMode: MediaDeliveryMode =
    deliveryTransport === "e2ee" ? "e2ee_chunk" : "direct_http";
  const canUseLocalFrameCache =
    isLocal &&
    mediaDeliveryMode === "direct_http" &&
    cache !== undefined &&
    requestId === undefined &&
    (!excludeArchivedHistory || !hasIncludedArchived);
  if (canUseLocalFrameCache) {
    const directMap = excludeArchivedHistory
      ? cache.compactLocalDirectFrames
      : cache.localDirectFrames;
    const redirectedMap = excludeArchivedHistory
      ? cache.compactLocalRedirectedFrames
      : cache.localRedirectedFrames;
    const cachedJson =
      redirectedFrom === undefined
        ? directMap?.get(projectId)
        : redirectedMap?.get(projectId)?.get(redirectedFrom);
    if (cachedJson !== undefined) {
      return {
        seq: baseSnap.seq,
        streamingLengths: baseSnap.streamingLengths,
        json: cachedJson,
      };
    }
  }

  let extras: SnapshotExtras;
  if (cache) {
    if (cache.extras === undefined) {
      cache.extras = gateway.snapshotExtrasProvider?.call(gateway.owner) ?? {};
    }
    extras = cache.extras;
  } else {
    extras = gateway.snapshotExtrasProvider?.call(gateway.owner) ?? {};
  }
  const supervisor = authContext.mode === "remote" && authContext.scope === "supervisor";
  const live = gateway.commandQueue.getState();
  const groups = groupProjection(live, supervisor, projectId);
  const coord = supervisor
    ? Object.values(baseSnap.state.threads).find(
        (t) => t.projectId === projectId && t.role === "coordinator",
      )
    : null;
  const state: WorkspaceProjectionSnapshot = {
    ...baseSnap.state,
    ...groups,
    ...(supervisor
      ? {
          projects: Object.fromEntries(
            Object.values(baseSnap.state.projects).map((p) => [p.id, supervisorProject(live, p)]),
          ),
          repositories: Object.fromEntries(
            Object.values(baseSnap.state.repositories).map((r) => [
              r.id,
              { ...r, groupRepoId: null },
            ]),
          ),
          ...(coord ? { inboxPendingCount: countNotifications(live, coord.id) } : {}),
        }
      : {}),
    privilegedCommandsSupported:
      !!gateway.privileged?.supported && !gateway.safeMode.active && !!secretOwner(gateway, client),
    ...(isLocal && gateway.localProjectsPath !== undefined && gateway.localChatsPath !== undefined
      ? {
          localProjectsPath: gateway.localProjectsPath,
          localChatsPath: gateway.localChatsPath,
        }
      : {}),
    // Paired device & companion transport management is local-only; remote clients never see them.
    ...(isLocal && extras.pairedDevices !== undefined
      ? { pairedDevices: extras.pairedDevices }
      : {}),
    ...(extras.tailscaleStatus !== undefined ? { tailscaleStatus: extras.tailscaleStatus } : {}),
    ...(isLocal && extras.companionStatus !== undefined
      ? { companionStatus: extras.companionStatus }
      : {}),
    ...(extras.daemonStatus !== undefined ? { daemonStatus: extras.daemonStatus } : {}),
    ...(gateway.getEngineUsageSnapshot
      ? { engineUsage: gateway.getEngineUsageSnapshot.call(gateway.owner) }
      : {}),
    ...(extras.liveManifestSha256ByThread !== undefined
      ? { liveManifestSha256ByThread: extras.liveManifestSha256ByThread }
      : {}),
    mediaDeliveryMode,
    authContext,
  };
  const json = JSON.stringify({
    t: "snapshot",
    ...(requestId !== undefined ? { requestId } : {}),
    ...(redirectedFrom !== undefined ? { redirectedFrom } : {}),
    epoch: gateway.epoch,
    seq: baseSnap.seq,
    state,
  });
  if (canUseLocalFrameCache) {
    if (redirectedFrom === undefined) {
      const directMap = excludeArchivedHistory
        ? cache.compactLocalDirectFrames
        : cache.localDirectFrames;
      directMap?.set(projectId, json);
    } else if (excludeArchivedHistory) {
      cache.compactLocalRedirectedFrames ??= new Map();
      let byRedirect = cache.compactLocalRedirectedFrames.get(projectId);
      if (!byRedirect) {
        byRedirect = new Map();
        cache.compactLocalRedirectedFrames.set(projectId, byRedirect);
      }
      byRedirect.set(redirectedFrom, json);
    } else {
      cache.localRedirectedFrames ??= new Map();
      let byRedirect = cache.localRedirectedFrames.get(projectId);
      if (!byRedirect) {
        byRedirect = new Map();
        cache.localRedirectedFrames.set(projectId, byRedirect);
      }
      byRedirect.set(redirectedFrom, json);
    }
  }
  return {
    seq: baseSnap.seq,
    streamingLengths: baseSnap.streamingLengths,
    json,
  };
}

export function groupProjection(
  state: OrchestratorState,
  supervisor: boolean,
  scope: string,
): GroupProjection {
  const groups = Object.values(state.repoGroups ?? {});
  if (supervisor) {
    const visible = new Set(
      Object.values(state.projects)
        .filter((p) => !isHidden(p))
        .map((p) => p.repoGroupId),
    );
    return {
      repoGroups: Object.fromEntries(
        groups
          .filter((g) => visible.has(g.id) && !isHidden(g))
          .map(({ id, name }) => [id, { id, name }]),
      ),
    };
  }
  const projectIntakes: Record<string, ProjectIntakeCard> = {};
  const receipts = Object.values(state.projectIntakeReceipts ?? {});
  if (receipts.length) {
    const replies = new Map<string, { text: string; ordinal: number }>();
    const pending = new Set(
      Object.values(state.decisions)
        .filter((d) => d.status === "pending")
        .map((d) => d.projectId),
    );
    // 配送後の会話で紐づいた依頼も、起点のターンから追跡する。
    type Request = OrchestratorState["workRequests"][string];
    const requests = new Map<string, Set<Request>>();
    const link = (turnId: string | null | undefined, request: Request | undefined) => {
      if (!turnId || !request) return;
      const list = requests.get(turnId) ?? new Set<Request>();
      list.add(request);
      requests.set(turnId, list);
    };
    for (const request of Object.values(state.workRequests)) {
      link(request.originTurnId, request);
      link(request.latestCoordinatorTurnId, request);
    }
    const latest = new Map<string, string>();
    for (const item of Object.values(state.promptIntakes)) {
      const id = item.workRequestId ?? item.targetWorkRequestId;
      if (id) link(item.turnId, state.workRequests[id]);
      const previous = state.promptIntakes[latest.get(item.projectId) ?? ""];
      if (!previous || previous.createdAt <= item.createdAt)
        latest.set(item.projectId, item.userMessageId);
    }
    if (scope !== "@global")
      for (const m of Object.values(state.messages)) {
        if (m.role !== "assistant" || m.status !== "complete" || !m.turnId || !m.text) continue;
        if ((replies.get(m.turnId)?.ordinal ?? -1) < (m.ordinal ?? 0))
          replies.set(m.turnId, { text: m.text, ordinal: m.ordinal ?? 0 });
      }
    for (const {
      id,
      dispatchId,
      projectId,
      coordinatorThreadId,
      createdAt,
      deliveredTurnId,
    } of receipts) {
      if (isHidden(state.projects[projectId])) continue;
      const turn = deliveredTurnId ? state.turns[deliveredTurnId] : null;
      const linked = turn
        ? [...(requests.get(turn.id) ?? [])].filter((r) => r.projectId === projectId)
        : [];
      const open = linked.filter((r) => !r.closure);
      const waiting =
        open.some((r) => r.waits.some((w) => w.kind === "await_reply")) ||
        (pending.has(projectId) &&
          (open.length > 0 ||
            turn?.status !== "completed" ||
            (!linked.length &&
              state.promptIntakes[latest.get(projectId) ?? ""]?.turnId === deliveredTurnId)));
      const status = !deliveredTurnId
        ? "pending"
        : !turn
          ? "interrupted"
          : turn.status === "failed" || turn.status === "interrupted"
            ? turn.status
            : waiting
              ? "waiting_on_user"
              : turn.status === "completed" && !open.length
                ? "completed"
                : "running";
      const reply = linked.find((r) => r.latestReportTurnId)?.latestReportTurnId ?? deliveredTurnId;
      const excerpt = reply ? replies.get(reply)?.text.slice(0, 240) : undefined;
      projectIntakes[id] = {
        id,
        dispatchId,
        projectId,
        coordinatorThreadId,
        createdAt,
        deliveredTurnId,
        status,
        ...(excerpt ? { excerpt } : {}),
      };
    }
  }
  return {
    repoGroups: state.repoGroups ?? {},
    repoGroupRepositories: state.repoGroupRepositories ?? {},
    projectIntakes,
  };
}
export function supervisorProject(state: OrchestratorState, p: Project) {
  return p.repoGroupId &&
    (isHidden(p) || !state.repoGroups[p.repoGroupId] || isHidden(state.repoGroups[p.repoGroupId]))
    ? { ...p, repoGroupId: null }
    : p;
}
export function scopedOps(
  state: OrchestratorState,
  supervisor: boolean,
  scope: string,
  ops: readonly ProjectionOp[],
): readonly ProjectionOp[] {
  if (!supervisor) return ops;
  return ops.map((op) => {
    if (op.op === "repoGroups.changed")
      return { op: op.op, ...groupProjection(state, true, scope) };
    if (op.op === "inbox.summaryUpdated")
      return { ...op, pendingCount: countNotifications(state, op.threadId) };
    if (op.op === "project.upserted")
      return {
        ...op,
        project: supervisorProject(state, op.project),
        ...(op.repository ? { repository: { ...op.repository, groupRepoId: null } } : {}),
      };
    if (op.op === "repositories.changed")
      return { ...op, repositories: op.repositories.map((r) => ({ ...r, groupRepoId: null })) };
    return op;
  });
}
function countNotifications(state: OrchestratorState, threadId: string) {
  return Object.values(state.inboxItems).filter(
    (i) => i.threadId === threadId && i.status === "pending" && i.kind !== "user_message",
  ).length;
}
