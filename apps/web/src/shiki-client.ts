import {
  createPlainTokens,
  type HighlightedLines,
  type ShikiWorkerRequest,
  type ShikiWorkerResponse,
  type SupportedShikiLang,
} from "./diff-parser.js";
import { isMobileShell } from "./mobile-bridge.js";

export interface ShikiWorkerLike {
  onmessage: ((ev: MessageEvent<ShikiWorkerResponse>) => void) | null;
  onerror: ((ev: Event) => void) | null;
  postMessage(message: ShikiWorkerRequest): void;
  terminate(): void;
}

export interface ShikiHighlightClient {
  highlightLines(lang: SupportedShikiLang, lines: readonly string[]): Promise<HighlightedLines>;
  /** Optional synchronous LRU peek to avoid plain->highlighted flash on cached files. */
  getCachedHighlight?(
    lang: SupportedShikiLang,
    lines: readonly string[],
  ): HighlightedLines | undefined;
  /** Terminates the background worker when no highlight requests are in flight; preserves cache. */
  releaseIdleWorker?(): void;
  /** Clears cached highlight token trees while leaving the client usable. */
  clearCache?(): void;
  dispose(): void;
}

export interface ShikiHighlightClientOptions {
  readonly maxCacheEntries?: number | undefined;
  readonly maxCacheChars?: number | undefined;
  readonly idleWorkerTimeoutMs?: number | undefined;
}

export const DEFAULT_MAX_CACHE_ENTRIES = 80;
export const DEFAULT_MAX_CACHE_CHARS = 800_000;
export const DEFAULT_IDLE_WORKER_TIMEOUT_MS = 20_000;
export const MOBILE_MAX_CACHE_ENTRIES = 40;
export const MOBILE_MAX_CACHE_CHARS = 300_000;
export const MOBILE_IDLE_WORKER_TIMEOUT_MS = 15_000;

/**
 * Computes a compact 128-bit collision-resistant cache fingerprint and exact character budget
 * in a single pass over `lines` without joining into a giant source string.
 */
function buildHighlightCacheInfo(
  lang: SupportedShikiLang,
  lines: readonly string[],
): { readonly key: string; readonly chars: number } {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  let chars = lang.length + 1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const len = line.length;
    chars += len + (i > 0 ? 1 : 0);
    // Mix line length boundary so ["ab", "c"] and ["a", "bc"] never collide
    h1 = Math.imul(h1 ^ (len + 0x10001), 0x01000193);
    h2 = Math.imul(h2 ^ ((len << 5) ^ i), 0x85ebca6b);
    for (let j = 0; j < len; j += 1) {
      const code = line.charCodeAt(j);
      h1 = Math.imul(h1 ^ code, 0x01000193);
      h2 = Math.imul(h2 ^ (code + j), 0x1b873593);
      h3 = Math.imul((h3 << 5) | (h3 >>> 27), 5) ^ code;
      h4 = Math.imul(h4 ^ ((code << 7) ^ (j + 1)), 0x27d4eb2d);
    }
    h3 = Math.imul(h3 ^ 0x0a0a0a0a, 0x85ebca6b);
    h4 = Math.imul(h4 ^ (i + 1), 0xc2b2ae35);
  }

  const key = `${lang}\u0000${lines.length}\u0000${chars}\u0000${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${(h3 >>> 0).toString(36)}_${(h4 >>> 0).toString(36)}`;
  return { key, chars };
}

function defaultCreateWorker(): ShikiWorkerLike | null {
  if (typeof Worker === "undefined") {
    return null;
  }
  try {
    return new Worker(new URL("./workers/shiki-worker.ts", import.meta.url), {
      type: "module",
    }) as unknown as ShikiWorkerLike;
  } catch {
    return null;
  }
}

export function createShikiHighlightClient(
  createWorker: () => ShikiWorkerLike | null = defaultCreateWorker,
  options: ShikiHighlightClientOptions = {},
): ShikiHighlightClient {
  const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const maxCacheChars = options.maxCacheChars ?? DEFAULT_MAX_CACHE_CHARS;
  const idleWorkerTimeoutMs = options.idleWorkerTimeoutMs ?? DEFAULT_IDLE_WORKER_TIMEOUT_MS;
  let worker: ShikiWorkerLike | null = null;
  let workerInitialized = false;
  let workerBroken = false;
  let nextRequestId = 1;
  let idleTimeoutSignal: AbortSignal | null = null;
  let idleTimeoutHandler: (() => void) | null = null;

  const cancelIdleTimer = (): void => {
    if (idleTimeoutSignal && idleTimeoutHandler) {
      idleTimeoutSignal.removeEventListener("abort", idleTimeoutHandler);
    }
    idleTimeoutSignal = null;
    idleTimeoutHandler = null;
  };

  const scheduleIdleRelease = (): void => {
    cancelIdleTimer();
    if (
      idleWorkerTimeoutMs <= 0 ||
      !worker ||
      pending.size > 0 ||
      inFlight.size > 0 ||
      typeof AbortSignal === "undefined" ||
      typeof AbortSignal.timeout !== "function"
    ) {
      return;
    }
    const signal = AbortSignal.timeout(idleWorkerTimeoutMs);
    const onAbort = (): void => {
      idleTimeoutSignal = null;
      idleTimeoutHandler = null;
      releaseIdleWorker();
    };
    idleTimeoutSignal = signal;
    idleTimeoutHandler = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
  };

  const pending = new Map<
    number,
    {
      readonly lines: readonly string[];
      readonly cacheKey: string;
      readonly cacheChars: number;
      readonly resolve: (tokens: HighlightedLines) => void;
    }
  >();

  // Deduplicate concurrent identical requests so two viewers never tokenize the same file twice.
  const inFlight = new Map<string, Promise<HighlightedLines>>();
  const cache = new Map<string, { readonly tokens: HighlightedLines; readonly chars: number }>();
  let totalCachedChars = 0;

  function setCache(key: string, chars: number, tokens: HighlightedLines): void {
    const existing = cache.get(key);
    if (existing) {
      totalCachedChars -= existing.chars;
      cache.delete(key);
    }
    if (chars > maxCacheChars) {
      return;
    }
    while (cache.size >= maxCacheEntries || totalCachedChars + chars > maxCacheChars) {
      const oldest = cache.entries().next().value;
      if (!oldest) {
        break;
      }
      totalCachedChars -= oldest[1].chars;
      cache.delete(oldest[0]);
    }
    cache.set(key, { tokens, chars });
    totalCachedChars += chars;
  }

  function touchCache(key: string): HighlightedLines | undefined {
    const entry = cache.get(key);
    if (!entry) {
      return undefined;
    }
    // Promote to most-recently-used position
    cache.delete(key);
    cache.set(key, entry);
    return entry.tokens;
  }

  function flushPendingWithFallback(): void {
    for (const [, entry] of pending) {
      inFlight.delete(entry.cacheKey);
      entry.resolve(createPlainTokens(entry.lines));
    }
    pending.clear();
    inFlight.clear();
  }

  function ensureWorker(): ShikiWorkerLike | null {
    if (workerBroken) {
      return null;
    }
    if (!workerInitialized) {
      workerInitialized = true;
      worker = createWorker();
      if (!worker) {
        workerBroken = true;
        return null;
      }
      worker.onmessage = (ev: MessageEvent<ShikiWorkerResponse>) => {
        const res = ev.data;
        if (!res || typeof res.id !== "number") {
          return;
        }
        const entry = pending.get(res.id);
        if (!entry) {
          return;
        }
        pending.delete(res.id);
        inFlight.delete(entry.cacheKey);
        const tokens = Array.isArray(res.tokens) ? res.tokens : createPlainTokens(entry.lines);
        setCache(entry.cacheKey, entry.cacheChars, tokens);
        entry.resolve(tokens);
        if (pending.size === 0 && inFlight.size === 0) {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            releaseIdleWorker();
          } else {
            scheduleIdleRelease();
          }
        }
      };
      worker.onerror = () => {
        workerBroken = true;
        if (worker) {
          try {
            worker.terminate();
          } catch {
            // ignore termination failure
          }
          worker = null;
        }
        flushPendingWithFallback();
      };
    }
    return worker;
  }

  function getCachedHighlight(
    lang: SupportedShikiLang,
    lines: readonly string[],
  ): HighlightedLines | undefined {
    if (lines.length === 0 || lang === "text") {
      return createPlainTokens(lines);
    }
    return touchCache(buildHighlightCacheInfo(lang, lines).key);
  }

  function highlightLines(
    lang: SupportedShikiLang,
    lines: readonly string[],
  ): Promise<HighlightedLines> {
    if (lines.length === 0 || lang === "text") {
      return Promise.resolve(createPlainTokens(lines));
    }

    const { key: cacheKey, chars: cacheChars } = buildHighlightCacheInfo(lang, lines);
    const cached = touchCache(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }

    const existingPromise = inFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const activeWorker = ensureWorker();
    if (!activeWorker) {
      return Promise.resolve(createPlainTokens(lines));
    }
    cancelIdleTimer();

    const id = nextRequestId;
    nextRequestId += 1;

    const promise = new Promise<HighlightedLines>((resolve) => {
      pending.set(id, { lines, cacheKey, cacheChars, resolve });
      try {
        activeWorker.postMessage({ id, lang, lines });
      } catch {
        pending.delete(id);
        inFlight.delete(cacheKey);
        workerBroken = true;
        resolve(createPlainTokens(lines));
      }
    });

    if (pending.has(id)) {
      inFlight.set(cacheKey, promise);
    }
    return promise;
  }

  function releaseIdleWorker(): void {
    cancelIdleTimer();
    if (pending.size > 0 || inFlight.size > 0 || !worker) {
      return;
    }
    worker.onmessage = null;
    worker.onerror = null;
    try {
      worker.terminate();
    } catch {
      // ignore termination failure
    }
    worker = null;
    workerInitialized = false;
  }

  function clearCache(): void {
    cache.clear();
    totalCachedChars = 0;
  }

  const onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      releaseIdleWorker();
    }
  };
  const hasVisibilityTarget =
    typeof document !== "undefined" && typeof document.addEventListener === "function";
  if (hasVisibilityTarget) {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  function dispose(): void {
    cancelIdleTimer();
    if (hasVisibilityTarget && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    flushPendingWithFallback();
    cache.clear();
    totalCachedChars = 0;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // ignore termination failure
      }
      worker = null;
    }
    workerInitialized = false;
    workerBroken = false;
  }

  return {
    highlightLines,
    getCachedHighlight,
    releaseIdleWorker,
    clearCache,
    dispose,
  };
}

let sharedClient: ShikiHighlightClient | null = null;

export function getSharedShikiHighlightClient(): ShikiHighlightClient {
  if (!sharedClient) {
    sharedClient = createShikiHighlightClient(
      defaultCreateWorker,
      isMobileShell()
        ? {
            maxCacheEntries: MOBILE_MAX_CACHE_ENTRIES,
            maxCacheChars: MOBILE_MAX_CACHE_CHARS,
            idleWorkerTimeoutMs: MOBILE_IDLE_WORKER_TIMEOUT_MS,
          }
        : undefined,
    );
  }
  return sharedClient;
}

export function releaseSharedShikiResources(options?: { readonly clearCache?: boolean }): void {
  if (!sharedClient) {
    return;
  }
  sharedClient.releaseIdleWorker?.();
  if (options?.clearCache) {
    sharedClient.clearCache?.();
  }
}
