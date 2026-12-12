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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Classifies a single stdout line from an ACP subprocess before handing it to
 * strict ACP decoders:
 * 1. Strips non-JSON banners/log noise into diagnostics.
 * 2. Captures `_`-prefixed vendor notifications (even pre-initialize, e.g. Grok's `_x.ai/settings/update`).
 * 3. Immediately rejects unknown `_`-prefixed requests with `-32601` so the agent never hangs waiting.
 */
export function classifyAcpStdoutLine(
  engine: EngineId,
  line: string,
): FilteredLineResult {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { kind: "empty" };
  }
  if (!trimmed.startsWith("{")) {
    return { kind: "non_json", rawLine: trimmed };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "non_json", rawLine: trimmed };
  }

  if (!isRecord(parsed)) {
    return { kind: "non_json", rawLine: trimmed };
  }

  const method = parsed["method"];
  const hasId = Object.prototype.hasOwnProperty.call(parsed, "id") && parsed["id"] !== undefined;

  if (typeof method === "string" && method.startsWith("_")) {
    if (hasId) {
      const rawId = parsed["id"];
      const id =
        typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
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

export class DiagnosticRingBuffer {
  private readonly buffer: string[] = [];
  private readonly capacity: number;

  public constructor(capacity = 64) {
    this.capacity = capacity;
  }

  public push(entry: string): void {
    if (this.buffer.length >= this.capacity) {
      this.buffer.shift();
    }
    this.buffer.push(entry);
  }

  public entries(): readonly string[] {
    return [...this.buffer];
  }
}
