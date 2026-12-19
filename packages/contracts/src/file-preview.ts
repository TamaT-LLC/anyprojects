export const MAX_SHARED_FILE_BYTES = 12 * 1024;
export const SHARED_FILE_GRACE_MS = 30_000;
export const SHARED_FILE_LEASE_MS = 5 * 60_000;
export const SHARED_FILE_SHARE_MS = 60 * 60_000;

export interface SharedFileMetadata {
  readonly id: string;
  readonly projectId: string;
  readonly path: string;
  readonly deviceId?: string;
  readonly expiresAt: number;
  readonly createdAt: number;
}

export interface SharedFileContent {
  readonly id: string;
  readonly text: string;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly ttlMs: number;
}

export type FilePreviewAction =
  | { readonly kind: "list"; readonly projectId: string }
  | { readonly kind: "read"; readonly id: string }
  | {
      readonly kind: "share";
      readonly projectId: string;
      readonly path: string;
      readonly deviceId: string;
      readonly text: string;
    }
  | { readonly kind: "revoke"; readonly id: string };

export type FilePreviewResult =
  | { readonly kind: "list"; readonly files: readonly SharedFileMetadata[] }
  | { readonly kind: "read"; readonly file: SharedFileContent }
  | { readonly kind: "share"; readonly file: SharedFileMetadata }
  | { readonly kind: "revoked" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "limit" };

const isId = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 128;

export function isFilePreviewAction(value: unknown): value is FilePreviewAction {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  const data = value as Record<string, unknown>;
  switch (data.kind) {
    case "share":
      return (
        isId(data.projectId) &&
        isId(data.deviceId) &&
        typeof data.path === "string" &&
        data.path.length <= 4096 &&
        typeof data.text === "string" &&
        data.text.length <= MAX_SHARED_FILE_BYTES
      );
    case "list":
      return isId(data.projectId);
    case "read":
    case "revoke":
      return isId(data.id);
    default:
      return false;
  }
}

function isSharedFileMetadata(value: unknown): value is SharedFileMetadata {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  return (
    isId(data.id) &&
    isId(data.projectId) &&
    typeof data.path === "string" &&
    data.path.length > 0 &&
    data.path.length <= 4096 &&
    (data.deviceId === undefined || isId(data.deviceId)) &&
    typeof data.expiresAt === "number" &&
    Number.isFinite(data.expiresAt) &&
    typeof data.createdAt === "number" &&
    Number.isFinite(data.createdAt)
  );
}

export function isFilePreviewResult(value: unknown): value is FilePreviewResult {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  switch (data.kind) {
    case "unavailable":
    case "limit":
    case "revoked":
      return true;
    case "list":
      return (
        Array.isArray(data.files) &&
        data.files.length <= 64 &&
        data.files.every(isSharedFileMetadata)
      );
    case "share":
      return isSharedFileMetadata(data.file);
    case "read": {
      if (typeof data.file !== "object" || data.file === null) return false;
      const f = data.file as Record<string, unknown>;
      return (
        isId(f.id) &&
        typeof f.text === "string" &&
        f.text.length <= MAX_SHARED_FILE_BYTES &&
        typeof f.expiresAt === "number" &&
        Number.isFinite(f.expiresAt) &&
        typeof f.createdAt === "number" &&
        Number.isFinite(f.createdAt) &&
        typeof f.ttlMs === "number" &&
        Number.isFinite(f.ttlMs) &&
        f.ttlMs > 0 &&
        f.ttlMs <= SHARED_FILE_LEASE_MS
      );
    }
    default:
      return false;
  }
}
