import type { OrchestratorState } from "../../orchestrator/state-machine.js";
import { getMediaTicketTargetId } from "../media-ticket.js";
import { isClientStillAuthorized } from "./auth.js";
import type {
  ClientSubscriptionState,
  InFlightE2eeMediaRead,
  OpenE2eeMediaTransfer,
} from "./client-state.js";
import { getClientBufferedAmount } from "./delivery.js";
import type { GatewayState } from "./gateway-state.js";
import {
  canReadProjectMedia,
  isTargetHidden,
  isTargetHiddenInState,
  MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT,
  resolveTranscodeStatus,
  sendMediaError,
} from "./media-access.js";
import { fsConstants, fsRead, open, type Readable, randomUUID, WebSocket } from "./platform.js";
import {
  type ClientFrame,
  classifyMediaMimeType,
  isMediaTicketTarget,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  type MediaArtifact,
  type MediaErrorCode,
  type MediaTicketTarget,
} from "./protocol.js";
import { scheduleFlush } from "./utf16-stream.js";

const MAX_IN_FLIGHT_MEDIA_READS_PER_CLIENT = 4;
const E2EE_MEDIA_BACKPRESSURE_WATERMARK_BYTES = MAX_E2EE_MEDIA_CHUNK_BYTES;

function readFromFd(fd: number, offset: number, length: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    const step = () => {
      if (totalRead >= length) {
        resolvePromise(buf);
        return;
      }
      fsRead(fd, buf, totalRead, length - totalRead, offset + totalRead, (err, bytesRead) => {
        if (err) {
          reject(err);
          return;
        }
        if (bytesRead === 0) {
          reject(new Error("Unexpected EOF while reading media fd"));
          return;
        }
        totalRead += bytesRead;
        step();
      });
    };
    step();
  });
}

function readFromStreamExact(stream: Readable, expectedLength: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      chunks.push(buf);
    });
    stream.once("error", reject);
    stream.once("end", () => {
      if (total !== expectedLength) {
        reject(new Error(`Expected ${expectedLength} bytes from media stream, got ${total}`));
        return;
      }
      resolvePromise(Buffer.concat(chunks, total));
    });
  });
}

export function evictHiddenMediaSessions(gateway: GatewayState, state: OrchestratorState): void {
  for (const stream of Array.from(gateway.activeMediaStreams)) {
    if (
      isTargetHiddenInState(gateway, stream.targetKind, stream.projectId, stream.threadId, state)
    ) {
      stream.destroy("hidden");
    }
  }
  for (const client of Array.from(gateway.clients.values())) {
    for (const transfer of Array.from(client.mediaTransfers.values())) {
      if (
        isTargetHiddenInState(
          gateway,
          transfer.targetKind,
          transfer.projectId,
          transfer.threadId,
          state,
        )
      ) {
        closeMediaTransfer(gateway, transfer, {
          code: "HIDDEN",
          message: "Media target is archived or trashed",
        });
      }
    }
  }
}

function getE2eeMediaHighWaterMark(gateway: GatewayState): number {
  return Math.min(
    E2EE_MEDIA_BACKPRESSURE_WATERMARK_BYTES,
    Math.max(1, Math.floor(gateway.bufferedAmountHighWaterMark / 2)),
  );
}

function hasPendingStreamForClient(
  gateway: GatewayState,
  client: ClientSubscriptionState,
): boolean {
  if (!client.subscribed || gateway.dirtyLiveBuffers.size === 0) {
    return false;
  }
  for (const entry of gateway.dirtyLiveBuffers) {
    if (
      !entry.completed &&
      entry.projectId === client.projectId &&
      client.liveThreads.has(entry.threadId) &&
      (client.sentOff.get(entry.messageId) ?? 0) < entry.totalLen
    ) {
      return true;
    }
  }
  return false;
}

function touchMediaTransfer(gateway: GatewayState, transfer: OpenE2eeMediaTransfer): void {
  if (transfer.closed) {
    return;
  }
  if (transfer.ttlTimer !== null) {
    clearTimeout(transfer.ttlTimer);
    transfer.ttlTimer = null;
  }
  if (gateway.mediaTransferTtlMs > 0) {
    transfer.ttlTimer = setTimeout(() => {
      closeMediaTransfer(gateway, transfer, {
        code: "INVALID_REQUEST",
        message: "Media transfer expired",
      });
    }, gateway.mediaTransferTtlMs);
    transfer.ttlTimer.unref();
  }
}

function closeMediaTransfer(
  gateway: GatewayState,
  transfer: OpenE2eeMediaTransfer,
  errorForInFlight?: { readonly code: MediaErrorCode; readonly message: string },
): void {
  if (transfer.closed) {
    return;
  }
  transfer.closed = true;
  if (transfer.ttlTimer !== null) {
    clearTimeout(transfer.ttlTimer);
    transfer.ttlTimer = null;
  }
  transfer.client.mediaTransfers.delete(transfer.transferId);
  for (const inflight of Array.from(transfer.client.inFlightMediaReads)) {
    if (inflight.transferId === transfer.transferId) {
      inflight.cancelled = true;
      transfer.client.inFlightMediaReads.delete(inflight);
      if (errorForInFlight && transfer.client.ws.readyState === WebSocket.OPEN) {
        sendMediaError(
          gateway,
          transfer.client,
          inflight.requestId,
          errorForInFlight.code,
          errorForInFlight.message,
        );
      }
    }
  }
  const handle = transfer.handle;
  transfer.handle = null;
  transfer.handlePromise = null;
  if (handle) {
    void handle.close().catch(() => undefined);
  }
  if (!transfer.released) {
    transfer.released = true;
    try {
      transfer.release();
    } catch {
      // ignore retainer release error
    }
  }
}

export function closeAllClientMediaTransfers(
  gateway: GatewayState,
  client: ClientSubscriptionState,
): void {
  for (const inflight of client.inFlightMediaReads) {
    inflight.cancelled = true;
  }
  client.inFlightMediaReads.clear();
  for (const transfer of Array.from(client.mediaTransfers.values())) {
    closeMediaTransfer(gateway, transfer);
  }
  client.mediaTransfers.clear();
}

export async function handleMediaOpen(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "media.open" }>,
): Promise<void> {
  if (
    client.mediaTransfers.size + client.pendingMediaOpens >=
    MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT
  ) {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "TRANSFER_BUSY",
      `Maximum concurrent open media transfers (${MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT}) reached`,
    );
    return;
  }
  if (!gateway.mediaBackend) {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "NOT_FOUND",
      "Media backend is not configured",
    );
    return;
  }
  let target: MediaTicketTarget;
  if (frame.target !== undefined) {
    if (!isMediaTicketTarget(frame.target)) {
      sendMediaError(gateway, client, frame.requestId, "INVALID_REQUEST", "Invalid media target");
      return;
    }
    target = frame.target;
  } else if (typeof frame.artifactId === "string" && frame.artifactId.length > 0) {
    target = {
      kind: "artifact",
      artifactId: frame.artifactId,
      ...(frame.preferMp4 !== undefined ? { preferMp4: frame.preferMp4 } : {}),
    };
  } else {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "INVALID_REQUEST",
      "media.open requires target or artifactId",
    );
    return;
  }
  if (target.kind === "project_file" && !canReadProjectMedia(gateway, client, target.projectId)) {
    sendMediaError(gateway, client, frame.requestId, "FORBIDDEN", "Project file access denied");
    return;
  }
  const targetLabelId =
    target.kind !== "diff_blob"
      ? getMediaTicketTargetId(target)
      : `diff_blob:${target.threadId}:${target.blobOid}`;
  client.pendingMediaOpens += 1;
  let release: (() => void) | null = null;
  try {
    const preferMp4 =
      Boolean(frame.preferMp4) || (target.kind !== "diff_blob" && Boolean(target.preferMp4));
    const resolved = await gateway.mediaBackend.resolveTarget(client.authContext, target, {
      preferMp4,
    });
    if (!resolved.ok) {
      if (gateway.clients.has(client.ws)) {
        sendMediaError(gateway, client, frame.requestId, resolved.code, resolved.message);
      }
      return;
    }
    release = resolved.retain();
    if (
      gateway.closed ||
      !gateway.clients.has(client.ws) ||
      client.ws.readyState !== WebSocket.OPEN ||
      !isClientStillAuthorized(gateway, client)
    ) {
      return;
    }
    if (await isTargetHidden(gateway, target.kind, resolved.projectId, resolved.threadId)) {
      sendMediaError(gateway, client, frame.requestId, "HIDDEN", "Media target is hidden");
      return;
    }
    if (!classifyMediaMimeType(resolved.mimeType)) {
      sendMediaError(
        gateway,
        client,
        frame.requestId,
        "UNSUPPORTED_MEDIA_TYPE",
        `Unsupported media MIME type: ${resolved.mimeType}`,
      );
      return;
    }
    if (client.mediaTransfers.size >= MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT) {
      sendMediaError(
        gateway,
        client,
        frame.requestId,
        "TRANSFER_BUSY",
        `Maximum concurrent open media transfers (${MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT}) reached`,
      );
      return;
    }
    if (target.kind === "project_file" && !canReadProjectMedia(gateway, client, target.projectId)) {
      sendMediaError(gateway, client, frame.requestId, "FORBIDDEN", "Project file access denied");
      return;
    }
    const transferId = randomUUID();
    const transferRelease = release;
    release = null;
    const transfer: OpenE2eeMediaTransfer = {
      transferId,
      client,
      targetKind: target.kind,
      artifactId: targetLabelId,
      resolved,
      projectId: resolved.projectId,
      threadId: resolved.threadId,
      totalBytes: resolved.byteLength,
      sha256: resolved.sha256,
      release: transferRelease,
      handle: null,
      handlePromise: null,
      ttlTimer: null,
      closed: false,
      released: false,
    };
    client.mediaTransfers.set(transferId, transfer);
    touchMediaTransfer(gateway, transfer);
    gateway.hooks.sendFrame(client.ws, {
      t: "mediaOpened",
      requestId: frame.requestId,
      transferId,
      mimeType: resolved.mimeType,
      totalBytes: resolved.byteLength,
      sha256: resolved.sha256,
      transcodeStatus: resolveTranscodeStatus(resolved, preferMp4),
    });
  } catch (err) {
    if (gateway.clients.has(client.ws)) {
      sendMediaError(
        gateway,
        client,
        frame.requestId,
        "INTERNAL",
        err instanceof Error ? err.message : "Failed to open media transfer",
      );
    }
  } finally {
    client.pendingMediaOpens = Math.max(0, client.pendingMediaOpens - 1);
    if (release) {
      try {
        release();
      } catch {
        // ignore retainer release error
      }
    }
  }
}

export function handleMediaReadChunk(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "media.readChunk" }>,
): void {
  const transfer = client.mediaTransfers.get(frame.transferId);
  if (!transfer || transfer.closed) {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "NOT_FOUND",
      `Media transfer ${frame.transferId} is not open`,
    );
    return;
  }
  if (isTargetHiddenInState(gateway, transfer.targetKind, transfer.projectId, transfer.threadId)) {
    closeMediaTransfer(gateway, transfer);
    sendMediaError(gateway, client, frame.requestId, "HIDDEN", "Media target is hidden");
    return;
  }
  if (!Number.isSafeInteger(frame.offset) || frame.offset < 0) {
    sendMediaError(gateway, client, frame.requestId, "INVALID_REQUEST", "Invalid chunk offset");
    return;
  }
  if (frame.offset > transfer.totalBytes) {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "RANGE_NOT_SATISFIABLE",
      "Requested chunk offset exceeds total byte length",
    );
    return;
  }
  if (!Number.isFinite(frame.length) || Math.floor(frame.length) < 1) {
    sendMediaError(gateway, client, frame.requestId, "INVALID_REQUEST", "Invalid chunk length");
    return;
  }
  if (client.inFlightMediaReads.size >= MAX_IN_FLIGHT_MEDIA_READS_PER_CLIENT) {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "TRANSFER_BUSY",
      `Maximum concurrent media chunk reads (${MAX_IN_FLIGHT_MEDIA_READS_PER_CLIENT}) reached on this connection`,
    );
    return;
  }

  const clampedLength = Math.min(Math.floor(frame.length), MAX_E2EE_MEDIA_CHUNK_BYTES);
  const bytesToRead = Math.min(clampedLength, transfer.totalBytes - frame.offset);
  touchMediaTransfer(gateway, transfer);

  let hasDeferredAlready = false;
  for (const existing of client.inFlightMediaReads) {
    if (existing.deferred && !existing.cancelled) {
      hasDeferredAlready = true;
      break;
    }
  }

  const inFlight: InFlightE2eeMediaRead = {
    requestId: frame.requestId,
    transferId: frame.transferId,
    offset: frame.offset,
    length: bytesToRead,
    deferred: false,
    executing: false,
    cancelled: false,
  };
  client.inFlightMediaReads.add(inFlight);

  if (
    hasDeferredAlready ||
    getClientBufferedAmount(gateway, client.ws, client) > getE2eeMediaHighWaterMark(gateway) ||
    hasPendingStreamForClient(gateway, client)
  ) {
    inFlight.deferred = true;
    scheduleFlush(gateway);
    return;
  }

  void executeMediaChunkRead(gateway, client, transfer, inFlight);
}

export function flushDeferredMediaReads(
  gateway: GatewayState,
  forceIgnoreBackpressure: boolean,
): boolean {
  let anyDeferred = false;
  const mediaHighWater = getE2eeMediaHighWaterMark(gateway);
  for (const client of Array.from(gateway.clients.values())) {
    if (client.inFlightMediaReads.size === 0) {
      continue;
    }
    for (const inFlight of Array.from(client.inFlightMediaReads)) {
      if (!inFlight.deferred || inFlight.executing || inFlight.cancelled) {
        continue;
      }
      if (client.ws.readyState !== WebSocket.OPEN || !isClientStillAuthorized(gateway, client)) {
        break;
      }
      if (
        !forceIgnoreBackpressure &&
        getClientBufferedAmount(gateway, client.ws, client) > mediaHighWater
      ) {
        anyDeferred = true;
        break;
      }
      const transfer = client.mediaTransfers.get(inFlight.transferId);
      if (!transfer || transfer.closed) {
        client.inFlightMediaReads.delete(inFlight);
        sendMediaError(
          gateway,
          client,
          inFlight.requestId,
          "NOT_FOUND",
          `Media transfer ${inFlight.transferId} is not open`,
        );
        continue;
      }
      inFlight.deferred = false;
      void executeMediaChunkRead(gateway, client, transfer, inFlight);
    }
  }
  return anyDeferred;
}

async function readChunkBytesFromTransfer(
  transfer: OpenE2eeMediaTransfer,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length === 0) {
    return Buffer.alloc(0);
  }
  if (transfer.resolved.readRange) {
    const slice = await transfer.resolved.readRange(offset, length);
    if (slice.byteLength !== length) {
      throw new Error(`Expected ${length} bytes from media readRange, got ${slice.byteLength}`);
    }
    return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength);
  }
  if (transfer.resolved.openHandle || transfer.resolved.filePath) {
    let handle = transfer.handle;
    if (!handle) {
      if (!transfer.handlePromise) {
        const openPromise = (
          transfer.resolved.openHandle
            ? transfer.resolved.openHandle()
            : open(
                transfer.resolved.filePath as string,
                fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
              )
        ).then(
          async (opened) => {
            if (transfer.closed) {
              await opened.close().catch(() => undefined);
              throw new Error("Media transfer closed while opening handle");
            }
            transfer.handle = opened;
            transfer.handlePromise = null;
            return opened;
          },
          (err) => {
            transfer.handlePromise = null;
            throw err;
          },
        );
        transfer.handlePromise = openPromise;
      }
      handle = await transfer.handlePromise;
    }
    if (transfer.closed) {
      throw new Error("Media transfer closed while reading chunk");
    }
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        length - totalRead,
        offset + totalRead,
      );
      if (bytesRead === 0) {
        throw new Error("Unexpected EOF while reading media chunk");
      }
      totalRead += bytesRead;
    }
    return buf;
  }
  if (transfer.resolved.fd !== undefined) {
    return readFromFd(transfer.resolved.fd, offset, length);
  }
  if (transfer.resolved.openReadStream) {
    const stream = transfer.resolved.openReadStream({
      start: offset,
      end: offset + length - 1,
    });
    return readFromStreamExact(stream, length);
  }
  throw new Error("MediaResolvedTarget has no readable data source");
}

async function executeMediaChunkRead(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  transfer: OpenE2eeMediaTransfer,
  inFlight: InFlightE2eeMediaRead,
): Promise<void> {
  inFlight.executing = true;
  try {
    if (
      inFlight.cancelled ||
      transfer.closed ||
      gateway.closed ||
      !gateway.clients.has(client.ws) ||
      client.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const chunk = await readChunkBytesFromTransfer(transfer, inFlight.offset, inFlight.length);
    if (
      inFlight.cancelled ||
      transfer.closed ||
      gateway.closed ||
      !gateway.clients.has(client.ws) ||
      client.ws.readyState !== WebSocket.OPEN ||
      !isClientStillAuthorized(gateway, client)
    ) {
      return;
    }
    if (await isTargetHidden(gateway, transfer.targetKind, transfer.projectId, transfer.threadId)) {
      closeMediaTransfer(gateway, transfer);
      sendMediaError(gateway, client, inFlight.requestId, "HIDDEN", "Media target is hidden");
      return;
    }
    if (
      transfer.targetKind === "project_file" &&
      !canReadProjectMedia(gateway, client, transfer.projectId ?? "")
    ) {
      closeMediaTransfer(gateway, transfer);
      sendMediaError(
        gateway,
        client,
        inFlight.requestId,
        "FORBIDDEN",
        "Project file access denied",
      );
      return;
    }
    client.inFlightMediaReads.delete(inFlight);
    touchMediaTransfer(gateway, transfer);
    const eof = inFlight.offset + chunk.byteLength >= transfer.totalBytes;
    gateway.hooks.sendFrame(client.ws, {
      t: "mediaChunk",
      requestId: inFlight.requestId,
      transferId: inFlight.transferId,
      offset: inFlight.offset,
      dataBase64Url: chunk.toString("base64url"),
      eof,
    });
  } catch (err) {
    client.inFlightMediaReads.delete(inFlight);
    if (
      !inFlight.cancelled &&
      !transfer.closed &&
      !gateway.closed &&
      gateway.clients.has(client.ws) &&
      client.ws.readyState === WebSocket.OPEN
    ) {
      sendMediaError(
        gateway,
        client,
        inFlight.requestId,
        "INTERNAL",
        err instanceof Error ? err.message : "Failed to read media chunk",
      );
    }
  } finally {
    if (!inFlight.deferred) {
      client.inFlightMediaReads.delete(inFlight);
    }
  }
}

export function handleMediaClose(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "media.close" }>,
): void {
  const transfer = client.mediaTransfers.get(frame.transferId);
  if (transfer) {
    closeMediaTransfer(gateway, transfer, {
      code: "INVALID_REQUEST",
      message: "Media transfer closed",
    });
  }
}

export async function handleMediaListHistory(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "media.listHistory" }>,
): Promise<void> {
  try {
    const state = gateway.commandQueue.getState();
    const threadProjectId = state.threads[frame.threadId]?.projectId ?? null;
    if (await isTargetHidden(gateway, "artifact", threadProjectId, frame.threadId)) {
      sendMediaError(gateway, client, frame.requestId, "HIDDEN", "Thread or project is hidden");
      return;
    }
    const requestedLimit = frame.limit ?? MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE;
    const limit = Math.max(1, Math.min(100, Math.floor(requestedLimit)));
    let artifacts: readonly MediaArtifact[];
    let hasMore: boolean;

    if (gateway.mediaBackend?.listHistory) {
      const result = await gateway.mediaBackend.listHistory(
        frame.threadId,
        frame.beforeCreatedAt,
        limit,
      );
      if (Array.isArray(result)) {
        hasMore = result.length > limit;
        artifacts = hasMore ? result.slice(0, limit) : result;
      } else {
        const page = result as {
          readonly artifacts: readonly MediaArtifact[];
          readonly hasMore: boolean;
        };
        artifacts = page.artifacts;
        hasMore = page.hasMore;
      }
    } else {
      const rows = gateway.mainDb.listMediaArtifactsByThread(
        frame.threadId,
        frame.beforeCreatedAt,
        limit + 1,
      );
      hasMore = rows.length > limit;
      artifacts = hasMore ? rows.slice(0, limit) : rows;
    }

    if (!gateway.clients.has(client.ws) || !isClientStillAuthorized(gateway, client)) {
      return;
    }
    gateway.hooks.sendFrame(client.ws, {
      t: "mediaHistory",
      requestId: frame.requestId,
      threadId: frame.threadId,
      artifacts,
      hasMore,
    });
  } catch (err) {
    if (gateway.clients.has(client.ws)) {
      sendMediaError(
        gateway,
        client,
        frame.requestId,
        "INTERNAL",
        err instanceof Error ? err.message : "Failed to list media history",
      );
    }
  }
}
