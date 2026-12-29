export type PromptAttachmentKind = "image" | "file";
export type PromptAttachmentVerifiedMediaKind = "audio" | "video";
export interface PromptAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly kind: PromptAttachmentKind;
  readonly verifiedMediaKind?: PromptAttachmentVerifiedMediaKind | undefined;
  readonly width?: number | null;
  readonly height?: number | null;
}
export const MAX_IMAGE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const MAX_FILE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_PROMPT = 10;
export const MAX_PROMPT_ATTACHMENTS_TOTAL_BYTES = 50 * 1024 * 1024;

export function sanitizeAttachmentName(name: string) {
  const cleaned = name
    .normalize("NFC")
    .replace(/[\\/:"<>|?*]/gu, "_")
    .replace(/\p{C}/gu, "")
    .replace(/\.{2,}/gu, "")
    .trim()
    .replace(/^[. ]+|[. ]+$/gu, "");
  const chars = Array.from(cleaned);
  if (chars.length <= 60) return cleaned || "attachment";
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0) {
    const ext = cleaned.slice(dot);
    const extChars = Array.from(ext);
    if (extChars.length >= 2 && extChars.length <= 12 && /^\.[a-z0-9]+$/i.test(ext)) {
      const stem = Array.from(cleaned.slice(0, dot))
        .slice(0, 60 - extChars.length)
        .join("")
        .replace(/[. ]+$/gu, "");
      if (stem) return `${stem}${ext}`;
    }
  }
  return (
    chars
      .slice(0, 60)
      .join("")
      .replace(/^[. ]+|[. ]+$/gu, "") || "attachment"
  );
}
export function isAttachmentImage(mime: string) {
  return ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"].includes(mime);
}
export function validateAttachments(
  items: readonly Pick<PromptAttachment, "byteLength" | "mimeType">[],
) {
  if (!Array.isArray(items) || items.length > MAX_ATTACHMENTS_PER_PROMPT)
    throw new Error("添付は10件までです");
  let total = 0;
  for (const item of items) {
    const image = isAttachmentImage(item.mimeType);
    if (
      !Number.isSafeInteger(item.byteLength) ||
      item.byteLength < 0 ||
      item.byteLength > (image ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES)
    )
      throw new Error("画像は15 MB、ファイルは20 MBまでです");
    total += item.byteLength;
  }
  if (total > MAX_PROMPT_ATTACHMENTS_TOTAL_BYTES) throw new Error("添付の合計は50 MBまでです");
}
export interface AttachmentRequest {
  readonly t: "attachment";
  readonly requestId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly op: "begin" | "chunk" | "finish" | "read";
  readonly id: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly offset?: number;
  readonly data?: string;
}
export interface AttachmentReply {
  readonly t: "attachment.result";
  readonly requestId: string;
  readonly error?: string;
  readonly item?: PromptAttachment;
  readonly data?: string;
}
