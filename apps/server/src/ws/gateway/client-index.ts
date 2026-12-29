import { isClientStillAuthorized } from "./auth.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import {
  isClientFrameAllowedForAuthContext,
  type McpReadiness,
  projectFolderLocksForClient,
  type ServerFrame,
} from "./protocol.js";

export function unindexClientSubscription(
  gateway: GatewayState,
  client: ClientSubscriptionState,
): void {
  gateway.subscribedClients.delete(client);
  const projSet = gateway.clientsByProject.get(client.projectId);
  if (projSet) {
    projSet.delete(client);
    if (projSet.size === 0) {
      gateway.clientsByProject.delete(client.projectId);
    }
  }
  for (const tid of client.liveThreads) {
    const threadSet = gateway.clientsByLiveThread.get(tid);
    if (threadSet) {
      threadSet.delete(client);
      if (threadSet.size === 0) {
        gateway.clientsByLiveThread.delete(tid);
      }
    }
  }
}

export function sendReadiness(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  projectId: string,
  frame: McpReadiness,
) {
  if (
    client.subscribed &&
    client.projectId === projectId &&
    client.liveThreads.has(frame.threadId) &&
    isClientStillAuthorized(gateway, client)
  ) {
    const allowed = isClientFrameAllowedForAuthContext(
      {
        t: "resolveMcpReadiness",
        threadId: frame.threadId,
        turnId: frame.turnId,
        action: "retry",
      },
      client.authContext,
      client.deliveryTransport,
    );
    gateway.hooks.sendFrame(
      client.ws,
      allowed ? frame : { ...frame, canContinue: false, canRetry: false },
    );
  }
}

// 初回 snapshot の受信前はホスト確認中のクライアントが通知を破棄する。
export function replayReadiness(gateway: GatewayState, client: ClientSubscriptionState) {
  for (const id of client.liveThreads) {
    const pending = gateway.readiness.get(id);
    if (pending) sendReadiness(gateway, client, pending.projectId, pending.frame);
  }
}

export function updateClientSubscription(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  subscribed: boolean,
  nextProjectId: string,
  nextLiveThreads: Set<string>,
): void {
  const tracked = gateway.clients.has(client.ws);
  if (tracked) {
    unindexClientSubscription(gateway, client);
  }
  client.subscribed = subscribed;
  client.projectId = nextProjectId;
  client.liveThreads = nextLiveThreads;
  if (tracked && subscribed) {
    gateway.subscribedClients.add(client);
    let projSet = gateway.clientsByProject.get(nextProjectId);
    if (!projSet) {
      projSet = new Set();
      gateway.clientsByProject.set(nextProjectId, projSet);
    }
    projSet.add(client);
    for (const tid of nextLiveThreads) {
      let threadSet = gateway.clientsByLiveThread.get(tid);
      if (!threadSet) {
        threadSet = new Set();
        gateway.clientsByLiveThread.set(tid, threadSet);
      }
      threadSet.add(client);
    }
  }
}

export function broadcastLocks(
  gateway: GatewayState,
  clients = gateway.subscribedClients,
  advance = true,
) {
  if (advance) gateway.folderLocksRevision++;
  if (!clients.size || !gateway.folderLocks) return;
  try {
    const locks = gateway.folderLocks.snapshot();
    const repositories = locks.size ? gateway.mainDb.listActiveProjectRepositories() : [];
    const input = {
      locks,
      repositories,
      activeProjectIds: new Set(repositories.map((r) => r.projectId)),
      visibleRepoIds: new Set(repositories.map((r) => r.id)),
      visibleThreadIds: locks.size
        ? gateway.mainDb.visibleSpaceThreadIds(
            [...locks.values()].flatMap((lock) =>
              lock.ownerThreadId
                ? [lock.ownerThreadId, ...lock.waitingThreadIds]
                : lock.waitingThreadIds,
            ),
          )
        : new Set<string>(),
    };
    for (const client of clients) {
      if (client.pendingSpaceCatalog || client.authContext.scope === "chat") continue;
      const authScope = client.authContext.mode === "local" ? "local" : client.authContext.scope;
      gateway.hooks.sendFrame(client.ws, {
        t: "space.folderLocks",
        epoch: gateway.epoch,
        revision: gateway.folderLocksRevision,
        byRepoId: projectFolderLocksForClient({ ...input, authScope }),
      });
    }
  } catch (error) {
    console.error("Space lock broadcast failed", error);
  }
}

export function sidebarFrame(
  gateway: GatewayState,
): Extract<ServerFrame, { t: "threadSummaries" }> {
  const { projects, threadSummaries, libraryItems } = gateway.mainDb.readSidebar();
  return {
    t: "threadSummaries",
    ...gateway.mainDb.readSpaceCatalogSummaries(),
    projects: Object.values(projects),
    summaries: Object.values(threadSummaries),
    libraryItems,
  };
}

export function releasePreview(gateway: GatewayState, client: ClientSubscriptionState): void {
  gateway.previewClients.delete(client);
  client.preview?.close();
  client.preview = null;
}
