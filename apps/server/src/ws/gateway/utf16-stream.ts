import { isClientStillAuthorized } from "./auth.js";
import type { LiveStreamEntry } from "./client-state.js";
import { getClientBufferedAmount, sendSerializedFrame } from "./delivery.js";
import type { GatewayState } from "./gateway-state.js";
import { WebSocket } from "./platform.js";

const MAX_COMPLETED_MESSAGES = 10_000;

export function appendLiveChunk(entry: LiveStreamEntry, chunk: string): void {
  entry.totalLen += chunk.length;
  entry.chunks.push(chunk);
  entry.chunkEnds.push(entry.totalLen);
  entry.materialized = null;
}

export function getLiveEntryText(entry: LiveStreamEntry): string {
  if (entry.materialized !== null) {
    return entry.materialized;
  }
  if (entry.chunks.length === 0) {
    entry.materialized = "";
    return "";
  }
  if (entry.chunks.length === 1) {
    const only = entry.chunks[0] ?? "";
    entry.materialized = only;
    return only;
  }
  const text = entry.chunks.join("");
  entry.chunks = [text];
  entry.chunkEnds = [text.length];
  entry.materialized = text;
  return text;
}

function findChunkIndex(chunkEnds: readonly number[], offset: number): number {
  let lo = 0;
  let hi = chunkEnds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((chunkEnds[mid] ?? 0) <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function charCodeAtLiveEntry(entry: LiveStreamEntry, index: number): number {
  if (entry.materialized !== null) {
    return entry.materialized.charCodeAt(index);
  }
  const lastIdx = entry.chunks.length - 1;
  if (lastIdx >= 0) {
    const prevEnd = lastIdx > 0 ? (entry.chunkEnds[lastIdx - 1] ?? 0) : 0;
    if (index >= prevEnd) {
      return (entry.chunks[lastIdx] ?? "").charCodeAt(index - prevEnd);
    }
  }
  const idx = findChunkIndex(entry.chunkEnds, index);
  const chunkStart = idx > 0 ? (entry.chunkEnds[idx - 1] ?? 0) : 0;
  return (entry.chunks[idx] ?? "").charCodeAt(index - chunkStart);
}

function clampUtf16LiveEntryEnd(entry: LiveStreamEntry, start: number, desiredEnd: number): number {
  const clamped = Math.min(desiredEnd, entry.totalLen);
  if (clamped <= start || clamped >= entry.totalLen) {
    return clamped;
  }
  const lastCodeUnit = charCodeAtLiveEntry(entry, clamped - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    if (clamped - 1 <= start) {
      return Math.min(clamped + 1, entry.totalLen);
    }
    return clamped - 1;
  }
  return clamped;
}

function sliceLiveEntry(entry: LiveStreamEntry, start: number, end: number): string {
  if (end <= start) {
    return "";
  }
  if (entry.materialized !== null) {
    return entry.materialized.slice(start, end);
  }
  const startIdx = findChunkIndex(entry.chunkEnds, start);
  const startChunkOffset = startIdx > 0 ? (entry.chunkEnds[startIdx - 1] ?? 0) : 0;
  const firstChunk = entry.chunks[startIdx] ?? "";
  const firstChunkEnd = entry.chunkEnds[startIdx] ?? 0;
  if (end <= firstChunkEnd) {
    return start === startChunkOffset && end === firstChunkEnd
      ? firstChunk
      : firstChunk.slice(start - startChunkOffset, end - startChunkOffset);
  }
  const parts: string[] = [
    start === startChunkOffset ? firstChunk : firstChunk.slice(start - startChunkOffset),
  ];
  for (let i = startIdx + 1; i < entry.chunks.length; i += 1) {
    const chunk = entry.chunks[i] ?? "";
    const chunkEnd = entry.chunkEnds[i] ?? 0;
    if (chunkEnd < end) {
      parts.push(chunk);
    } else {
      const chunkStart = entry.chunkEnds[i - 1] ?? 0;
      parts.push(end === chunkEnd ? chunk : chunk.slice(0, end - chunkStart));
      break;
    }
  }
  return parts.join("");
}

/**
 * Ensures we never slice a UTF-16 string between a high surrogate (0xD800-0xDBFF)
 * and its trailing low surrogate (0xDC00-0xDFFF) (Invariant I4).
 */
export function clampUtf16SliceEnd(text: string, start: number, desiredEnd: number): number {
  const clamped = Math.min(desiredEnd, text.length);
  if (clamped <= start || clamped >= text.length) {
    return clamped;
  }
  const lastCodeUnit = text.charCodeAt(clamped - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    // Avoid splitting a surrogate pair; if start === clamped - 1, include the pair instead of returning 0-length
    if (clamped - 1 <= start) {
      return Math.min(clamped + 1, text.length);
    }
    return clamped - 1;
  }
  return clamped;
}

export function scheduleFlush(gateway: GatewayState): void {
  if (gateway.closed || gateway.flushTimer !== null) {
    return;
  }
  if (gateway.streamFlushIntervalMs <= 0) {
    gateway.flushTimer = setTimeout(() => {
      gateway.flushTimer = null;
      gateway.owner.flushAllStreams(false);
    }, 0);
    return;
  }
  gateway.flushTimer = setTimeout(() => {
    gateway.flushTimer = null;
    gateway.owner.flushAllStreams(false);
  }, gateway.streamFlushIntervalMs);
}

export function markMessageCompleted(gateway: GatewayState, messageId: string): void {
  gateway.completedMessages.add(messageId);
  if (gateway.completedMessages.size > MAX_COMPLETED_MESSAGES) {
    const oldest = gateway.completedMessages.values().next().value;
    if (oldest !== undefined) {
      gateway.completedMessages.delete(oldest);
    }
  }
}

/**
 * Pull-flushes pending UTF-16 slice for a single live message to subscribed clients.
 * Returns true if any client deferred due to backpressure (`ws.bufferedAmount`).
 */
export function flushMessageToClients(
  gateway: GatewayState,
  entry: LiveStreamEntry,
  forceIgnoreBackpressure: boolean,
): boolean {
  const threadClients = gateway.clientsByLiveThread.get(entry.threadId);
  if (!threadClients || threadClients.size === 0) {
    return false;
  }

  let anyDeferred = false;
  const totalLen = entry.totalLen;
  let cachedStart = -1;
  let cachedEnd = -1;
  let cachedJson = "";

  for (const client of threadClients) {
    if (client.projectId !== entry.projectId || client.ws.readyState !== WebSocket.OPEN) {
      continue;
    }

    const sent = client.sentOff.get(entry.messageId) ?? 0;
    if (sent >= totalLen) {
      continue;
    }

    // Invariant I2: Pull conflation when ws.bufferedAmount exceeds high-water mark
    if (
      !forceIgnoreBackpressure &&
      getClientBufferedAmount(gateway, client.ws, client) > gateway.bufferedAmountHighWaterMark
    ) {
      if (isClientStillAuthorized(gateway, client)) {
        anyDeferred = true;
      }
      continue;
    }

    let cursor = sent;
    while (cursor < totalLen) {
      const desiredEnd =
        gateway.maxStreamChunkChars !== undefined ? cursor + gateway.maxStreamChunkChars : totalLen;
      // Invariant I4: Never split a UTF-16 surrogate pair
      const safeEnd = clampUtf16LiveEntryEnd(entry, cursor, desiredEnd);
      if (safeEnd <= cursor) {
        break;
      }
      if (cursor !== cachedStart || safeEnd !== cachedEnd) {
        const slice = sliceLiveEntry(entry, cursor, safeEnd);
        cachedJson = JSON.stringify({
          t: "stream",
          mid: entry.messageId,
          off: cursor,
          text: slice,
        });
        cachedStart = cursor;
        cachedEnd = safeEnd;
      }
      if (!sendSerializedFrame(gateway, client, cachedJson)) {
        break;
      }
      cursor = safeEnd;
      client.sentOff.set(entry.messageId, cursor);

      if (
        !forceIgnoreBackpressure &&
        cursor < totalLen &&
        getClientBufferedAmount(gateway, client.ws, client) > gateway.bufferedAmountHighWaterMark
      ) {
        anyDeferred = true;
        break;
      }
    }
  }

  return anyDeferred;
}
