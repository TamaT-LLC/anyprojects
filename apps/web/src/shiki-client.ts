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
  dispose(): void;
}

const MAX_CACHE_ENTRIES = 160;
const MAX_CACHE_CHARS = 2_000_000;

function buildHighlightCacheKey(lang: SupportedShikiLang, lines: readonly string[]): string {
  return `${lang}\u0000${lines.join("\n")}`;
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
      readonly resolve: (tokens: HighlightedLines) => void;
    }
  >();

  // Deduplicate concurrent identical requests so two viewers never tokenize the same file twice.
  const inFlight = new Map<string, Promise<HighlightedLines>>();
  const cache = new Map<string, { readonly tokens: HighlightedLines; readonly chars: number }>();
  let totalCachedChars = 0;

  function setCache(key: string, tokens: HighlightedLines): void {
    const chars = key.length;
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
        setCache(entry.cacheKey, tokens);
        entry.resolve(tokens);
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
    return touchCache(buildHighlightCacheKey(lang, lines));
  }

  function highlightLines(
    lang: SupportedShikiLang,
    lines: readonly string[],
  ): Promise<HighlightedLines> {
    if (lines.length === 0 || lang === "text") {
      return Promise.resolve(createPlainTokens(lines));
    }

    const cacheKey = buildHighlightCacheKey(lang, lines);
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
      pending.set(id, { lines, cacheKey, resolve });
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

  function dispose(): void {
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
