import type { TrustLevel } from "./domain.js";

/**
 * Phase 9 Media Artifact Plane contracts (docs/01 §3.6, docs/02 §7, docs/04 §1.2, docs/05 §1.2).
 *
 * Strictly browser-pure: zero `node:*` imports, zero `Buffer`, zero DOM globals, and zero
 * module-evaluation side effects so browser and mobile bundles remain isomorphic.
 */

export const MAX_IMAGE_ARTIFACT_BYTES = 15 * 1024 * 1024;
export const MAX_AUDIO_ARTIFACT_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_ARTIFACT_BYTES = 100 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 64_000_000;
export const MAX_ARTIFACTS_PER_SOURCE = 20;
export const MAX_SOURCE_TOTAL_ARTIFACT_BYTES = 250 * 1024 * 1024;
export const DEFAULT_MEDIA_CAS_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;
export const MIN_MEDIA_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024;
export const MEDIA_TICKET_TTL_MS = 5 * 60 * 1_000;
export const MAX_E2EE_MEDIA_CHUNK_BYTES = 32 * 1024;
export const MAX_MOBILE_VIDEO_BYTES = 48 * 1024 * 1024;
export const MAX_MOBILE_IMAGE_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE = 50;

export const DEFAULT_VERIFICATION_ARTIFACT_GLOBS: readonly string[] = Object.freeze([
  "test-results/**/*.{png,jpg,jpeg,webp,gif,avif,mp4,webm,mov}",
  "playwright-report/data/**/*.{png,jpg,jpeg,webp,mp4,webm}",
  "artifacts/**/*.{png,jpg,jpeg,webp,mp4,webm}",
] as const);

export type MediaKind = "image" | "video" | "audio";

export type MediaAvailability = "available" | "evicted";

export type MediaDeliveryMode = "direct_http" | "e2ee_chunk";

export type DeliveryTransport = "local" | "direct_remote" | "e2ee";

/**
 * Allowed v1 media MIME types. Explicitly excludes `image/svg+xml` because HTTP CSP
 * does not govern `blob:` URL rendering for inline SVG documents.
 */
export const ALLOWED_MEDIA_MIME_TYPES: readonly string[] = Object.freeze([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/mp4",
  "audio/flac",
  "audio/aac",
  "audio/aiff",
  "audio/webm",
] as const);

const MEDIA_MIME_TO_KIND: Readonly<Record<string, MediaKind>> = Object.freeze({
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "image/avif": "image",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "audio/mpeg": "audio",
  "audio/wav": "audio",
  "audio/ogg": "audio",
  "audio/mp4": "audio",
  "audio/flac": "audio",
  "audio/aac": "audio",
  "audio/aiff": "audio",
  "audio/webm": "audio",
});

/** Classifies an allowed v1 media MIME type into its `MediaKind`, or `null` if disallowed. */
export function classifyMediaMimeType(mime: string): MediaKind | null {
  const normalized = (mime.split(";")[0] ?? "").trim().toLowerCase();
  if (!normalized || !Object.hasOwn(MEDIA_MIME_TO_KIND, normalized)) {
    return null;
  }
  return MEDIA_MIME_TO_KIND[normalized] ?? null;
}

/** Returns the per-artifact byte ceiling for the given `MediaKind`. */
export function maxBytesForMediaKind(kind: MediaKind): number {
  switch (kind) {
    case "image":
      return MAX_IMAGE_ARTIFACT_BYTES;
    case "audio":
      return MAX_AUDIO_ARTIFACT_BYTES;
    case "video":
      return MAX_VIDEO_ARTIFACT_BYTES;
  }
}

export type MediaSourceRef =
  | { readonly kind: "turn"; readonly turnId: string }
  | { readonly kind: "repository_verification"; readonly runId: string }
  | { readonly kind: "workspace_verification"; readonly runId: string };

export interface MediaArtifact {
  readonly id: string;
  readonly projectId: string | null;
  readonly repoId: string | null;
  readonly threadId: string;
  readonly source: MediaSourceRef;
  readonly commandId?: string | null;
  readonly kind: MediaKind;
  readonly relativePath: string;
  readonly label?: string | null;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly durationMs?: number | null;
  readonly trustLevel: TrustLevel;
  readonly availability: MediaAvailability;
  readonly createdAt: number;
}

export type MediaTicketTarget =
  | {
      readonly kind: "project_file";
      readonly projectId: string;
      readonly path: string;
      readonly preferMp4?: boolean;
    }
  | { readonly kind: "artifact"; readonly artifactId: string; readonly preferMp4?: boolean }
  | {
      readonly kind: "diff_blob";
      readonly threadId: string;
      readonly repoId?: string | null;
      readonly blobOid: string;
      readonly path?: string;
    };

export type MediaErrorCode =
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "EVICTED"
  | "HIDDEN"
  | "INVALID_REQUEST"
  | "RANGE_NOT_SATISFIABLE"
  | "TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "TRANSFER_BUSY"
  | "TRANSCODE_UNAVAILABLE"
  | "INTERNAL";

/**
 * Pure INV-MED-003 guard: `untrusted` artifacts must never auto-load or prefetch before
 * explicit user reveal (`revealedIds`), and evicted artifacts can never load.
 */
export function canAutoLoadMediaArtifact(
  artifact: Pick<MediaArtifact, "trustLevel" | "availability">,
  revealedIds?: ReadonlySet<string>,
  artifactId?: string,
): boolean {
  if (artifact.availability !== "available") {
    return false;
  }
  if (artifact.trustLevel === "trusted") {
    return true;
  }
  const resolvedId =
    artifactId ??
    ("id" in artifact && typeof (artifact as { id?: unknown }).id === "string"
      ? (artifact as { id: string }).id
      : undefined);
  return resolvedId !== undefined && (revealedIds?.has(resolvedId) ?? false);
}
