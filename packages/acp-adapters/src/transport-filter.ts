import type { EngineId } from "@anyprojects/contracts";

export interface ExtNotification {
  readonly engine: EngineId;
  readonly method: string;
  readonly params: unknown;
}

export interface JsonRpcErrorReply {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
  };
}

export type FilteredLineResult =
  | { readonly kind: "empty" }
  | { readonly kind: "non_json"; readonly rawLine: string }
  | { readonly kind: "ext_notification"; readonly notification: ExtNotification }
  | {
      readonly kind: "ext_request";
      readonly method: string;
      readonly reply: JsonRpcErrorReply;
    }
  | { readonly kind: "acp_message"; readonly message: Record<string, unknown> };

const JSON_RPC_METHOD_NOT_FOUND = -32601;
const EMPTY_LINE_RESULT: FilteredLineResult = Object.freeze({ kind: "empty" });

/** Maximum buffered NDJSON line size before discarding until the next newline. */
export const DEFAULT_MAX_NDJSON_LINE_LENGTH = 16 * 1024 * 1024;
/** Maximum characters retained per non-JSON diagnostic entry in `DiagnosticRingBuffer`. */
export const DEFAULT_MAX_DIAGNOSTIC_ENTRY_CHARS = 4 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateDiagnosticEntry(entry: string, maxChars: number): string {
  if (entry.length <= maxChars) {
    return entry;
  }
  if (maxChars <= 0) {
    return "";
  }
  if (maxChars === 1) {
    return "…";
  }
  let cut = maxChars - 1;
  const lastCode = entry.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${entry.slice(0, cut)}…`;
}

/**
 * Classifies a single stdout line from an ACP subprocess before handing it to
 * strict ACP decoders:
 * 1. Strips non-JSON banners/log noise into diagnostics.
 * 2. Captures `_`-prefixed vendor notifications (even pre-initialize, e.g. Grok's `_x.ai/settings/update`).
 * 3. Immediately rejects unknown `_`-prefixed requests with `-32601` so the agent never hangs waiting.
 */
export function classifyAcpStdoutLine(engine: EngineId, line: string): FilteredLineResult {
  const len = line.length;
  if (len === 0) {
    return EMPTY_LINE_RESULT;
  }

  let parseInput = line;
  const firstCode = line.charCodeAt(0);
  const lastCode = line.charCodeAt(len - 1);
  if (firstCode !== 0x7b || lastCode !== 0x7d) {
    // Fast-scan leading and trailing JSON-safe ASCII whitespace without allocating a trimmed copy
    // on the normal JSON hot path; fall back to `.trim()` for ECMAScript whitespace (`\v`, `\f`,
    // `\u00A0`, BOM, etc.) that `JSON.parse` does not accept natively.
    let start = 0;
    let needsTrim = false;
    while (start < len) {
      const code = line.charCodeAt(start);
      if (code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a) {
        start += 1;
        continue;
      }
      if (code === 0x0b || code === 0x0c || code > 0x7f) {
        needsTrim = true;
      } else if (code !== 0x7b) {
        return { kind: "non_json", rawLine: line.trim() };
      }
      break;
    }
    if (start >= len) {
      return EMPTY_LINE_RESULT;
    }
    if (!needsTrim && lastCode !== 0x7d) {
      let end = len - 1;
      while (end >= start) {
        const code = line.charCodeAt(end);
        if (code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a) {
          end -= 1;
          continue;
        }
        if (code === 0x0b || code === 0x0c || code > 0x7f) {
          needsTrim = true;
        } else if (code !== 0x7d) {
          return { kind: "non_json", rawLine: line.trim() };
        }
        break;
      }
    }
    if (needsTrim) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        return EMPTY_LINE_RESULT;
      }
      if (trimmed.charCodeAt(0) !== 0x7b || trimmed.charCodeAt(trimmed.length - 1) !== 0x7d) {
        return { kind: "non_json", rawLine: trimmed };
      }
      parseInput = trimmed;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(parseInput);
  } catch {
    return { kind: "non_json", rawLine: line.trim() };
  }

  if (!isRecord(parsed)) {
    return { kind: "non_json", rawLine: line.trim() };
  }

  const method = parsed["method"];
  if (typeof method === "string" && method.charCodeAt(0) === 0x5f) {
    const rawId = parsed["id"];
    if (rawId !== undefined && Object.hasOwn(parsed, "id")) {
      const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
      return {
        kind: "ext_request",
        method,
        reply: {
          jsonrpc: "2.0",
          id,
          error: {
            code: JSON_RPC_METHOD_NOT_FOUND,
            message: `Unsupported vendor extension request: ${method}`,
          },
        },
      };
    }
    return {
      kind: "ext_notification",
      notification: {
        engine,
        method,
        params: parsed["params"],
      },
    };
  }

  return { kind: "acp_message", message: parsed };
}

export interface NdjsonLineSplitterOptions {
  /**
   * Maximum buffered line size (bytes on the `Buffer` path, UTF-16 code units on the `string`
   * path). Oversized lines are discarded until the next newline without retaining their payload.
   */
  readonly maxLineLength?: number;
  /** Invoked once per oversized line when its terminating newline arrives (or on `flush()`). */
  readonly onOversizedLine?: (observedLength: number) => void;
}

/**
 * High-throughput UTF-8-safe NDJSON line splitter operating directly on `Buffer` chunks
 * (or string fallback) without `node:readline` regex/TTY overhead or O(N^2) concatenation.
 *
 * UTF-8 guarantees that `0x0A` (`\n`) and `0x0D` (`\r`) never appear inside multi-byte
 * character sequences, so scanning raw bytes for `0x0A` is strictly safe across arbitrary
 * chunk boundaries.
 */
export class NdjsonLineSplitter {
  private pendingBuffers: Buffer[] = [];
  private pendingBufferBytes = 0;
  private pendingStrings: string[] = [];
  private pendingStringChars = 0;
  private discardingOversizedLine = false;
  private discardedLineLength = 0;
  private stopped = false;
  private readonly onLine: (line: string) => void;
  private readonly maxLineLength: number;
  private readonly onOversizedLine: ((observedLength: number) => void) | undefined;

  public constructor(onLine: (line: string) => void, options?: NdjsonLineSplitterOptions) {
    this.onLine = onLine;
    const rawMax = options?.maxLineLength;
    this.maxLineLength =
      rawMax !== undefined && Number.isFinite(rawMax)
        ? Math.max(1, Math.floor(rawMax))
        : DEFAULT_MAX_NDJSON_LINE_LENGTH;
    this.onOversizedLine = options?.onOversizedLine;
  }

  public push(chunk: Buffer | string): void {
    if (this.stopped) {
      return;
    }
    if (typeof chunk === "string") {
      this.pushString(chunk);
      return;
    }
    if (chunk.length === 0) {
      return;
    }
    if (this.pendingStrings.length > 0) {
      // Preserve ordering if caller mixed string and Buffer chunks without decoding huge Buffers.
      const combined =
        this.pendingStrings.length === 1
          ? (this.pendingStrings[0] ?? "")
          : this.pendingStrings.join("");
      this.pendingStrings = [];
      this.pendingStringChars = 0;
      if (combined.length > 0) {
        const prefixBuf = Buffer.from(combined, "utf8");
        if (prefixBuf.length > this.maxLineLength) {
          this.discardingOversizedLine = true;
          this.discardedLineLength = prefixBuf.length;
        } else {
          this.pendingBuffers.push(prefixBuf);
          this.pendingBufferBytes = prefixBuf.length;
        }
      }
    }
    this.pushBuffer(chunk);
  }

  public flush(): void {
    if (this.stopped) {
      return;
    }
    if (this.discardingOversizedLine) {
      const observed = this.discardedLineLength;
      this.discardingOversizedLine = false;
      this.discardedLineLength = 0;
      this.onOversizedLine?.(observed);
      return;
    }
    if (this.pendingBufferBytes > 0) {
      const combined =
        this.pendingBuffers.length === 1
          ? this.pendingBuffers[0]
          : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
      this.pendingBuffers = [];
      this.pendingBufferBytes = 0;
      if (combined && combined.length > 0) {
        const end = combined[combined.length - 1] === 0x0d ? combined.length - 1 : combined.length;
        this.onLine(combined.toString("utf8", 0, end));
      }
      return;
    }
    if (this.pendingStrings.length > 0) {
      const combined =
        this.pendingStrings.length === 1
          ? (this.pendingStrings[0] ?? "")
          : this.pendingStrings.join("");
      this.pendingStrings = [];
      this.pendingStringChars = 0;
      if (combined.length > 0) {
        const line =
          combined.charCodeAt(combined.length - 1) === 0x0d ? combined.slice(0, -1) : combined;
        this.onLine(line);
      }
    }
  }

  public stop(): void {
    this.stopped = true;
    this.pendingBuffers = [];
    this.pendingBufferBytes = 0;
    this.pendingStrings = [];
    this.pendingStringChars = 0;
    this.discardingOversizedLine = false;
    this.discardedLineLength = 0;
  }

  public reset(): void {
    this.stopped = false;
    this.pendingBuffers = [];
    this.pendingBufferBytes = 0;
    this.pendingStrings = [];
    this.pendingStringChars = 0;
    this.discardingOversizedLine = false;
    this.discardedLineLength = 0;
  }

  private pushBuffer(chunk: Buffer): void {
    let start = 0;
    const len = chunk.length;
    if (this.discardingOversizedLine) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        this.discardedLineLength += len;
        return;
      }
      const trailingCr = nl > start && chunk[nl - 1] === 0x0d ? 1 : 0;
      const observed = this.discardedLineLength + (nl - start) - trailingCr;
      this.discardingOversizedLine = false;
      this.discardedLineLength = 0;
      this.onOversizedLine?.(observed);
      if (this.stopped) {
        return;
      }
      start = nl + 1;
      if (start >= len) {
        return;
      }
    }

    let nl = chunk.indexOf(0x0a, start);
    while (nl !== -1) {
      if (this.pendingBufferBytes > 0) {
        const segLen = nl - start;
        let trailingCr = 0;
        if (segLen > 0) {
          if (chunk[nl - 1] === 0x0d) {
            trailingCr = 1;
          }
        } else {
          const lastPending = this.pendingBuffers[this.pendingBuffers.length - 1];
          if (
            lastPending &&
            lastPending.length > 0 &&
            lastPending[lastPending.length - 1] === 0x0d
          ) {
            trailingCr = 1;
          }
        }
        const totalLineLen = this.pendingBufferBytes + segLen - trailingCr;
        if (totalLineLen > this.maxLineLength) {
          this.pendingBuffers = [];
          this.pendingBufferBytes = 0;
          this.onOversizedLine?.(totalLineLen);
        } else {
          if (segLen > 0) {
            this.pendingBuffers.push(chunk.subarray(start, nl));
            this.pendingBufferBytes += segLen;
          }
          const combined =
            this.pendingBuffers.length === 1
              ? this.pendingBuffers[0]
              : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
          this.pendingBuffers = [];
          this.pendingBufferBytes = 0;
          if (combined) {
            const end =
              combined.length > 0 && combined[combined.length - 1] === 0x0d
                ? combined.length - 1
                : combined.length;
            this.onLine(combined.toString("utf8", 0, end));
          } else {
            this.onLine("");
          }
        }
      } else {
        const end = nl > start && chunk[nl - 1] === 0x0d ? nl - 1 : nl;
        const lineLen = end - start;
        if (lineLen > this.maxLineLength) {
          this.onOversizedLine?.(lineLen);
        } else {
          this.onLine(lineLen > 0 ? chunk.toString("utf8", start, end) : "");
        }
      }
      if (this.stopped) {
        return;
      }
      start = nl + 1;
      nl = start < len ? chunk.indexOf(0x0a, start) : -1;
    }
    if (start < len) {
      const tailLen = len - start;
      const combinedTailLen = this.pendingBufferBytes + tailLen;
      const endsWithCrAtBoundary =
        combinedTailLen === this.maxLineLength + 1 && chunk[len - 1] === 0x0d;
      if (combinedTailLen > this.maxLineLength && !endsWithCrAtBoundary) {
        this.discardedLineLength = combinedTailLen;
        this.pendingBuffers = [];
        this.pendingBufferBytes = 0;
        this.discardingOversizedLine = true;
        return;
      }
      // Copy small tails out of large slabs so idle partial lines never pin oversized buffers.
      const tail =
        start === 0
          ? chunk
          : tailLen * 4 < len
            ? Buffer.from(chunk.subarray(start))
            : chunk.subarray(start);
      this.pendingBuffers.push(tail);
      this.pendingBufferBytes += tailLen;
    }
  }

  private pushString(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    if (this.pendingBufferBytes > 0) {
      const combined =
        this.pendingBuffers.length === 1
          ? this.pendingBuffers[0]
          : Buffer.concat(this.pendingBuffers, this.pendingBufferBytes);
      this.pendingBuffers = [];
      this.pendingBufferBytes = 0;
      if (combined && combined.length > 0) {
        const decoded = combined.toString("utf8");
        this.pendingStrings.push(decoded);
        this.pendingStringChars += decoded.length;
      }
    }
    let start = 0;
    const len = chunk.length;
    if (this.discardingOversizedLine) {
      const nl = chunk.indexOf("\n", start);
      if (nl === -1) {
        this.discardedLineLength += len;
        return;
      }
      const trailingCr = nl > start && chunk.charCodeAt(nl - 1) === 0x0d ? 1 : 0;
      const observed = this.discardedLineLength + (nl - start) - trailingCr;
      this.discardingOversizedLine = false;
      this.discardedLineLength = 0;
      this.onOversizedLine?.(observed);
      if (this.stopped) {
        return;
      }
      start = nl + 1;
      if (start >= len) {
        return;
      }
    }

    let nl = chunk.indexOf("\n", start);
    while (nl !== -1) {
      if (this.pendingStrings.length > 0) {
        const segLen = nl - start;
        let trailingCr = 0;
        if (segLen > 0) {
          if (chunk.charCodeAt(nl - 1) === 0x0d) {
            trailingCr = 1;
          }
        } else {
          const lastPending = this.pendingStrings[this.pendingStrings.length - 1];
          if (
            lastPending &&
            lastPending.length > 0 &&
            lastPending.charCodeAt(lastPending.length - 1) === 0x0d
          ) {
            trailingCr = 1;
          }
        }
        const totalLineLen = this.pendingStringChars + segLen - trailingCr;
        if (totalLineLen > this.maxLineLength) {
          this.pendingStrings = [];
          this.pendingStringChars = 0;
          this.onOversizedLine?.(totalLineLen);
        } else {
          if (segLen > 0) {
            this.pendingStrings.push(chunk.slice(start, nl));
          }
          const combined =
            this.pendingStrings.length === 1
              ? (this.pendingStrings[0] ?? "")
              : this.pendingStrings.join("");
          this.pendingStrings = [];
          this.pendingStringChars = 0;
          const line =
            combined.length > 0 && combined.charCodeAt(combined.length - 1) === 0x0d
              ? combined.slice(0, -1)
              : combined;
          this.onLine(line);
        }
      } else {
        const end = nl > start && chunk.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
        const lineLen = end - start;
        if (lineLen > this.maxLineLength) {
          this.onOversizedLine?.(lineLen);
        } else {
          this.onLine(lineLen > 0 ? chunk.slice(start, end) : "");
        }
      }
      if (this.stopped) {
        return;
      }
      start = nl + 1;
      nl = start < len ? chunk.indexOf("\n", start) : -1;
    }
    if (start < len) {
      const tailLen = len - start;
      const combinedTailLen = this.pendingStringChars + tailLen;
      const endsWithCrAtBoundary =
        combinedTailLen === this.maxLineLength + 1 && chunk.charCodeAt(len - 1) === 0x0d;
      if (combinedTailLen > this.maxLineLength && !endsWithCrAtBoundary) {
        this.discardedLineLength = combinedTailLen;
        this.pendingStrings = [];
        this.pendingStringChars = 0;
        this.discardingOversizedLine = true;
        return;
      }
      this.pendingStrings.push(start === 0 ? chunk : chunk.slice(start));
      this.pendingStringChars += tailLen;
    }
  }
}

export function attachNdjsonLineSplitter(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  options?: NdjsonLineSplitterOptions,
): () => void {
  const splitter = new NdjsonLineSplitter(onLine, options);
  let detached = false;

  const handleData = (chunk: Buffer | string): void => {
    if (!detached) {
      splitter.push(chunk);
    }
  };
  const handleEnd = (): void => {
    if (!detached) {
      splitter.flush();
    }
  };

  stream.on("data", handleData);
  stream.on("end", handleEnd);

  return () => {
    if (detached) {
      return;
    }
    detached = true;
    stream.off("data", handleData);
    stream.off("end", handleEnd);
    splitter.stop();
  };
}

export class DiagnosticRingBuffer {
  private readonly buffer: string[];
  private readonly capacity: number;
  private readonly maxEntryChars: number;
  private head = 0;
  private count = 0;

  public constructor(capacity = 64, maxEntryChars = DEFAULT_MAX_DIAGNOSTIC_ENTRY_CHARS) {
    this.capacity = Math.max(0, Math.floor(capacity));
    this.maxEntryChars = Number.isFinite(maxEntryChars)
      ? Math.max(0, Math.floor(maxEntryChars))
      : DEFAULT_MAX_DIAGNOSTIC_ENTRY_CHARS;
    this.buffer = new Array<string>(this.capacity);
  }

  public push(entry: string): void {
    if (this.capacity === 0) {
      return;
    }
    const stored = truncateDiagnosticEntry(entry, this.maxEntryChars);
    if (this.count < this.capacity) {
      this.buffer[(this.head + this.count) % this.capacity] = stored;
      this.count += 1;
    } else {
      this.buffer[this.head] = stored;
      this.head = (this.head + 1) % this.capacity;
    }
  }

  public entries(): readonly string[] {
    if (this.count === 0) {
      return [];
    }
    const result = new Array<string>(this.count);
    for (let i = 0; i < this.count; i += 1) {
      result[i] = this.buffer[(this.head + i) % this.capacity] as string;
    }
    return result;
  }
}
