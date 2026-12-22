import {
  canAutoLoadMediaArtifact,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MAX_MOBILE_IMAGE_CACHE_BYTES,
  MAX_MOBILE_VIDEO_BYTES,
  type MediaArtifact,
  type MediaDeliveryMode,
  type MediaErrorCode,
  type MediaKind,
  type MediaTicketTarget,
} from "@anyprojects/contracts";
import { getMobileBridge } from "./mobile-bridge.js";

export const E2EE_AUTO_LOAD_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export interface MediaTicketResult {
  readonly url: string;
  readonly expiresAt: number;
  readonly mimeType?: string;
  readonly byteLength?: number;
  readonly sha256?: string;
  readonly transcodeStatus?: "native" | "transcoded" | "transcode_unavailable";
}

export interface MediaOpenedResult {
  readonly transferId: string;
  readonly mimeType: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly transcodeStatus?: "native" | "transcoded" | "transcode_unavailable";
}

export interface MediaChunkResult {
  readonly transferId: string;
  readonly offset: number;
  readonly dataBase64Url: string;
  readonly eof: boolean;
}

export interface MediaLoadProgress {
  readonly loadedBytes: number;
  readonly totalBytes: number;
}

export type MediaLoadOutcome =
  | {
      readonly status: "ready";
      readonly url: string;
      readonly mimeType: string;
      readonly expiresAt?: number;
      readonly transcoded?: boolean;
    }
  | { readonly status: "gated" }
  | { readonly status: "tap_to_load" }
  | { readonly status: "evicted" }
  | { readonly status: "too_large"; readonly message: string }
  | { readonly status: "transcode_unavailable"; readonly message: string }
  | { readonly status: "lfs_pointer"; readonly message: string }
  | { readonly status: "interrupted"; readonly receivedOffset: number }
  | { readonly status: "error"; readonly code?: string; readonly message: string };

export interface MediaElementClearable {
  src: string;
  removeAttribute?: (qualifiedName: string) => void;
  load?: () => void;
}

/**
 * Clears `<img|video|audio>` `src` per HTMLMediaElement spec (`removeAttribute("src")`
 * followed by `load()` when available) so fetched streams/buffers release immediately
 * without firing `MEDIA_ERR_SRC_NOT_SUPPORTED`.
 */
export function clearMediaElementSrc(el: MediaElementClearable | null | undefined): void {
  if (!el) {
    return;
  }
  if (typeof el.removeAttribute === "function") {
    el.removeAttribute("src");
  } else {
    el.src = "";
  }
  if (typeof el.load === "function") {
    el.load();
  }
}

export interface VideoElementLike {
  src: string;
  currentTime: number;
  readonly paused: boolean;
  play(): Promise<void> | void;
  removeAttribute?: (qualifiedName: string) => void;
  load?: () => void;
  addEventListener(
    type: string,
    listener: (ev: Event) => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
}

export interface MediaSessionManagerOptions {
  readonly getDeliveryMode: () => MediaDeliveryMode;
  readonly getHostId?: () => string;
  readonly preferMp4?: boolean | (() => boolean);
  readonly requestMediaTicket: (target: MediaTicketTarget) => Promise<MediaTicketResult>;
  readonly openMediaTransfer: (
    artifactId: string,
    options?: { readonly preferMp4?: boolean; readonly target?: MediaTicketTarget },
  ) => Promise<MediaOpenedResult>;
  readonly readMediaChunk: (
    transferId: string,
    offset: number,
    length?: number,
  ) => Promise<MediaChunkResult>;
  readonly closeMediaTransfer: (transferId: string) => void;
  readonly onConnectionRestored?: (cb: () => void) => () => void;
  readonly verifySha256?: (bytes: Uint8Array, expectedHex: string) => Promise<boolean>;
  readonly createObjectUrl?: (blob: Blob) => string;
  readonly revokeObjectUrl?: (url: string) => void;
  readonly maxImageCacheBytes?: number;
  readonly maxVideoBytes?: number;
  readonly maxChunkBytes?: number;
  readonly autoLoadImageMaxBytes?: number;
  readonly maxUncachedBlobUrls?: number;
  readonly maxConcurrentChunkReads?: number;
}

interface TransferState {
  readonly key: string;
  readonly hostId: string;
  readonly artifactId: string;
  readonly openTarget?: MediaTicketTarget;
  readonly previewSignal?: AbortSignal;
  expectedSha256: string;
  mimeType: string;
  totalBytes: number;
  receivedOffset: number;
  transferId: string | null;
  chunks: Uint8Array[];
  controller: AbortController | null;
  inFlight: Promise<MediaLoadOutcome> | null;
  progressListeners: Set<(progress: MediaLoadProgress) => void>;
  transcoded: boolean;
  needsChunks: boolean;
}

interface CachedBlobEntry {
  readonly key: string;
  readonly url: string;
  readonly byteLength: number;
  readonly mimeType: string;
}

interface MountedViewEntry {
  readonly clearSrc: () => void;
  readonly cacheKey?: string | undefined;
}

export interface LoadArtifactOptions {
  readonly openTarget?: MediaTicketTarget;
  readonly previewSignal?: AbortSignal;
  readonly userInitiated?: boolean;
  readonly onProgress?: (progress: MediaLoadProgress) => void;
}

export interface LoadDiffBlobInput {
  readonly threadId: string;
  readonly repoId?: string | null;
  readonly blobOid: string;
  readonly path?: string;
  readonly kind: MediaKind;
  readonly trustLevel?: "trusted" | "untrusted";
  readonly userInitiated?: boolean;
  readonly onProgress?: (progress: MediaLoadProgress) => void;
}

export interface RefreshVideoTicketOptions {
  readonly wasPlaying?: boolean;
  readonly isCurrent?: () => boolean;
}

/** Detects whether the runtime is iOS / iPadOS WKWebView where H.264 MP4 is required for WebM playback. */
export function isIosWkWebView(): boolean {
  const bridge = getMobileBridge();
  if (bridge) {
    return bridge.platform === "ios";
  }
  const cap = (globalThis as { Capacitor?: { readonly getPlatform?: () => string } }).Capacitor;
  const capPlatform = cap?.getPlatform?.();
  if (capPlatform === "ios") {
    return true;
  }
  if (capPlatform === "android") {
    return false;
  }
  if (typeof navigator === "undefined") {
    return false;
  }
  const ua = navigator.userAgent ?? "";
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return true;
  }
  return /Macintosh/i.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
}

/** Pure browser base64url decoder without Node `Buffer`. */
export function decodeBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = padLen === 0 ? normalized : normalized + "=".repeat(padLen);
  const binary = globalThis.atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toTightArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function defaultVerifySha256(bytes: Uint8Array, expectedHex: string): Promise<boolean> {
  if (typeof globalThis.crypto?.subtle?.digest !== "function") {
    throw new Error("WebCrypto subtle.digest is unavailable for media SHA-256 verification.");
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", toTightArrayBuffer(bytes));
  const actual = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < actual.length; i += 1) {
    hex += (actual[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex === expectedHex.toLowerCase();
}

function getErrorCode(err: unknown): MediaErrorCode | "CONNECTION_CLOSED" | "NOT_CONNECTED" | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === "string") {
      return code as MediaErrorCode | "CONNECTION_CLOSED" | "NOT_CONNECTED";
    }
  }
  return null;
}

function isConnectionLostError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "CONNECTION_CLOSED" || code === "NOT_CONNECTED";
}

function isWebmMime(mimeType: string): boolean {
  return (mimeType.split(";")[0] ?? "").trim().toLowerCase() === "video/webm";
}

function createAbortError(): Error {
  const err = new Error("Media transfer disposed.");
  err.name = "AbortError";
  return err;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1 && chunks[0]) {
    return chunks[0];
  }
  let actualTotal = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    actualTotal += chunks[i]?.byteLength ?? 0;
  }
  const out = new Uint8Array(actualTotal);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (!chunk) continue;
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const activeSessions = new Set<MediaSessionManager>();

/** Registers a MediaSessionManager with the global mobile/web lifecycle hook. */
export function registerMediaSessionLifecycle(session: MediaSessionManager): () => void {
  activeSessions.add(session);
  return () => {
    activeSessions.delete(session);
  };
}

/** Disposes every registered MediaSessionManager (called on host switch, revocation, backgrounding). */
export function disposeAllRegisteredMediaSessions(): void {
  for (const session of Array.from(activeSessions)) {
    session.disposeAll();
  }
}

/**
 * Isomorphic RAM-only MediaSessionManager handling Direct HTTP Range tickets,
 * E2EE 32 KiB resumable chunk transfers, SHA-256 verification, RAM LRU eviction,
 * INV-MED-003 untrusted gating, and immediate Blob URL revocation on disposeAll().
 */
export function createMediaSessionManager(options: MediaSessionManagerOptions) {
  const getHostId = options.getHostId ?? (() => "local");
  const getPreferMp4 =
    typeof options.preferMp4 === "function"
      ? options.preferMp4
      : () => options.preferMp4 ?? isIosWkWebView();
  const verifySha256 = options.verifySha256 ?? defaultVerifySha256;
  const createObjectUrl =
    options.createObjectUrl ?? ((blob: Blob) => globalThis.URL.createObjectURL(blob));
  const revokeObjectUrl =
    options.revokeObjectUrl ?? ((url: string) => globalThis.URL.revokeObjectURL(url));
  const maxImageCacheBytes = options.maxImageCacheBytes ?? MAX_MOBILE_IMAGE_CACHE_BYTES;
  const maxVideoBytes = options.maxVideoBytes ?? MAX_MOBILE_VIDEO_BYTES;
  const maxChunkBytes = options.maxChunkBytes ?? MAX_E2EE_MEDIA_CHUNK_BYTES;
  const autoLoadImageMaxBytes = options.autoLoadImageMaxBytes ?? E2EE_AUTO_LOAD_IMAGE_MAX_BYTES;
  const maxUncachedBlobUrls = Math.max(1, options.maxUncachedBlobUrls ?? 4);
  const configuredMaxConcurrentChunkReads = Math.max(1, options.maxConcurrentChunkReads ?? 4);

  const revealedIds = new Set<string>();
  const revealedDiffTokens = new Set<symbol>();
  const transfers = new Map<string, TransferState>();
  const imageCache = new Map<string, CachedBlobEntry>();
  let imageCacheBytes = 0;
  let activeVideoCache: CachedBlobEntry | null = null;
  let activeAudioCache: CachedBlobEntry | null = null;
  const uncachedBlobUrls = new Map<string, string>();
  const previewBlobUrls = new Set<string>();
  const mountedViews = new Set<MountedViewEntry>();
  const activeVideoMetadataCleanups = new Set<() => void>();
  let disposeGeneration = 0;
  function createAsyncSemaphore(initialLimit: number): {
    readonly acquire: (signal: AbortSignal) => Promise<() => void>;
    readonly getActive: () => number;
    readonly getLimit: () => number;
    readonly setLimit: (nextLimit: number) => void;
  } {
    let maxConcurrent = Math.max(1, initialLimit);
    let active = 0;
    const waiters: Array<{
      readonly resolve: (release: () => void) => void;
      readonly cleanup: () => void;
    }> = [];

    const drainWaiters = () => {
      while (active < maxConcurrent && waiters.length > 0) {
        const next = waiters.shift();
        if (!next) {
          break;
        }
        next.cleanup();
        active += 1;
        next.resolve(makeRelease());
      }
    };

    const makeRelease = (): (() => void) => {
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        active = Math.max(0, active - 1);
        drainWaiters();
      };
    };

    return {
      acquire(signal: AbortSignal): Promise<() => void> {
        if (signal.aborted) {
          return Promise.reject(createAbortError());
        }
        if (active < maxConcurrent) {
          active += 1;
          return Promise.resolve(makeRelease());
        }
        return new Promise<() => void>((resolve, reject) => {
          const onAbort = () => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) {
              waiters.splice(idx, 1);
            }
            reject(createAbortError());
          };
          const entry = {
            resolve,
            cleanup: () => {
              signal.removeEventListener("abort", onAbort);
            },
          };
          signal.addEventListener("abort", onAbort, { once: true });
          waiters.push(entry);
        });
      },
      getActive: () => active,
      getLimit: () => maxConcurrent,
      setLimit(nextLimit: number) {
        maxConcurrent = Math.max(1, nextLimit);
        drainWaiters();
      },
    };
  }

  const MAX_CONCURRENT_E2EE_TRANSFERS = 4;
  // Cap concurrent preferMp4 opens within MediaTranscoder capacity (1 active + 2 queued = 3)
  // so multiple iOS WKWebView WebMs do not trip queue overflow in parallel.
  const MAX_CONCURRENT_PREFER_MP4_OPENS = 2;
  const transferSemaphore = createAsyncSemaphore(MAX_CONCURRENT_E2EE_TRANSFERS);
  const preferMp4OpenSemaphore = createAsyncSemaphore(MAX_CONCURRENT_PREFER_MP4_OPENS);
  const readChunkSemaphore = createAsyncSemaphore(configuredMaxConcurrentChunkReads);
  let directHttpAbortController = new AbortController();

  function createAbortPromise(signal: AbortSignal): Promise<never> {
    if (signal.aborted) {
      return Promise.reject(createAbortError());
    }
    return new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(createAbortError()), { once: true });
    });
  }

  async function runPipelinedReadChunk<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const release = await readChunkSemaphore.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function waitAbortableBackoff(attempt: number, signal: AbortSignal): Promise<void> {
    const turns = Math.min(8, Math.max(1, 2 ** attempt));
    for (let i = 0; i < turns; i += 1) {
      if (signal.aborted) {
        throw createAbortError();
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let mc: MessageChannel | null = null;
        const finish = (fn: () => void) => {
          if (settled) {
            return;
          }
          settled = true;
          signal.removeEventListener("abort", onAbort);
          if (mc) {
            mc.port1.onmessage = null;
            mc.port1.close();
            mc.port2.close();
          }
          fn();
        };
        const onAbort = () => finish(() => reject(createAbortError()));
        signal.addEventListener("abort", onAbort, { once: true });
        if (typeof MessageChannel === "function") {
          mc = new MessageChannel();
          mc.port1.onmessage = () => finish(resolve);
          mc.port2.postMessage(null);
        } else {
          queueMicrotask(() => finish(resolve));
        }
      });
    }
    if (signal.aborted) {
      throw createAbortError();
    }
  }

  function closeTransferSafely(transfer: TransferState): void {
    if (transfer.transferId === null) {
      return;
    }
    const id = transfer.transferId;
    transfer.transferId = null;
    try {
      options.closeMediaTransfer(id);
    } catch {
      // Ignore cleanup errors when closing an E2EE media transfer.
    }
  }

  function countChunkReadingTransfers(): number {
    let count = 0;
    for (const entry of transfers.values()) {
      if (entry.needsChunks) {
        count += 1;
      }
    }
    return count;
  }

  function makeTransferKey(hostId: string, artifactId: string, sha256: string): string {
    return `${hostId}\0${artifactId}\0${sha256}`;
  }

  function notifyViewsForKey(cacheKey: string): void {
    for (const view of Array.from(mountedViews)) {
      if (view.cacheKey === cacheKey) {
        view.clearSrc();
      }
    }
  }

  function evictOldestImageIfNeeded(incomingBytes: number): boolean {
    if (incomingBytes > maxImageCacheBytes) {
      return false;
    }
    while (imageCacheBytes + incomingBytes > maxImageCacheBytes && imageCache.size > 0) {
      const oldestKey = imageCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = imageCache.get(oldestKey);
      imageCache.delete(oldestKey);
      if (oldest) {
        imageCacheBytes = Math.max(0, imageCacheBytes - oldest.byteLength);
        notifyViewsForKey(oldest.key);
        revokeObjectUrl(oldest.url);
      }
    }
    return true;
  }

  function storeBlobInCache(
    kind: MediaKind,
    key: string,
    blobUrl: string,
    byteLength: number,
    mimeType: string,
  ): void {
    if (kind === "video") {
      if (activeVideoCache && activeVideoCache.url !== blobUrl) {
        const prev = activeVideoCache;
        activeVideoCache = null;
        notifyViewsForKey(prev.key);
        revokeObjectUrl(prev.url);
      }
      activeVideoCache = { key, url: blobUrl, byteLength, mimeType };
      return;
    }
    if (kind === "audio") {
      if (activeAudioCache && activeAudioCache.url !== blobUrl) {
        const prev = activeAudioCache;
        activeAudioCache = null;
        notifyViewsForKey(prev.key);
        revokeObjectUrl(prev.url);
      }
      activeAudioCache = { key, url: blobUrl, byteLength, mimeType };
      return;
    }
    const existing = imageCache.get(key);
    if (existing) {
      imageCache.delete(key);
      imageCacheBytes = Math.max(0, imageCacheBytes - existing.byteLength);
      if (existing.url !== blobUrl) {
        revokeObjectUrl(existing.url);
      }
    }
    if (evictOldestImageIfNeeded(byteLength)) {
      const staleUncached = uncachedBlobUrls.get(key);
      if (staleUncached !== undefined) {
        uncachedBlobUrls.delete(key);
        if (staleUncached !== blobUrl) {
          revokeObjectUrl(staleUncached);
        }
      }
      imageCache.set(key, { key, url: blobUrl, byteLength, mimeType });
      imageCacheBytes += byteLength;
    } else {
      const prevUncached = uncachedBlobUrls.get(key);
      if (prevUncached !== undefined) {
        uncachedBlobUrls.delete(key);
        if (prevUncached !== blobUrl) {
          notifyViewsForKey(key);
          revokeObjectUrl(prevUncached);
        }
      }
      while (uncachedBlobUrls.size >= maxUncachedBlobUrls) {
        const oldest = uncachedBlobUrls.entries().next().value;
        if (!oldest) {
          break;
        }
        uncachedBlobUrls.delete(oldest[0]);
        notifyViewsForKey(oldest[0]);
        revokeObjectUrl(oldest[1]);
      }
      uncachedBlobUrls.set(key, blobUrl);
    }
  }

  function getCachedBlob(kind: MediaKind, key: string): CachedBlobEntry | null {
    if (kind === "video") {
      return activeVideoCache?.key === key ? activeVideoCache : null;
    }
    if (kind === "audio") {
      return activeAudioCache?.key === key ? activeAudioCache : null;
    }
    const hit = imageCache.get(key);
    if (!hit) {
      return null;
    }
    // Promote to most-recently-used position
    imageCache.delete(key);
    imageCache.set(key, hit);
    return hit;
  }

  function waitForRestoredConnection(signal: AbortSignal): Promise<void> {
    if (!options.onConnectionRestored) {
      return Promise.reject(new Error("No connection restoration listener configured."));
    }
    const onRestore = options.onConnectionRestored;
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(createAbortError());
        return;
      }
      let unsub: (() => void) | null = null;
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        unsub?.();
        unsub = null;
      };
      const onAbort = () => {
        cleanup();
        reject(createAbortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      unsub = onRestore(() => {
        cleanup();
        resolve();
      });
    });
  }

  function isRevealed(artifactId: string): boolean {
    return revealedIds.has(artifactId);
  }

  function reveal(artifactId: string): void {
    revealedIds.add(artifactId);
  }

  function trackRevealedDiffMedia(): () => void {
    const token = Symbol("revealed-diff-media");
    revealedDiffTokens.add(token);
    return () => {
      revealedDiffTokens.delete(token);
    };
  }

  function canAutoLoad(
    artifact: Pick<MediaArtifact, "id" | "trustLevel" | "availability" | "kind" | "byteLength">,
  ): boolean {
    if (!canAutoLoadMediaArtifact(artifact, revealedIds, artifact.id)) {
      return false;
    }
    if (options.getDeliveryMode() === "e2ee_chunk") {
      if (artifact.byteLength > maxVideoBytes) {
        return false;
      }
      if (revealedIds.has(artifact.id)) {
        return true;
      }
      return artifact.kind === "image" && artifact.byteLength <= autoLoadImageMaxBytes;
    }
    return true;
  }

  async function executeE2eeTransfer(
    transfer: TransferState,
    kind: MediaKind,
    preferMp4: boolean,
    startGen: number,
  ): Promise<MediaLoadOutcome> {
    const controller = new AbortController();
    transfer.controller = controller;
    const abortPromise = createAbortPromise(controller.signal);
    abortPromise.catch(() => undefined);

    const notifyProgress = () => {
      const progress: MediaLoadProgress = {
        loadedBytes: transfer.receivedOffset,
        totalBytes: transfer.totalBytes,
      };
      for (const listener of transfer.progressListeners) {
        listener(progress);
      }
    };

    try {
      while (true) {
        if (controller.signal.aborted || startGen !== disposeGeneration) {
          return { status: "error", message: "Media transfer disposed." };
        }
        try {
          const runTransferPass = async (): Promise<
            { readonly done: true; readonly outcome: MediaLoadOutcome } | { readonly done: false }
          > => {
            let releasePreferMp4: (() => void) | null = null;
            if (transfer.transferId === null && preferMp4) {
              releasePreferMp4 = await preferMp4OpenSemaphore.acquire(controller.signal);
            }
            let releaseSlot: (() => void) | null = null;
            let completedChunks = false;
            try {
              releaseSlot = await transferSemaphore.acquire(controller.signal);
              if (controller.signal.aborted || startGen !== disposeGeneration) {
                closeTransferSafely(transfer);
                return {
                  done: true,
                  outcome: { status: "error", message: "Media transfer disposed." },
                };
              }
              if (transfer.transferId === null) {
                let opened: MediaOpenedResult | null = null;
                try {
                  let openAttempt = 0;
                  while (opened === null) {
                    if (controller.signal.aborted || startGen !== disposeGeneration) {
                      return {
                        done: true,
                        outcome: { status: "error", message: "Media transfer disposed." },
                      };
                    }
                    try {
                      const openOpts =
                        preferMp4 || transfer.openTarget
                          ? {
                              ...(preferMp4 ? { preferMp4: true } : {}),
                              ...(transfer.openTarget ? { target: transfer.openTarget } : {}),
                            }
                          : undefined;
                      opened = await options.openMediaTransfer(transfer.artifactId, openOpts);
                    } catch (openErr: unknown) {
                      if (getErrorCode(openErr) === "TRANSFER_BUSY" && openAttempt < 3) {
                        openAttempt += 1;
                        await waitAbortableBackoff(openAttempt - 1, controller.signal);
                        continue;
                      }
                      throw openErr;
                    }
                  }
                } finally {
                  releasePreferMp4?.();
                  releasePreferMp4 = null;
                }
                if (controller.signal.aborted || startGen !== disposeGeneration) {
                  try {
                    options.closeMediaTransfer(opened.transferId);
                  } catch {
                    // Ignore close error on disposal
                  }
                  return {
                    done: true,
                    outcome: { status: "error", message: "Media transfer disposed." },
                  };
                }
                if (opened.transcodeStatus === "transcode_unavailable") {
                  try {
                    options.closeMediaTransfer(opened.transferId);
                  } catch {
                    // Ignore close error
                  }
                  transfers.delete(transfer.key);
                  return {
                    done: true,
                    outcome: {
                      status: "transcode_unavailable",
                      message:
                        "H.264 transcoding is unavailable on the host (ffmpeg not found). View on desktop or install ffmpeg on the host.",
                    },
                  };
                }
                if (opened.totalBytes > maxVideoBytes) {
                  try {
                    options.closeMediaTransfer(opened.transferId);
                  } catch {
                    // Ignore close error
                  }
                  transfers.delete(transfer.key);
                  return {
                    done: true,
                    outcome: {
                      status: "too_large",
                      message: `Media exceeds mobile E2EE limit (${Math.round(maxVideoBytes / (1024 * 1024))} MiB).`,
                    },
                  };
                }
                if (transfer.receivedOffset > 0 && opened.sha256 !== transfer.expectedSha256) {
                  transfer.chunks = [];
                  transfer.receivedOffset = 0;
                }
                transfer.expectedSha256 = opened.sha256;
                transfer.mimeType = opened.mimeType;
                transfer.totalBytes = opened.totalBytes;
                transfer.transferId = opened.transferId;
                transfer.transcoded = opened.transcodeStatus === "transcoded";
                notifyProgress();
              }

              while (transfer.receivedOffset < transfer.totalBytes) {
                if (controller.signal.aborted || startGen !== disposeGeneration) {
                  closeTransferSafely(transfer);
                  return {
                    done: true,
                    outcome: { status: "error", message: "Media transfer disposed." },
                  };
                }
                const activeTransferId = transfer.transferId;
                if (activeTransferId === null) {
                  return { done: false };
                }

                const passStartOffset = transfer.receivedOffset;
                let nextScheduleOffset = transfer.receivedOffset;
                let reachedEof = false;
                let stopScheduling = false;
                let firstError: unknown = null;
                let hasError = false;
                const completedByOffset = new Map<
                  number,
                  { readonly bytes: Uint8Array; readonly eof: boolean }
                >();

                const drainContiguousChunks = () => {
                  while (true) {
                    const readyChunk = completedByOffset.get(transfer.receivedOffset);
                    if (!readyChunk) {
                      break;
                    }
                    completedByOffset.delete(transfer.receivedOffset);
                    if (readyChunk.bytes.byteLength > 0) {
                      transfer.chunks.push(readyChunk.bytes);
                      transfer.receivedOffset += readyChunk.bytes.byteLength;
                      notifyProgress();
                    }
                    if (readyChunk.eof) {
                      reachedEof = true;
                      stopScheduling = true;
                      break;
                    }
                  }
                };

                const readSingleChunk = async (
                  chunkOffset: number,
                  requestLen: number,
                ): Promise<void> => {
                  let chunkAttempt = 0;
                  let chunk: MediaChunkResult | null = null;
                  while (chunk === null) {
                    if (
                      stopScheduling ||
                      controller.signal.aborted ||
                      startGen !== disposeGeneration
                    ) {
                      return;
                    }
                    let concurrentAtStart = false;
                    try {
                      const fetched = await runPipelinedReadChunk(controller.signal, () => {
                        if (
                          stopScheduling ||
                          controller.signal.aborted ||
                          startGen !== disposeGeneration
                        ) {
                          return Promise.resolve(null);
                        }
                        concurrentAtStart = readChunkSemaphore.getActive() > 1;
                        return Promise.race([
                          options.readMediaChunk(activeTransferId, chunkOffset, requestLen),
                          abortPromise,
                        ]);
                      });
                      if (fetched === null) {
                        return;
                      }
                      chunk = fetched;
                    } catch (readErr: unknown) {
                      if (getErrorCode(readErr) === "TRANSFER_BUSY" && chunkAttempt < 3) {
                        // Legacy 1-in-flight daemons reject pipelined reads with TRANSFER_BUSY:
                        // dynamically downgrade to serial reads on this session and retry cleanly.
                        if (concurrentAtStart && readChunkSemaphore.getLimit() > 1) {
                          readChunkSemaphore.setLimit(1);
                        }
                        chunkAttempt += 1;
                        await waitAbortableBackoff(chunkAttempt - 1, controller.signal);
                        continue;
                      }
                      throw readErr;
                    }
                  }
                  if (controller.signal.aborted || startGen !== disposeGeneration) {
                    return;
                  }
                  if (chunk.offset !== chunkOffset) {
                    throw new Error(
                      `Chunk offset mismatch: expected ${chunkOffset}, got ${chunk.offset}`,
                    );
                  }
                  const decoded = decodeBase64Url(chunk.dataBase64Url);
                  if (decoded.byteLength === 0 && !chunk.eof) {
                    throw new Error("Received empty media chunk before EOF.");
                  }
                  completedByOffset.set(chunkOffset, { bytes: decoded, eof: chunk.eof });
                  drainContiguousChunks();
                };

                // Share the connection's 4-chunk pipeline fairly across concurrently active transfers
                // so a multi-chunk video cannot starve small images, while ramping back to full
                // concurrency as soon as other transfers finish.
                const inFlightTasks = new Set<Promise<void>>();
                const getPerTransferLimit = (): number => {
                  const limit = readChunkSemaphore.getLimit();
                  const activeTransfers = Math.max(
                    1,
                    Math.min(MAX_CONCURRENT_E2EE_TRANSFERS, countChunkReadingTransfers()),
                  );
                  return Math.max(1, Math.floor(limit / activeTransfers));
                };
                const launchAvailable = (): void => {
                  const perTransferLimit = getPerTransferLimit();
                  while (
                    !stopScheduling &&
                    !controller.signal.aborted &&
                    startGen === disposeGeneration &&
                    nextScheduleOffset < transfer.totalBytes &&
                    inFlightTasks.size < perTransferLimit
                  ) {
                    const chunkOffset = nextScheduleOffset;
                    const requestLen = Math.min(maxChunkBytes, transfer.totalBytes - chunkOffset);
                    nextScheduleOffset += requestLen;
                    let settled = false;
                    let task: Promise<void> | null = null;
                    task = (async () => {
                      try {
                        await readSingleChunk(chunkOffset, requestLen);
                      } catch (err: unknown) {
                        stopScheduling = true;
                        if (!hasError) {
                          hasError = true;
                          firstError = err;
                        }
                      } finally {
                        settled = true;
                        if (task !== null) {
                          inFlightTasks.delete(task);
                        }
                      }
                    })();
                    if (!settled) {
                      inFlightTasks.add(task);
                    }
                  }
                };

                launchAvailable();
                while (inFlightTasks.size > 0) {
                  await Promise.race(inFlightTasks);
                  if (!stopScheduling) {
                    launchAvailable();
                  }
                }
                completedByOffset.clear();

                if (controller.signal.aborted || startGen !== disposeGeneration) {
                  closeTransferSafely(transfer);
                  return {
                    done: true,
                    outcome: { status: "error", message: "Media transfer disposed." },
                  };
                }
                if (hasError) {
                  throw firstError;
                }
                if (reachedEof) {
                  break;
                }
                if (transfer.receivedOffset === passStartOffset) {
                  throw new Error("Media chunk transfer made no progress.");
                }
              }

              closeTransferSafely(transfer);
              transfer.needsChunks = false;
              completedChunks = true;
            } catch (err: unknown) {
              if (isConnectionLostError(err)) {
                transfer.transferId = null;
                return { done: false };
              }
              closeTransferSafely(transfer);
              throw err;
            } finally {
              releasePreferMp4?.();
              releaseSlot?.();
            }

            if (!completedChunks) {
              return { done: false };
            }

            const assembled = concatUint8Arrays(transfer.chunks);
            transfer.chunks = [];
            const validHash = await verifySha256(assembled, transfer.expectedSha256);
            if (!validHash) {
              transfers.delete(transfer.key);
              return {
                done: true,
                outcome: {
                  status: "error",
                  message: "Downloaded media failed SHA-256 integrity verification.",
                },
              };
            }
            if (
              controller.signal.aborted ||
              startGen !== disposeGeneration ||
              transfer.previewSignal?.aborted
            ) {
              transfers.delete(transfer.key);
              return {
                done: true,
                outcome: { status: "error", message: "Media transfer disposed." },
              };
            }
            const blob = new Blob([toTightArrayBuffer(assembled)], { type: transfer.mimeType });
            const blobUrl = createObjectUrl(blob);
            if (transfer.previewSignal) {
              // プレビュー専用 URL をタイムラインのキャッシュと共有しない。
              previewBlobUrls.add(blobUrl);
              transfer.previewSignal.addEventListener(
                "abort",
                () => {
                  if (previewBlobUrls.delete(blobUrl)) revokeObjectUrl(blobUrl);
                },
                { once: true },
              );
            } else
              storeBlobInCache(
                kind,
                transfer.key,
                blobUrl,
                assembled.byteLength,
                transfer.mimeType,
              );
            transfers.delete(transfer.key);
            return {
              done: true,
              outcome: {
                status: "ready",
                url: blobUrl,
                mimeType: transfer.mimeType,
                transcoded: transfer.transcoded,
              },
            };
          };

          const pass = await runTransferPass();
          if (pass.done) {
            return pass.outcome;
          }
          if (controller.signal.aborted || startGen !== disposeGeneration) {
            return { status: "error", message: "Media transfer disposed." };
          }
          if (options.onConnectionRestored) {
            await waitForRestoredConnection(controller.signal);
            continue;
          }
          // Keep receivedOffset and chunks in `transfers` so a subsequent call resumes seamlessly.
          return { status: "interrupted", receivedOffset: transfer.receivedOffset };
        } catch (err: unknown) {
          closeTransferSafely(transfer);
          if (controller.signal.aborted || startGen !== disposeGeneration) {
            return { status: "error", message: "Media transfer disposed." };
          }
          const code = getErrorCode(err);
          transfers.delete(transfer.key);
          if (code === "EVICTED") {
            return { status: "evicted" };
          }
          if (code === "TOO_LARGE") {
            return {
              status: "too_large",
              message: err instanceof Error ? err.message : "Media exceeds size limit.",
            };
          }
          if (code === "TRANSCODE_UNAVAILABLE") {
            return {
              status: "transcode_unavailable",
              message:
                err instanceof Error
                  ? err.message
                  : "H.264 transcoding is unavailable on the host.",
            };
          }
          if (code === "TRANSFER_BUSY") {
            return { status: "tap_to_load" };
          }
          return {
            status: "error",
            ...(code ? { code } : {}),
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
    } finally {
      closeTransferSafely(transfer);
      transfer.inFlight = null;
      transfer.controller = null;
      transfer.progressListeners.clear();
    }
  }

  let previewSequence = 0;
  async function loadArtifact(
    artifact: MediaArtifact,
    loadOptions: LoadArtifactOptions = {},
  ): Promise<MediaLoadOutcome> {
    if (artifact.availability !== "available") {
      return { status: "evicted" };
    }
    if (artifact.trustLevel === "untrusted") {
      if (loadOptions.userInitiated) {
        revealedIds.add(artifact.id);
      }
      if (!canAutoLoadMediaArtifact(artifact, revealedIds, artifact.id)) {
        return { status: "gated" };
      }
    }

    const deliveryMode = options.getDeliveryMode();
    const preferMp4 = getPreferMp4() && isWebmMime(artifact.mimeType);

    if (deliveryMode === "direct_http") {
      const startGen = disposeGeneration;
      const directSignal = directHttpAbortController.signal;
      let releasePreferMp4: (() => void) | null = null;
      try {
        if (preferMp4) {
          releasePreferMp4 = await preferMp4OpenSemaphore.acquire(directSignal);
        }
        let attempt = 0;
        let ticket: MediaTicketResult | null = null;
        while (ticket === null) {
          if (directSignal.aborted || startGen !== disposeGeneration) {
            return { status: "error", message: "Media transfer disposed." };
          }
          try {
            ticket = await options.requestMediaTicket({
              ...(loadOptions.openTarget ?? { kind: "artifact", artifactId: artifact.id }),
              ...(preferMp4 ? { preferMp4: true } : {}),
            });
          } catch (ticketErr: unknown) {
            if (getErrorCode(ticketErr) === "TRANSFER_BUSY" && attempt < 3) {
              attempt += 1;
              await waitAbortableBackoff(attempt - 1, directSignal);
              continue;
            }
            throw ticketErr;
          }
        }
        if (directSignal.aborted || startGen !== disposeGeneration) {
          return { status: "error", message: "Media transfer disposed." };
        }
        if (ticket.transcodeStatus === "transcode_unavailable") {
          return {
            status: "transcode_unavailable",
            message:
              "H.264 transcoding is unavailable on the host (ffmpeg not found). View on desktop or install ffmpeg on the host.",
          };
        }
        return {
          status: "ready",
          url: ticket.url,
          mimeType: ticket.mimeType ?? artifact.mimeType,
          expiresAt: ticket.expiresAt,
          transcoded: ticket.transcodeStatus === "transcoded",
        };
      } catch (err: unknown) {
        if (directSignal.aborted || startGen !== disposeGeneration) {
          return { status: "error", message: "Media transfer disposed." };
        }
        const code = getErrorCode(err);
        if (code === "TRANSFER_BUSY") {
          return { status: "tap_to_load" };
        }
        if (code === "EVICTED") {
          return { status: "evicted" };
        }
        if (code === "TRANSCODE_UNAVAILABLE") {
          return {
            status: "transcode_unavailable",
            message:
              err instanceof Error ? err.message : "H.264 transcoding is unavailable on the host.",
          };
        }
        return {
          status: "error",
          ...(code ? { code } : {}),
          message: err instanceof Error ? err.message : String(err),
        };
      } finally {
        releasePreferMp4?.();
      }
    }

    // e2ee_chunk mode
    if (artifact.byteLength > maxVideoBytes) {
      return {
        status: "too_large",
        message: `Media exceeds mobile E2EE limit (${Math.round(maxVideoBytes / (1024 * 1024))} MiB).`,
      };
    }

    const hostId = getHostId();
    const previewSignal = loadOptions.previewSignal;
    if (previewSignal?.aborted) {
      return { status: "error", message: "Media transfer disposed." };
    }
    const cacheKey = previewSignal
      ? `preview:${++previewSequence}`
      : makeTransferKey(hostId, artifact.id, artifact.sha256);
    const cached = getCachedBlob(artifact.kind, cacheKey);
    if (cached) {
      return {
        status: "ready",
        url: cached.url,
        mimeType: cached.mimeType,
      };
    }

    if (!loadOptions.userInitiated && !canAutoLoad(artifact)) {
      return { status: "tap_to_load" };
    }

    const startGen = disposeGeneration;
    let transfer = transfers.get(cacheKey);
    if (!transfer) {
      transfer = {
        key: cacheKey,
        hostId,
        artifactId: artifact.id,
        ...(loadOptions.openTarget ? { openTarget: loadOptions.openTarget } : {}),
        ...(previewSignal ? { previewSignal } : {}),
        expectedSha256: artifact.sha256,
        mimeType: artifact.mimeType,
        totalBytes: artifact.byteLength,
        receivedOffset: 0,
        transferId: null,
        chunks: [],
        controller: null,
        inFlight: null,
        progressListeners: new Set(),
        transcoded: false,
        needsChunks: true,
      };
      transfers.set(cacheKey, transfer);
      previewSignal?.addEventListener(
        "abort",
        () => {
          const active = transfers.get(cacheKey);
          if (!active) return;
          transfers.delete(cacheKey);
          active.controller?.abort(createAbortError());
          closeTransferSafely(active);
        },
        { once: true },
      );
    }

    if (loadOptions.onProgress) {
      transfer.progressListeners.add(loadOptions.onProgress);
      if (transfer.receivedOffset > 0) {
        loadOptions.onProgress({
          loadedBytes: transfer.receivedOffset,
          totalBytes: transfer.totalBytes,
        });
      }
    }

    if (!transfer.inFlight) {
      transfer.inFlight = executeE2eeTransfer(transfer, artifact.kind, preferMp4, startGen);
    }
    return transfer.inFlight;
  }

  async function loadDiffBlob(input: LoadDiffBlobInput): Promise<MediaLoadOutcome> {
    if (input.trustLevel === "untrusted" && !input.userInitiated) {
      return { status: "gated" };
    }
    const deliveryMode = options.getDeliveryMode();
    if (deliveryMode === "direct_http") {
      try {
        const ticket = await options.requestMediaTicket({
          kind: "diff_blob",
          threadId: input.threadId,
          ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
          blobOid: input.blobOid,
          ...(input.path !== undefined ? { path: input.path } : {}),
        });
        if (ticket.transcodeStatus === "transcode_unavailable") {
          return {
            status: "transcode_unavailable",
            message: "H.264 transcoding is unavailable on the host.",
          };
        }
        return {
          status: "ready",
          url: ticket.url,
          mimeType: ticket.mimeType ?? "application/octet-stream",
          expiresAt: ticket.expiresAt,
        };
      } catch (err: unknown) {
        const code = getErrorCode(err);
        const msg = err instanceof Error ? err.message : String(err);
        if (/lfs/i.test(msg)) {
          return { status: "lfs_pointer", message: msg };
        }
        return {
          status: "error",
          ...(code ? { code } : {}),
          message: msg,
        };
      }
    }

    // In E2EE mode, diff blobs open directly via `target: { kind: "diff_blob", ... }`.
    const syntheticId = `diff_blob:${input.threadId}:${input.blobOid}`;
    const diffTarget: MediaTicketTarget = {
      kind: "diff_blob",
      threadId: input.threadId,
      ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
      blobOid: input.blobOid,
      ...(input.path !== undefined ? { path: input.path } : {}),
    };
    const hostId = getHostId();
    const cacheKey = makeTransferKey(hostId, syntheticId, input.blobOid);
    const cached = getCachedBlob(input.kind, cacheKey);
    if (cached) {
      return {
        status: "ready",
        url: cached.url,
        mimeType: cached.mimeType,
      };
    }

    const startGen = disposeGeneration;
    let transfer = transfers.get(cacheKey);
    if (!transfer) {
      transfer = {
        key: cacheKey,
        hostId,
        artifactId: syntheticId,
        openTarget: diffTarget,
        expectedSha256: "",
        mimeType: "application/octet-stream",
        totalBytes: 0,
        receivedOffset: 0,
        transferId: null,
        chunks: [],
        controller: null,
        inFlight: null,
        progressListeners: new Set(),
        transcoded: false,
        needsChunks: true,
      };
      transfers.set(cacheKey, transfer);
    }
    if (input.onProgress) {
      transfer.progressListeners.add(input.onProgress);
    }
    if (!transfer.inFlight) {
      const preferMp4 = getPreferMp4() && Boolean(input.path?.toLowerCase().endsWith(".webm"));
      transfer.inFlight = executeE2eeTransfer(transfer, input.kind, preferMp4, startGen);
    }
    return transfer.inFlight;
  }

  async function refreshVideoTicketOnExpiry(
    videoEl: VideoElementLike,
    target: MediaTicketTarget,
    refreshOptions: RefreshVideoTicketOptions = {},
  ): Promise<MediaTicketResult | null> {
    if (options.getDeliveryMode() !== "direct_http") {
      return null;
    }
    const savedTime =
      typeof videoEl.currentTime === "number" && Number.isFinite(videoEl.currentTime)
        ? videoEl.currentTime
        : 0;
    const shouldResume = refreshOptions.wasPlaying ?? !videoEl.paused;
    const startGen = disposeGeneration;
    const isCurrent = refreshOptions.isCurrent;
    const isStillCurrent = () => startGen === disposeGeneration && (isCurrent ? isCurrent() : true);
    const directSignal = directHttpAbortController.signal;
    let releasePreferMp4: (() => void) | null = null;
    let ticket: MediaTicketResult;
    try {
      releasePreferMp4 =
        "preferMp4" in target && target.preferMp4
          ? await preferMp4OpenSemaphore.acquire(directSignal)
          : null;
      if (!isStillCurrent()) {
        return null;
      }
      ticket = await options.requestMediaTicket(target);
    } catch (err: unknown) {
      if (directSignal.aborted || startGen !== disposeGeneration) {
        clearMediaElementSrc(videoEl);
        return null;
      }
      throw err;
    } finally {
      releasePreferMp4?.();
    }
    if (startGen !== disposeGeneration) {
      clearMediaElementSrc(videoEl);
      return null;
    }
    if (isCurrent && !isCurrent()) {
      return null;
    }

    const onLoadedMetadata = () => {
      activeVideoMetadataCleanups.delete(cleanupListener);
      videoEl.removeEventListener("loadedmetadata", onLoadedMetadata);
      if (!isStillCurrent()) {
        return;
      }
      if (savedTime > 0) {
        videoEl.currentTime = savedTime;
      }
      if (shouldResume) {
        void Promise.resolve(videoEl.play()).catch(() => {
          // Ignore autoplay policy rejection on programmatic resume.
        });
      }
    };
    const cleanupListener = () => {
      videoEl.removeEventListener("loadedmetadata", onLoadedMetadata);
    };
    activeVideoMetadataCleanups.add(cleanupListener);
    videoEl.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });
    videoEl.src = ticket.url;
    return ticket;
  }

  function registerMountedView(clearSrc: () => void, cacheKey?: string): () => void {
    const entry: MountedViewEntry = { clearSrc, cacheKey };
    mountedViews.add(entry);
    return () => {
      mountedViews.delete(entry);
    };
  }

  function getActiveTransferOffset(artifactId: string, sha256: string, hostId?: string): number {
    const key = makeTransferKey(hostId ?? getHostId(), artifactId, sha256);
    return transfers.get(key)?.receivedOffset ?? 0;
  }

  function disposeAll(): void {
    disposeGeneration += 1;
    const prevDirectController = directHttpAbortController;
    directHttpAbortController = new AbortController();
    prevDirectController.abort(createAbortError());

    for (const cleanup of Array.from(activeVideoMetadataCleanups)) {
      cleanup();
    }
    activeVideoMetadataCleanups.clear();

    for (const transfer of transfers.values()) {
      if (transfer.transferId !== null) {
        try {
          options.closeMediaTransfer(transfer.transferId);
        } catch {
          // Ignore close errors during disposal.
        }
        transfer.transferId = null;
      }
      transfer.chunks = [];
      transfer.receivedOffset = 0;
      transfer.controller?.abort(createAbortError());
    }
    transfers.clear();

    // Clear session-owned reveal flags and object-URL caches BEFORE notifying mounted views
    // so synchronous reactive callbacks observe wiped state (INV-MED-003).
    revealedIds.clear();
    revealedDiffTokens.clear();

    for (const entry of imageCache.values()) {
      revokeObjectUrl(entry.url);
    }
    imageCache.clear();
    imageCacheBytes = 0;

    if (activeVideoCache) {
      revokeObjectUrl(activeVideoCache.url);
      activeVideoCache = null;
    }
    if (activeAudioCache) {
      revokeObjectUrl(activeAudioCache.url);
      activeAudioCache = null;
    }
    for (const url of uncachedBlobUrls.values()) {
      revokeObjectUrl(url);
    }
    uncachedBlobUrls.clear();
    for (const url of previewBlobUrls) {
      revokeObjectUrl(url);
    }
    previewBlobUrls.clear();
    readChunkSemaphore.setLimit(configuredMaxConcurrentChunkReads);

    for (const view of Array.from(mountedViews)) {
      view.clearSrc();
    }
  }

  return {
    isRevealed,
    reveal,
    trackRevealedDiffMedia,
    hasRevealedArtifacts: () => revealedIds.size > 0 || revealedDiffTokens.size > 0,
    canAutoLoad,
    loadArtifact,
    loadDiffBlob,
    refreshVideoTicketOnExpiry,
    registerMountedView,
    getActiveTransferOffset,
    getCachedImageBytes: () => imageCacheBytes,
    getCachedImageCount: () => imageCache.size,
    hasCachedVideo: () => activeVideoCache !== null,
    disposeAll,
  };
}

export type MediaSessionManager = ReturnType<typeof createMediaSessionManager>;
