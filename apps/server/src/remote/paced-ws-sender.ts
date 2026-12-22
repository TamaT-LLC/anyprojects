import { WebSocket } from "ws";

export const DEFAULT_WS_FRAGMENT_BYTES = 128 * 1024;

interface QueuedWsMessage {
  readonly buf: Buffer;
  offset: number;
  readonly binary: boolean;
}

export interface PacedProgressSocket {
  readonly pacedFlushedBytes?: number;
  setOnPacedProgress?: (listener: (() => void) | null) => void;
}

function sliceUtf8Boundary(buf: Buffer, offset: number, maxBytes: number): Buffer {
  const remaining = buf.byteLength - offset;
  if (remaining <= maxBytes) {
    return offset === 0 ? buf : buf.subarray(offset);
  }
  let end = offset + maxBytes;
  // Never split a multi-byte UTF-8 sequence (continuation bytes have top bits 10xxxxxx).
  while (end > offset && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end === offset) {
    end = offset + maxBytes;
  }
  return buf.subarray(offset, end);
}

/**
 * Serializes and paces large WebSocket frames as RFC 6455 fragments (`fin: false` ... `fin: true`),
 * waiting for each fragment's socket write callback before sending the next fragment.
 *
 * This prevents a single multi-MB `ws.send()` write from keeping `ws.bufferedAmount` completely
 * flat until the entire payload finishes draining, keeps at most ~1 fragment on the TCP socket so
 * control frames (`ping`/`close`) are not head-of-line blocked, and tracks monotonic `flushedBytes`
 * for accurate stall detection.
 */
export class PacedWebSocketSender {
  private readonly ws: WebSocket;
  private readonly fragmentBytes: number;
  private readonly queue: QueuedWsMessage[] = [];
  private queuedBytes = 0;
  private _flushedBytes = 0;
  private inFlight = false;
  private pumping = false;
  private _midFragment = false;
  private closed = false;
  private onProgressListener: (() => void) | null = null;

  constructor(
    ws: WebSocket,
    options?: {
      readonly fragmentBytes?: number;
      readonly onProgress?: (() => void) | null;
    },
  ) {
    this.ws = ws;
    this.fragmentBytes = Math.max(1024, options?.fragmentBytes ?? DEFAULT_WS_FRAGMENT_BYTES);
    this.onProgressListener = options?.onProgress ?? null;
  }

  setOnProgress(listener: (() => void) | null): void {
    this.onProgressListener = listener;
  }

  get bufferedAmount(): number {
    const socketBuffered = typeof this.ws.bufferedAmount === "number" ? this.ws.bufferedAmount : 0;
    return socketBuffered + this.queuedBytes;
  }

  get flushedBytes(): number {
    return this._flushedBytes;
  }

  get isMidFragment(): boolean {
    return this._midFragment;
  }

  get hasQueuedMessages(): boolean {
    return this.queue.length > 0;
  }

  send(data: string | Buffer | Uint8Array): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const binary = typeof data !== "string";
    const byteLength = binary ? data.byteLength : Buffer.byteLength(data, "utf8");

    if (
      !this.inFlight &&
      this.queue.length === 0 &&
      byteLength <= this.fragmentBytes &&
      this.ws.bufferedAmount < this.fragmentBytes
    ) {
      try {
        this.ws.send(data, (err) => {
          if (err || this.closed) {
            return;
          }
          if (byteLength > 0) {
            this._flushedBytes += byteLength;
            this.onProgressListener?.();
          }
        });
      } catch {
        this.clear();
      }
      return;
    }

    const buf =
      typeof data === "string"
        ? Buffer.from(data, "utf8")
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    this.queue.push({ buf, offset: 0, binary });
    this.queuedBytes += buf.byteLength;
    this.pump();
  }

  clear(): void {
    this.closed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.inFlight = false;
    this.onProgressListener = null;
  }

  private pump(): void {
    if (this.pumping || this.inFlight) {
      return;
    }
    this.pumping = true;
    try {
      while (!this.inFlight && !this.closed && this.queue.length > 0) {
        if (this.ws.readyState !== WebSocket.OPEN) {
          this.clear();
          return;
        }
        const head = this.queue[0];
        if (!head) {
          return;
        }
        const remaining = head.buf.byteLength - head.offset;
        const chunk =
          remaining <= this.fragmentBytes
            ? head.offset === 0
              ? head.buf
              : head.buf.subarray(head.offset)
            : head.binary
              ? head.buf.subarray(head.offset, head.offset + this.fragmentBytes)
              : sliceUtf8Boundary(head.buf, head.offset, this.fragmentBytes);
        const chunkBytes = chunk.byteLength;
        head.offset += chunkBytes;
        this.queuedBytes = Math.max(0, this.queuedBytes - chunkBytes);
        const fin = head.offset >= head.buf.byteLength;
        if (fin) {
          this.queue.shift();
        }
        this._midFragment = !fin;

        let completedSync = false;
        let finished = false;
        this.inFlight = true;
        try {
          this.ws.send(chunk, { binary: head.binary, fin }, (err) => {
            if (finished) {
              return;
            }
            finished = true;
            this.inFlight = false;
            if (err || this.closed) {
              this.clear();
              return;
            }
            if (chunkBytes > 0) {
              this._flushedBytes += chunkBytes;
              this.onProgressListener?.();
            }
            if (this.pumping) {
              completedSync = true;
            } else {
              this.pump();
            }
          });
        } catch {
          this.inFlight = false;
          this.clear();
          return;
        }
        if (!completedSync) {
          return;
        }
      }
    } finally {
      this.pumping = false;
    }
  }
}
