export const HTML_ARTIFACT_MAX_BYTES = 256 * 1024;
export const HTML_ARTIFACT_MAX_PER_TURN = 4;
export const HTML_ARTIFACT_MAX_BYTES_PER_THREAD = 20 * 1024 * 1024;
export const HTML_ARTIFACT_MAX_TITLE_CHARS = 160;
export const HTML_ARTIFACT_MAX_CONCURRENT_FRAMES = 2;
export const HTML_ARTIFACT_MIN_HEIGHT_PX = 120;
export const HTML_ARTIFACT_MAX_HEIGHT_PX = 640;
export const HTML_ARTIFACT_RESIZE_MAX_PER_SEC = 4;

export type HtmlArtifactKind = "html" | "interactive";

export interface HtmlArtifactMetadata {
  readonly kind: HtmlArtifactKind;
  readonly surfaceId?: string;
  readonly revision?: number;
  readonly submittedRevision?: number;
  readonly id: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly ordinal: number;
  readonly title: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly createdAt: number;
  readonly untrusted: boolean;
}

// v18 のイベント、履歴、旧ホストからの同期も読み込めるようにする。
export interface HtmlArtifactSummary extends Omit<HtmlArtifactMetadata, "kind"> {
  readonly kind: HtmlArtifactKind | "htmlArtifact";
}

export function normalizeHtmlArtifactTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  const title = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim()
    .normalize("NFC");
  return title.length <= HTML_ARTIFACT_MAX_TITLE_CHARS * 2 &&
    Array.from(title).length <= HTML_ARTIFACT_MAX_TITLE_CHARS
    ? title
    : "";
}
