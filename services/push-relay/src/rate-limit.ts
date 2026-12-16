export interface TokenBucketOptions {
  readonly capacity: number;
  readonly refillRatePerSecond: number;
  readonly maxBuckets?: number;
  readonly staleTtlMs?: number;
  readonly now?: () => number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remainingTokens: number;
  readonly retryAfterSeconds: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

const DEFAULT_MAX_BUCKETS = 10_000;
const DEFAULT_STALE_TTL_MS = 15 * 60 * 1_000;
const TEXT_ENCODER = new TextEncoder();
const HEX_LUT: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

type NodeCreateHashFn = typeof import("node:crypto").createHash;
let nodeCreateHashResolved = false;
let nodeCreateHashFn: NodeCreateHashFn | null = null;
let nodeCreateHashInitPromise: Promise<NodeCreateHashFn | null> | null = null;

function resolveNodeCreateHash(): Promise<NodeCreateHashFn | null> | NodeCreateHashFn | null {
  if (nodeCreateHashResolved) {
    return nodeCreateHashFn;
  }
  if (typeof process === "undefined" || typeof process.versions?.node !== "string") {
    nodeCreateHashResolved = true;
    nodeCreateHashFn = null;
    return null;
  }
  if (nodeCreateHashInitPromise === null) {
    nodeCreateHashInitPromise = import("node:crypto")
      .then((mod) => {
        nodeCreateHashFn = mod.createHash;
        nodeCreateHashResolved = true;
        return nodeCreateHashFn;
      })
      .catch(() => {
        nodeCreateHashFn = null;
        nodeCreateHashResolved = true;
        return null;
      });
  }
  return nodeCreateHashInitPromise;
}

/**
 * In-memory token-bucket rate limiter keyed by opaque client IP or SHA-256 token hash.
 * Stores no notification payload content and bounds bucket cardinality in memory.
 */
export class TokenBucketRateLimiter {
  private readonly capacity: number;
  private readonly refillRatePerMs: number;
  private readonly maxBuckets: number;
  private readonly staleTtlMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: TokenBucketOptions) {
    if (!Number.isFinite(options.capacity) || options.capacity <= 0) {
      throw new Error("TokenBucketRateLimiter capacity must be > 0");
    }
    if (!Number.isFinite(options.refillRatePerSecond) || options.refillRatePerSecond <= 0) {
      throw new Error("TokenBucketRateLimiter refillRatePerSecond must be > 0");
    }
    this.capacity = options.capacity;
    this.refillRatePerMs = options.refillRatePerSecond / 1_000;
    this.maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  consume(key: string, cost = 1): RateLimitDecision {
    const nowMs = this.now();
    const existing = this.buckets.get(key);
    let tokens: number;
    if (existing === undefined) {
      this.pruneIfNeeded(nowMs);
      tokens = this.capacity;
    } else {
      const elapsedMs = Math.max(0, nowMs - existing.lastRefillMs);
      tokens = Math.min(this.capacity, existing.tokens + elapsedMs * this.refillRatePerMs);
      // Refresh LRU insertion order.
      this.buckets.delete(key);
    }

    if (tokens >= cost) {
      const remainingTokens = tokens - cost;
      if (existing !== undefined) {
        existing.tokens = remainingTokens;
        existing.lastRefillMs = nowMs;
        this.buckets.set(key, existing);
      } else {
        this.buckets.set(key, { tokens: remainingTokens, lastRefillMs: nowMs });
      }
      return {
        allowed: true,
        remainingTokens: Math.floor(remainingTokens),
        retryAfterSeconds: 0,
      };
    }

    if (existing !== undefined) {
      existing.tokens = tokens;
      existing.lastRefillMs = nowMs;
      this.buckets.set(key, existing);
    } else {
      this.buckets.set(key, { tokens, lastRefillMs: nowMs });
    }
    const deficit = cost - tokens;
    const retryAfterSeconds = Math.max(1, Math.ceil(deficit / (this.refillRatePerMs * 1_000)));
    return {
      allowed: false,
      remainingTokens: 0,
      retryAfterSeconds,
    };
  }

  get size(): number {
    return this.buckets.size;
  }

  private pruneIfNeeded(nowMs: number): void {
    if (this.buckets.size < this.maxBuckets) {
      return;
    }
    for (const [key, state] of this.buckets) {
      if (nowMs - state.lastRefillMs >= this.staleTtlMs) {
        this.buckets.delete(key);
      } else {
        // Because consume() refreshes LRU order on every access, buckets are ordered by
        // ascending lastRefillMs; once the oldest entry is still warm, no later entry is stale.
        break;
      }
      if (this.buckets.size < this.maxBuckets) {
        return;
      }
    }
    // Evict oldest entries if all buckets are still warm.
    while (this.buckets.size >= this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }
}

export async function hashRateLimitKey(rawValue: string): Promise<string> {
  const maybeNodeHash = resolveNodeCreateHash();
  const createHashFn =
    typeof maybeNodeHash === "function" || maybeNodeHash === null
      ? maybeNodeHash
      : await maybeNodeHash;
  if (createHashFn !== null) {
    return createHashFn("sha256").update(rawValue, "utf8").digest("hex");
  }
  const bytes = TEXT_ENCODER.encode(rawValue);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hashBytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < hashBytes.length; i += 1) {
    hex += HEX_LUT[hashBytes[i] ?? 0];
  }
  return hex;
}

export function extractClientIp(request: Request): string {
  const cfConnectingIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp) {
    return cfConnectingIp;
  }
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const firstHop = forwardedFor.split(",")[0]?.trim();
    if (firstHop) {
      return firstHop;
    }
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) {
    return realIp;
  }
  return "unknown";
}
