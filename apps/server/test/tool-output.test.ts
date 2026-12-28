import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { boundedToolOutput } from "../src/runtime/tool-output.js";

it.each(['"\\\n\u0000', "😀", '日本語😀"'])("出力の両端を文字境界で残す %j", (unit) => {
  const input = "a" + unit.repeat(140000) + "end";
  const data = boundedToolOutput(input);
  expect(Buffer.byteLength(data)).toBeLessThanOrEqual(262144);
  const value = JSON.parse(data);
  expect(value).toMatchObject({
    _truncated: true,
    originalBytes: Buffer.byteLength(input),
    originalSha256: createHash("sha256").update(input).digest("hex"),
  });
  expect(value.head.length).toBeGreaterThan(1000);
  expect(value.tail.length).toBeGreaterThan(1000);
  expect(input.startsWith(value.head) && input.endsWith(value.tail)).toBe(true);
  for (const part of [value.head, value.tail]) expect(Buffer.from(part).toString()).toBe(part);
});
