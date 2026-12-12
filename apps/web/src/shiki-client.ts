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
  dispose(): void;
}

const MAX_CACHE_ENTRIES = 160;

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
      readonly fallback: HighlightedLines;
      readonly cacheKey: string;
      readonly resolve: (tokens: HighlightedLines) => void;
    }
  >();

  const cache = new Map<string, HighlightedLines>();

  function setCache(key: string, tokens: HighlightedLines): void {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, tokens);
  }

  function flushPendingWithFallback(): void {
    for (const [, entry] of pending) {
      entry.resolve(entry.fallback);
    }
    pending.clear();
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
        const tokens = Array.isArray(res.tokens) ? res.tokens : entry.fallback;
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

  function highlightLines(
    lang: SupportedShikiLang,
    lines: readonly string[],
  ): Promise<HighlightedLines> {
    if (lines.length === 0 || lang === "text") {
      return Promise.resolve(createPlainTokens(lines));
    }

    const cacheKey = `${lang}\u0000${lines.join("\n")}`;
    const cached = cache.get(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }

    const fallback = createPlainTokens(lines);
    const activeWorker = ensureWorker();
    if (!activeWorker) {
      return Promise.resolve(fallback);
    }

    const id = nextRequestId;
    nextRequestId += 1;

    return new Promise<HighlightedLines>((resolve) => {
      pending.set(id, { fallback, cacheKey, resolve });
      try {
        activeWorker.postMessage({ id, lang, lines });
      } catch {
        pending.delete(id);
        workerBroken = true;
        resolve(fallback);
      }
    });
  }

  function dispose(): void {
    flushPendingWithFallback();
    cache.clear();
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
