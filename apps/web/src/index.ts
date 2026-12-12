import type { MessageItem } from "@anyprojects/contracts";

export type StreamApplyResult =
  | { readonly action: "noop" }
  | { readonly action: "append"; readonly suffix: string }
  | { readonly action: "resubscribe" };

/**
 * Idempotent UTF-16 offset stream merger (Invariant I4/I5).
 * Prevents duplicate rendering or flicker when frames overlap or arrive after completion.
 */
export function computeStreamAppend(
  current: MessageItem | undefined,
  off: number,
  chunkText: string,
): StreamApplyResult {
  if (!current || current.status !== "streaming") {
    return { action: "noop" };
  }
  const have = current.text.length;
  if (off > have) {
    return { action: "resubscribe" };
  }
  const suffix = chunkText.slice(have - off);
  if (suffix.length === 0) {
    return { action: "noop" };
  }
  return { action: "append", suffix };
}
