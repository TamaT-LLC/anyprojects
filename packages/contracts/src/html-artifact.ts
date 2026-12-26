import type { TimelineItem } from "./domain.js";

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

// 呼び出し側でスレッドごとに分け、送信済みの最新版も比較してから絞り込む。
export function pendingInteractiveSurfaces(
  items: Iterable<TimelineItem | undefined>,
): HtmlArtifactSummary[] {
  const latest = new Map<string, HtmlArtifactSummary>();
  for (const surface of items) {
    if (surface?.kind !== "interactive") continue;
    if (
      surface.surfaceId &&
      surface.revision &&
      surface.revision >= (latest.get(surface.surfaceId)?.revision ?? 0)
    )
      latest.set(surface.surfaceId, surface);
  }
  return [...latest.values()].filter(
    (item) => (item.submittedRevision ?? 0) < (item.revision ?? 0),
  );
}
