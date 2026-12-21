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

export const MAX_DIRECT_FILE_PREVIEW_BYTES = 96 * 1024;

export interface DirectFilePreviewContent {
  readonly path: string;
  readonly relativePath: string;
  readonly text: string;
  readonly startLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly modifiedAt: number;
}

export type FilePreviewUnavailableReason =
  | "not_found"
  | "forbidden"
  | "protected"
  | "binary_or_large";

export type FilePreviewAction =
  | {
      readonly kind: "open";
      readonly projectId: string;
      readonly path: string;
      readonly line?: number;
      readonly endLine?: number;
    }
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
  | { readonly kind: "direct"; readonly file: DirectFilePreviewContent }
  | { readonly kind: "unavailable"; readonly reason?: FilePreviewUnavailableReason }
  | { readonly kind: "limit" };

const isId = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 128;

const isLine = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isPath = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096;

export function isFilePreviewAction(value: unknown): value is FilePreviewAction {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  const data = value as Record<string, unknown>;
  switch (data.kind) {
    case "open":
      return (
        isId(data.projectId) &&
        isPath(data.path) &&
        (data.line === undefined || isLine(data.line)) &&
        (data.endLine === undefined || isLine(data.endLine))
      );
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
    case "direct": {
      if (typeof data.file !== "object" || data.file === null) return false;
      const f = data.file as Record<string, unknown>;
      return (
        isPath(f.path) &&
        f.path.startsWith("/") &&
        isPath(f.relativePath) &&
        !f.relativePath.startsWith("/") &&
        typeof f.text === "string" &&
        f.text.length <= MAX_DIRECT_FILE_PREVIEW_BYTES &&
        isLine(f.startLine) &&
        isLine(f.totalLines) &&
        f.startLine <= f.totalLines &&
        typeof f.truncated === "boolean" &&
        typeof f.modifiedAt === "number" &&
        Number.isFinite(f.modifiedAt)
      );
    }
    case "unavailable":
      return (
        data.reason === undefined ||
        data.reason === "not_found" ||
        data.reason === "forbidden" ||
        data.reason === "protected" ||
        data.reason === "binary_or_large"
      );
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
