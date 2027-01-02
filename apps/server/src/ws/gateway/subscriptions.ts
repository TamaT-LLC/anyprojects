import {
  type GroupDetails,
  type GroupProjection,
  isIntakeTerminalStatus,
  type Project,
  type ProjectIntakeCard,
  type ProjectionOp,
} from "@anyprojects/contracts";
import { projectBlockers } from "../../orchestrator/state-machine/decide-repo-groups.js";
import { countGroupWorkers } from "../../orchestrator/state-machine/state-helpers.js";
import {
  getOrchestratorStateIndex,
  type OrchestratorState,
} from "../../orchestrator/state-machine.js";
import { fullDevice, secretOwner } from "./auth.js";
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
  LiveStreamEntry,
  SnapshotBroadcastCache,
} from "./client-state.js";
import { getClientBufferedAmount, sendSerializedFrame } from "./delivery.js";
import type { GatewayState } from "./gateway-state.js";
import { indexLandings, intakeResult } from "./intake-results.js";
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
  for (const g of Object.values(currentState.repoGroups ?? {}))
    if (g.coordinatorThreadId) nextLiveThreads.delete(g.coordinatorThreadId);
  const sameEpoch = !redirected && frame.epoch === gateway.epoch;
  const sameProject =
    targetProjectId !== "" &&
    (prevProjectId === targetProjectId || (frame.lastSeq !== undefined && sameEpoch));

  if (sameEpoch && sameProject && frame.lastSeq !== undefined) {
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
        const hasGroupData =
          Object.keys(currentState.repoGroups ?? {}).length > 0 ||
          Object.keys(currentState.projectIntakeReceipts ?? {}).length > 0;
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

export function groupClosedCounts(state: OrchestratorState) {
  const counts = new Map<string, number>();
  for (const p of Object.values(state.projects)) {
    if (p.repoGroupId && p.library?.status === "archived")
      counts.set(p.repoGroupId, (counts.get(p.repoGroupId) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

type DetailRequest = Extract<ClientFrame, { t: "requestGroupDetails" }>;
type DetailView = { request: DetailRequest; last?: string; offsets?: Map<string, number> };
type DetailKey = DetailRequest["view"] | "coordinator";
// 表示中のパネルだけを更新する。Project の購読先・seq・liveThreads は変更しない。
const views = new WeakMap<ClientSubscriptionState, Map<DetailKey, DetailView>>();
export function setGroupView(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  request: DetailRequest,
) {
  const open = views.get(client) ?? new Map<DetailKey, DetailView>();
  const key =
    request.view === "group" && request.coordinator === true ? "coordinator" : request.view;
  if (request.id === null) {
    if (open.get(key)?.request.requestId === request.requestId) open.delete(key);
    return;
  }
  open.set(key, { request });
  views.set(client, open);
  refreshGroupViews(gateway, client, gateway.commandQueue.getState());
}

export function groupDetails(state: OrchestratorState, request: DetailRequest): GroupDetails {
  const { id, view } = request;
  if (!id) return {};
  const p = view === "project" ? state.projects[id] : undefined;
  if (view === "project" && (!p || isHidden(p))) return {};
  const groupId = p ? p.repoGroupId : id;
  const group = groupId ? state.repoGroups[groupId] : undefined;
  if (view === "group" && request.coordinator === true) {
    if (!group || isHidden(group)) return {};
    const root = group.coordinatorThreadId;
    const recent = root
      ? Object.values(state.messages)
          .filter((m) => m.threadId === root && (m.role === "assistant" || m.role === "user"))
          .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
          .slice(-40)
      : [];
    const activeTurnId = root
      ? (getOrchestratorStateIndex(state).activeTurnIdsByThread.get(root)?.values().next().value ??
        null)
      : null;
    // 専用ターンには必ず人間の発話があるため、応答前に失敗しても最新の結果を引ける。
    const latestId = activeTurnId ?? recent.at(-1)?.turnId;
    const latest = latestId ? state.turns[latestId] : undefined;
    return {
      coordinator: {
        busy: activeTurnId !== null,
        activeTurnId,
        latestTurn: latest
          ? {
              status: latest.status,
              errorKind:
                latest.status !== "failed"
                  ? null
                  : latest.errorKind === "QuotaExceededError"
                    ? "quota"
                    : "unknown",
            }
          : null,
        messages: recent.map(({ id, role, text, status }) => ({ id, role, text, status })),
      },
    };
  }
  const architecture =
    group && !isHidden(group) ? state.repoGroupContextDocs[`${group.id}:architecture`] : undefined;
  const discoveries =
    architecture && !p && request.discoveries
      ? state.repoGroupContextDocs[`${groupId}:discoveries`]
      : undefined;
  return {
    ...(architecture ? { architecture } : {}),
    ...(discoveries
      ? {
          discoveries: {
            ...discoveries,
            sections: [
              ...discoveries.sections,
              ...Object.values(state.repoGroupContextEntries)
                .filter(
                  (e) =>
                    e.repoGroupId === groupId &&
                    e.docName === "discoveries" &&
                    e.status !== "retired",
                )
                .map((e) => ({ sectionId: e.id, heading: e.title, body: e.body })),
            ],
          },
        }
      : {}),
    ...(p
      ? {
          project: {
            id: p.id,
            repoGroupId: p.repoGroupId ?? null,
            blockers: projectBlockers(state, p.id),
            subscriptions: Object.values(state.subscriptions)
              .filter((s) => s.projectId === id && s.enabled)
              .map(({ id, name, updatedAt }) => ({ id, name, updatedAt })),
            decisions: (state.sharedContextByProject[id]?.entries ?? [])
              .filter((e) => e.docName === "decisions" && e.status !== "retired")
              .map(({ id, title, body }) => ({ id, title, body })),
          },
        }
      : group && !isHidden(group)
        ? {
            workers: countGroupWorkers(state, group.id, undefined, true),
            closeProposals: Object.keys(state.groupLedger ?? {}).filter(
              (id) =>
                state.groupLedger?.[id]?.closeGroupId === group.id &&
                state.projects[id]?.repoGroupId === group.id &&
                !isHidden(state.projects[id]),
            ),
          }
        : {}),
  };
}
export function refreshGroupViews(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  state: OrchestratorState,
  affected?: Set<string>,
) {
  const open = views.get(client);
  if (!open?.size || (client.authContext.mode === "remote" && client.authContext.scope !== "full"))
    return;
  for (const view of open.values()) {
    const { request } = view;
    if (
      request.coordinator &&
      client.authContext.mode === "remote" &&
      !fullDevice(gateway, client.authContext.deviceId)
    ) {
      open.delete("coordinator");
      continue;
    }
    if (
      request.coordinator !== true &&
      affected &&
      !affected.has("@global") &&
      request.id &&
      !affected.has(request.id)
    )
      continue;
    if (
      request.coordinator === true &&
      affected &&
      !affected.has("@global") &&
      !affected.has(CHAT_SCOPE)
    )
      continue;
    const details = groupDetails(state, request);
    const json = JSON.stringify({
      t: "groupDetails",
      requestId: request.requestId,
      details,
    } satisfies ServerFrame);
    if (view.last !== json) {
      let frame = json;
      if (details.coordinator) {
        const offsets = new Map<string, number>();
        const messages = details.coordinator.messages.map((m) => {
          if (m.status !== "streaming") return m;
          const entry = gateway.liveBuffers.get(m.id);
          const text = entry ? getLiveEntryText(entry) : m.text;
          offsets.set(m.id, text.length);
          return { ...m, text };
        });
        view.offsets = offsets;
        frame = JSON.stringify({
          t: "groupDetails",
          requestId: request.requestId,
          details: { coordinator: { ...details.coordinator, messages } },
        } satisfies ServerFrame);
      }
      if (sendSerializedFrame(gateway, client, frame)) view.last = json;
    }
  }
}

// 通常の liveThreads / 差分履歴には入れず、専用ビューの購読世代ごとに送信位置を管理する。
export function flushGroupStream(gateway: GatewayState, entry: LiveStreamEntry, force: boolean) {
  if (entry.projectId !== CHAT_SCOPE) return undefined;
  const group = Object.values(gateway.commandQueue.getState().repoGroups ?? {}).find(
    (g) => g.coordinatorThreadId === entry.threadId,
  );
  if (!group) return undefined;
  if (isHidden(group)) return false;
  let deferred = false;
  for (const client of gateway.subscribedClients) {
    const view = views.get(client)?.get("coordinator");
    if (
      !view ||
      view.request.id !== group.id ||
      (client.authContext.mode === "remote" &&
        (client.authContext.scope !== "full" || !fullDevice(gateway, client.authContext.deviceId)))
    )
      continue;
    const off = view.offsets?.get(entry.messageId);
    if (off === undefined || off >= entry.totalLen) continue;
    if (
      !force &&
      getClientBufferedAmount(gateway, client.ws, client) > gateway.bufferedAmountHighWaterMark
    ) {
      deferred = true;
      continue;
    }
    const text = getLiveEntryText(entry).slice(off);
    if (
      sendSerializedFrame(
        gateway,
        client,
        JSON.stringify({
          t: "groupDetails",
          requestId: view.request.requestId,
          details: { coordinatorChunk: { id: entry.messageId, off, text } },
        } satisfies ServerFrame),
      )
    )
      view.offsets?.set(entry.messageId, entry.totalLen);
  }
  return deferred;
}

export function groupProjection(
  state: OrchestratorState,
  supervisor: boolean,
  scope: string,
): GroupProjection {
  if (supervisor) {
    const groups = Object.values(state.repoGroups ?? {});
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
  return {
    groupClosedCounts: groupClosedCounts(state),
    repoGroups: state.repoGroups ?? {},
    repoGroupRepositories: state.repoGroupRepositories ?? {},
    projectIntakes: intakeCards(state, scope),
  };
}

function intakeCards(state: OrchestratorState, scope: string, projectId?: string) {
  const projectIntakes: Record<string, ProjectIntakeCard> = {};
  if (!state.projectIntakeReceipts) return projectIntakes;
  const index = getOrchestratorStateIndex(state);
  const keys =
    projectId === undefined
      ? Object.keys(state.projectIntakeReceipts)
      : index.intakeKeysByProject.get(projectId);
  if (!keys) return projectIntakes;
  const receipts = Array.from(keys, (key) => state.projectIntakeReceipts[key]).filter((i) => !!i);
  if (receipts.length) {
    const pending = new Set(
      Object.values(state.decisions)
        .filter((d) => d.status === "pending")
        .map((d) => d.projectId),
    );
    // 配送への所属は起点と発話の明示リンクで判定する。同じターンで別件も更新できる。
    type Request = OrchestratorState["workRequests"][string];
    const requests = new Map<string, Set<Request>>();
    const link = (turnId: string | null | undefined, request: Request | undefined) => {
      if (!turnId || !request) return;
      const list = requests.get(turnId) ?? new Set<Request>();
      list.add(request);
      requests.set(turnId, list);
    };
    for (const request of Object.values(state.workRequests)) {
      if (projectId !== undefined && request.projectId !== projectId) continue;
      link(request.originTurnId, request);
    }
    const latest = new Map<string, string>();
    for (const item of Object.values(state.promptIntakes)) {
      if (projectId !== undefined && item.projectId !== projectId) continue;
      const id = item.workRequestId ?? item.targetWorkRequestId;
      if (id) link(item.turnId, state.workRequests[id]);
      const previous = state.promptIntakes[latest.get(item.projectId) ?? ""];
      if (!previous || previous.createdAt <= item.createdAt)
        latest.set(item.projectId, item.userMessageId);
    }
    let landings: ReturnType<typeof indexLandings> | undefined;
    const getLandings = () => (landings ??= indexLandings(state));
    for (const {
      id,
      originKind,
      originMessageId,
      dispatchId,
      projectId,
      coordinatorThreadId,
      createdAt,
      deliveredTurnId,
      holdStatus,
      afterIntakeIds,
      releaseGate,
      settledOutcome,
      settledAt,
    } of receipts) {
      const project = state.projects[projectId];
      if (!project || isHidden(project)) continue;
      const receipt = state.groupDispatchReceipts[dispatchId];
      const inConversation =
        originKind === "group_coordinator" &&
        originMessageId &&
        receipt?.originKind === originKind &&
        receipt.originMessageId === originMessageId &&
        project.repoGroupId === receipt.repoGroupId &&
        receipt.deliveries.some((d) => d.projectId === projectId && d.intakeId === id);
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
      // 複数の作業を配達した場合は全件の終端を待ち、失敗・取消・旧版の結果欠落を優先する。
      const outcome = linked.some((r) => r.closure?.outcome === "failed")
        ? "failed"
        : linked.some((r) => r.closure?.outcome === "cancelled")
          ? "cancelled"
          : (inConversation && !linked.length) ||
              linked.some((r) => r.closure?.outcome !== "completed")
            ? "outcome_unknown"
            : "completed";
      const status = !deliveredTurnId
        ? "pending"
        : !turn
          ? "interrupted"
          : turn.status === "failed" || turn.status === "interrupted"
            ? turn.status
            : waiting
              ? "waiting_on_user"
              : turn.status === "completed" && !open.length
                ? outcome
                : "running";
      const reply = linked.find((r) => r.latestReportTurnId)?.latestReportTurnId ?? deliveredTurnId;
      let excerpt: string | undefined;
      if (reply && scope !== "@global") {
        let ordinal = -1;
        for (const mid of index.assistantRepliesByTurn.get(reply) ?? []) {
          const m = state.messages[mid];
          if (!m?.text || (m.ordinal ?? 0) <= ordinal) continue;
          ordinal = m.ordinal ?? 0;
          excerpt = m.text.slice(0, 240);
        }
      }
      projectIntakes[id] = {
        id,
        dispatchId,
        projectId,
        coordinatorThreadId,
        createdAt,
        deliveredTurnId,
        holdStatus,
        afterIntakeIds,
        releaseGate,
        settledOutcome,
        settledAt,
        status,
        originMessageId: inConversation ? originMessageId : null,
        ...(inConversation && isIntakeTerminalStatus(status)
          ? {
              terminalAt: linked.reduce(
                (time, r) => Math.max(time, r.closure?.closedAt ?? 0),
                turn?.endedAt ?? createdAt,
              ),
              result: intakeResult(state, project, linked, getLandings),
            }
          : {}),
        ...(excerpt && reply ? { excerpt, excerptTurnId: reply } : {}),
      };
    }
  }
  return projectIntakes;
}
// 差分の候補はイベントの Project に限定する。通常会話と無関係な Worker の完了では
// 配送台帳もメッセージ履歴も走査しない。
export function changedIntakeCards(
  result: import("../../runtime/command-queue.js").ExecutedCommandResult,
) {
  const { state, previousState } = result;
  const changes = new Map<string, GroupProjection>();
  if (!state.projectIntakeReceipts) return changes;
  const candidates = new Set<string>();
  const index = getOrchestratorStateIndex(state);
  if (!index.intakeKeysByProject.size) return changes;
  for (const e of result.events) {
    const id = e.projectId;
    if (candidates.has(id) || !index.intakeKeysByProject.has(id)) continue;
    switch (e.eventType) {
      case "MessageCompleted":
        if (
          state.messages[e.payload.messageId]?.role !== "assistant" ||
          state.threads[e.payload.threadId]?.role !== "coordinator"
        )
          continue;
        if (
          !index.deliveredInboxByTurn.has(e.payload.turnId) &&
          !Object.values(state.workRequests).some(
            (r) => r.projectId === id && r.latestReportTurnId === e.payload.turnId,
          )
        )
          continue;
        break;
      case "InboxBatchDelivered":
      case "TurnCompleted":
      case "TurnFailed":
      case "TurnInterrupted":
        if (!index.deliveredInboxByTurn.has(e.payload.turnId)) continue;
        break;
      case "LibraryItemChanged":
        if (e.payload.target.kind !== "project") continue;
        break;
      case "ProjectIntakeSettled":
      case "ProjectIntakeReleased":
      case "ProjectIntakeReservationCancelled":
      case "ProjectIntakeEnqueued":
      case "ProjectGroupAssigned":
      case "ProjectClosed":
      case "PullRequestMerged":
      case "RepositoryBaseAdvanced":
      case "IntegrationTrainUpdated":
      case "VerificationRecorded":
      case "WorkRequestUpserted":
      case "CoordinatorPromptIntakeUpserted":
      case "DecisionUpserted":
      case "DecisionResolved":
      case "DecisionInvalidated":
        break;
      default:
        continue;
    }
    candidates.add(id);
  }
  for (const projectId of candidates) {
    const old = previousState ? intakeCards(previousState, "", projectId) : {};
    const next = intakeCards(state, "", projectId);
    const changed = Object.values(next).filter((card) => {
      const prior = old[card.id];
      return (
        !prior ||
        prior.status !== card.status ||
        prior.holdStatus !== card.holdStatus ||
        prior.settledOutcome !== card.settledOutcome ||
        prior.settledAt !== card.settledAt ||
        prior.originMessageId !== card.originMessageId ||
        prior.terminalAt !== card.terminalAt ||
        JSON.stringify(prior.result) !== JSON.stringify(card.result) ||
        prior.deliveredTurnId !== card.deliveredTurnId ||
        prior.excerptTurnId !== card.excerptTurnId ||
        prior.excerpt !== card.excerpt
      );
    });
    const removed = Object.keys(old).filter((id) => !next[id]);
    if (changed.length || removed.length)
      changes.set(projectId, {
        groupPatch: true,
        ...(changed.length
          ? { projectIntakes: Object.fromEntries(changed.map((card) => [card.id, card])) }
          : {}),
        ...(removed.length ? { removedIntakeIds: removed } : {}),
      });
  }
  return changes;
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
  return ops
    .filter((op) => op.op !== "repoGroups.changed" || !op.groupPatch)
    .map((op) => {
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
