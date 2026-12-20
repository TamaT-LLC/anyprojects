import { expect, it } from "vitest";
import { isAttachmentImage, sanitizeAttachmentName, validateAttachments } from "./attachments.js";

it("添付名と形式を制限する", () => {
  expect(sanitizeAttachmentName("../a\\b\0\n..")).toBe("_a_b");
  expect(sanitizeAttachmentName("あ".repeat(500))).toHaveLength(60);
  expect(isAttachmentImage("image/svg+xml")).toBe(false);
  expect(isAttachmentImage("image/avif")).toBe(true);
});
it("件数、種類別サイズ、合計を制限する", () => {
  const file = { mimeType: "text/plain", byteLength: 20 * 1024 * 1024 };
  validateAttachments([file, file]);
  expect(() => validateAttachments([file, file, file])).toThrow();
  expect(() => validateAttachments([{ ...file, mimeType: "image/png" }])).toThrow();
  expect(() => validateAttachments(Array(11).fill({ ...file, byteLength: 1 }))).toThrow();
});
