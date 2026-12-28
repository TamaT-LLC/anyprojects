import { createHash } from "node:crypto";

const limit = 262_144;

export function boundedToolOutput(serialized: string): string {
  const originalBytes = Buffer.byteLength(serialized);
  if (originalBytes <= limit) return serialized;
  const metadata = {
    _truncated: true,
    originalBytes,
    originalSha256: createHash("sha256").update(serialized).digest("hex"),
  };
  // 両端の候補だけを正規化し、エスケープ後の実サイズで二分探索する。
  const prefix = Buffer.from(serialized.slice(0, limit / 2)).toString();
  const suffix = Buffer.from(serialized.slice(-limit / 2)).toString();
  let low = 0;
  let high = limit / 2 - 1;
  let result = "";
  while (low <= high) {
    const n = Math.floor((low + high) / 2);
    const head = prefix.slice(0, /[\uD800-\uDBFF]/.test(prefix.charAt(n - 1)) ? n - 1 : n);
    const start = suffix.length - n;
    const tail = suffix.slice(/[\uDC00-\uDFFF]/.test(suffix.charAt(start)) ? start + 1 : start);
    const json = JSON.stringify({ ...metadata, head, tail });
    if (Buffer.byteLength(json) <= limit) {
      result = json;
      low = n + 1;
    } else high = n - 1;
  }
  return result;
}
