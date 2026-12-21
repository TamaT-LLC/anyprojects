import {
  createPlainTokens,
  type HighlightedLines,
  type ShikiWorkerRequest,
  type ShikiWorkerResponse,
  type SupportedShikiLang,
} from "./diff-parser.js";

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
  dispose(): void;
}

const MAX_CACHE_ENTRIES = 160;
const MAX_CACHE_CHARS = 2_000_000;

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
): ShikiHighlightClient {
  let worker: ShikiWorkerLike | null = null;
  let workerInitialized = false;
  let workerBroken = false;
  let nextRequestId = 1;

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
    if (chars > MAX_CACHE_CHARS) {
      return;
    }
    while (cache.size >= MAX_CACHE_ENTRIES || totalCachedChars + chars > MAX_CACHE_CHARS) {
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
        if (
          pending.size === 0 &&
          inFlight.size === 0 &&
          typeof document !== "undefined" &&
          document.visibilityState === "hidden"
        ) {
          releaseIdleWorker();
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
    dispose,
  };
}

let sharedClient: ShikiHighlightClient | null = null;

export function getSharedShikiHighlightClient(): ShikiHighlightClient {
  if (!sharedClient) {
    sharedClient = createShikiHighlightClient();
  }
  return sharedClient;
}
