import { hiddenThread, isClientStillAuthorized } from "./auth.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import {
  CHAT_SCOPE,
  type ClientFrame,
  DEFAULT_TIMELINE_PAGE_LIMIT,
  GLOBAL_SCOPE,
  isHidden,
} from "./protocol.js";
import { getLiveEntryText } from "./utf16-stream.js";

const MAX_IN_FLIGHT_HTML_READS_PER_CLIENT = 8;

export function handleRequestBody(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  mid: string,
): void {
  const live = gateway.liveBuffers.get(mid);
  const threadId =
    live?.threadId ??
    gateway.commandQueue.getState().messages[mid]?.threadId ??
    gateway.mainDb.readMessageThreadId?.(mid) ??
    undefined;
  if (threadId && hiddenThread(gateway, threadId)) return;
  const body = live ? getLiveEntryText(live) : (gateway.mainDb.readMessageBody(mid) ?? "");
  gateway.hooks.sendFrame(client.ws, {
    t: "body",
    mid,
    text: body,
  });
}

export async function handleHtmlArtifact(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  {
    requestId,
    projectId,
    threadId,
    artifactId,
  }: Extract<ClientFrame, { t: "requestHtmlArtifact" }>,
) {
  const lookup = () =>
    client.subscribed &&
    client.projectId === projectId &&
    gateway.clients.has(client.ws) &&
    isClientStillAuthorized(gateway, client) &&
    !hiddenThread(gateway, threadId)
      ? gateway.mainDb.readHtmlArtifact(projectId, threadId, artifactId)
      : undefined;
  try {
    const artifact = lookup();
    if (artifact && gateway.dataDir) {
      if (client.pendingHtmlReads >= MAX_IN_FLIGHT_HTML_READS_PER_CLIENT) {
        gateway.hooks.sendFrame(client.ws, {
          t: "htmlArtifact",
          requestId,
          ok: false,
          code: "BUSY",
        });
        return;
      }
      const store = gateway.commandQueue.getHtmlArtifactStore(gateway.dataDir);
      client.pendingHtmlReads++;
      const html = await store.read(artifact.sha256, artifact.byteLength).finally(() => {
        client.pendingHtmlReads--;
      });
      // 読み取り中の MoveChat、購読変更、端末失効も反映する。
      const current = lookup();
      if (current?.sha256 === artifact.sha256) {
        const schema =
          current.kind === "interactive" ? gateway.mainDb.readSurfaceSchema(artifactId) : undefined;
        gateway.hooks.sendFrame(client.ws, {
          t: "htmlArtifact",
          requestId,
          ok: true,
          artifact: current,
          html,
          ...(schema ? { schema } : {}),
        });
        return;
      }
    }
  } catch {
    // 非公開の識別子、欠損、破損は区別しない。
  }
  if (gateway.clients.has(client.ws) && isClientStillAuthorized(gateway, client))
    gateway.hooks.sendFrame(client.ws, {
      t: "htmlArtifact",
      requestId,
      ok: false,
      code: "NOT_FOUND",
    });
}

function authorizeThreadHistoryRead(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  threadId: string,
): { readonly projectId: string } | null {
  if (
    !client.subscribed ||
    !gateway.clients.has(client.ws) ||
    !isClientStillAuthorized(gateway, client) ||
    !client.projectId ||
    client.projectId === GLOBAL_SCOPE
  ) {
    return null;
  }
  const state = gateway.commandQueue.getState();
  if (client.projectId !== CHAT_SCOPE) {
    const project = state.projects[client.projectId];
    if (!project || isHidden(project)) {
      return null;
    }
  }
  const thread = state.threads[threadId];
  if (!thread || thread.projectId !== client.projectId || hiddenThread(gateway, threadId)) {
    return null;
  }
  return { projectId: client.projectId };
}

export function handleRequestThreadHistory(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "requestThreadHistory" }>,
): void {
  const auth = authorizeThreadHistoryRead(gateway, client, frame.threadId);
  if (!auth) {
    gateway.hooks.sendFrame(client.ws, {
      t: "threadHistory",
      requestId: frame.requestId,
      threadId: frame.threadId,
      timeline: [],
      items: {},
    });
    return;
  }
  const liveTextMap = gateway.owner.getLiveTextMap();
  const history = gateway.mainDb.readThreadHistory(frame.threadId, liveTextMap);
  // Do not advance client.sentOff here: on-demand history frames can be discarded as stale
  // or merged non-destructively on the client; authoritative live stream offsets are synced
  // only by subscribe/snapshot/delta/flush (Invariant I2).
  gateway.hooks.sendFrame(client.ws, {
    t: "threadHistory",
    requestId: frame.requestId,
    threadId: frame.threadId,
    timeline: history?.timeline ?? [],
    items: history?.items ?? {},
    ...(history
      ? {
          turns: history.turns,
          ...(Object.keys(history.elicitations).length > 0
            ? { elicitations: history.elicitations }
            : {}),
          ...(Object.keys(history.permissions).length > 0
            ? { permissions: history.permissions }
            : {}),
          hasMore: history.hasMore,
          oldestOrdinal: history.oldestOrdinal,
        }
      : {}),
  });
}

export function handleRequestTimelinePage(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "requestTimelinePage" }>,
): void {
  const reject = () => {
    gateway.hooks.sendFrame(client.ws, {
      t: "timelinePage",
      requestId: frame.requestId,
      threadId: frame.threadId,
      itemIds: [],
      items: {},
      turns: {},
      hasMore: false,
      oldestOrdinal: null,
      error: "NOT_FOUND",
    });
  };
  const auth = authorizeThreadHistoryRead(gateway, client, frame.threadId);
  if (!auth) {
    reject();
    return;
  }
  const liveTextMap = gateway.owner.getLiveTextMap();
  const page = gateway.mainDb.readThreadTimelinePage(
    auth.projectId,
    frame.threadId,
    frame.beforeOrdinal,
    frame.limit ?? DEFAULT_TIMELINE_PAGE_LIMIT,
    liveTextMap,
  );
  if (!page) {
    reject();
    return;
  }
  // Never advance client.sentOff from a historical timelinePage response: if the client
  // discards a stale page or preserves existing streaming items, advancing sentOff would
  // skip live stream suffixes (Invariant I2).
  gateway.hooks.sendFrame(client.ws, {
    t: "timelinePage",
    requestId: frame.requestId,
    threadId: frame.threadId,
    itemIds: page.itemIds,
    items: page.items,
    turns: page.turns,
    ...(Object.keys(page.elicitations).length > 0 ? { elicitations: page.elicitations } : {}),
    ...(Object.keys(page.permissions).length > 0 ? { permissions: page.permissions } : {}),
    hasMore: page.hasMore,
    oldestOrdinal: page.oldestOrdinal,
  });
}
