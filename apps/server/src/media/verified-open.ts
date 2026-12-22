import { createHash } from "node:crypto";
import { type BigIntStats, constants, type Dirent, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  isUnsafeWindowsPath,
  MAX_VIDEO_ARTIFACT_BYTES,
  type MediaKind,
  normalizeDrivePath,
} from "@anyprojects/contracts";
import { ulid } from "ulid";
import { isControlKeyName, SECRET_PATH_DENIAL } from "../security/secret-paths.js";
import { detectVerifiedMediaMime, extractImageDimensionsFromHandle } from "./magic-mime.js";
import {
  checkWindowsParents,
  previewOpenFlags,
  protectedSegment,
  samePreviewFile,
} from "./preview-path.js";

export const DEFAULT_TRAVERSAL_MAX_DEPTH = 8;
export const DEFAULT_TRAVERSAL_MAX_ENTRIES = 2000;
export const DEFAULT_TRAVERSAL_TIMEOUT_MS = 5000;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DISALLOWED_PATH_CHARS_RE = /[\\?#:]/;

export type OpenVerifiedRejectionReason =
  | "invalid_root"
  | "invalid_path"
  | "not_found"
  | "symlink"
  | "not_regular_file"
  | "hardlink"
  | "empty"
  | "too_large"
  | "toctou"
  | "unreadable";

export type OpenVerifiedFileResult =
  | {
      readonly ok: true;
      readonly handle: FileHandle;
      readonly stat: Stats;
      readonly realRoot: string;
      readonly absolutePath: string;
      readonly relativePath: string;
    }
  | {
      readonly ok: false;
      readonly reason: OpenVerifiedRejectionReason;
      readonly message: string;
    };

export interface TraverseDirectoryOptions {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly timeoutMs?: number;
  readonly excludeDirNames?: ReadonlySet<string>;
  readonly excludeHiddenDirs?: boolean;
  /** When true, marks the result `truncated: true` if any directory is skipped due to `maxDepth`. */
  readonly truncateOnMaxDepth?: boolean;
}

export interface TraversedFileEntry {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly size: number;
}

export interface TraverseDirectoryResult {
  readonly realRoot: string;
  readonly files: readonly TraversedFileEntry[];
  readonly warnings: readonly string[];
  readonly truncated: boolean;
}

export type IngestVerifiedMediaResult =
  | {
      readonly ok: true;
      readonly stagingPath: string;
      readonly sha256: string;
      readonly mimeType: string;
      readonly kind: MediaKind;
      readonly byteLength: number;
      readonly width: number | null;
      readonly height: number | null;
      readonly relativePath: string;
    }
  | {
      readonly ok: false;
      readonly errorCode:
        | "INVALID_REQUEST"
        | "NOT_FOUND"
        | "FORBIDDEN"
        | "TOO_LARGE"
        | "UNSUPPORTED_MEDIA_TYPE"
        | "INTERNAL";
      readonly message: string;
      readonly unchanged?: boolean;
    };

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 32) {
      return true;
    }
  }
  return false;
}

export function isPathStrictlyInside(candidate: string, parentDir: string): boolean {
  const rel = relative(parentDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Validates and normalizes a workspace-relative path, rejecting traversal, backslashes, and control chars. */
export function normalizeVerifiedRelativePath(rawPath: string): string | null {
  const trimmed = rawPath.replace(/^(?:\.\/)+/, "");
  if (
    trimmed.length === 0 ||
    trimmed.length > 1024 ||
    isUnsafeWindowsPath(trimmed) ||
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    DISALLOWED_PATH_CHARS_RE.test(trimmed) ||
    hasControlChar(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (
    segments.some(
      (seg) =>
        isControlKeyName(seg) ||
        seg.length === 0 ||
        seg === "." ||
        seg === ".." ||
        seg.includes("\0"),
    )
  ) {
    return null;
  }
  return segments.join("/");
}

/**
 * Resolves `rootDir` to a canonical directory path, verifying it is a real directory
 * (never a symlink itself when `rejectSymlinkRoot` is true).
 */
export async function resolveCanonicalRoot(
  rootDir: string,
  options?: { readonly rejectSymlinkRoot?: boolean },
): Promise<string | null> {
  try {
    if (isUnsafeWindowsPath(rootDir)) return null;
    const abs = resolve(rootDir);
    await checkWindowsParents(abs);
    if (options?.rejectSymlinkRoot || process.platform === "win32") {
      const lst = await lstat(abs);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return null;
      }
    }
    const real = await realpath(abs);
    if (isUnsafeWindowsPath(real)) return null;
    const st = await lstat(real);
    return st.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Opens a single file under canonical `rootDir` with full TOCTOU / symlink / hardlink guards:
 * 1. Canonical root check (`realpath(rootDir) === resolve(rootDir)` when `requireCanonicalRoot !== false`)
 * 2. Pre-open `realpath(abs) === abs`
 * 3. `open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`
 * 4. `handle.stat()` (`isFile`, `minBytes <= size <= maxBytes`, `nlink === 1`)
 * 5. Post-open `lstat` `dev`/`ino` match & `realpath(abs) === abs`
 */
export async function openVerifiedFile(options: {
  readonly rootDir: string;
  readonly relativePath: string;
  readonly maxBytes: number;
  readonly minBytes?: number;
  readonly requireCanonicalRoot?: boolean;
}): Promise<OpenVerifiedFileResult> {
  const minBytes = options.minBytes ?? 1;
  const normalizedRel = normalizeVerifiedRelativePath(options.relativePath);
  if (!normalizedRel) {
    return {
      ok: false,
      reason: "invalid_path",
      message: options.relativePath.split("/").some(isControlKeyName)
        ? SECRET_PATH_DENIAL
        : `Invalid relative artifact path: ${JSON.stringify(options.relativePath)}`,
    };
  }

  let realRoot: string;
  try {
    if (isUnsafeWindowsPath(options.rootDir))
      return { ok: false, reason: "invalid_root", message: "Unsafe root" };
    const resolvedInputRoot = resolve(options.rootDir);
    await checkWindowsParents(resolvedInputRoot);
    if (process.platform === "win32" && (await lstat(resolvedInputRoot)).isSymbolicLink())
      return { ok: false, reason: "invalid_root", message: "Unsafe root" };
    realRoot = await realpath(resolvedInputRoot);
    if (
      isUnsafeWindowsPath(realRoot) ||
      (options.requireCanonicalRoot !== false && relative(realRoot, resolvedInputRoot) !== "")
    ) {
      return {
        ok: false,
        reason: "invalid_root",
        message: `Artifact root must be canonical (${resolvedInputRoot} !== ${realRoot})`,
      };
    }
    const rootStat = await lstat(realRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "invalid_root",
        message: `Artifact root is not a real directory: ${realRoot}`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: "invalid_root",
      message: `Artifact root does not exist or is unreadable: ${options.rootDir}`,
    };
  }

  const absolute = join(realRoot, normalizedRel);
  if (!isPathStrictlyInside(absolute, realRoot)) {
    return {
      ok: false,
      reason: "invalid_path",
      message: `Path escapes root directory: ${normalizedRel}`,
    };
  }

  let before: BigIntStats;
  try {
    await checkWindowsParents(absolute, realRoot);
    before = await lstat(absolute, { bigint: true });
    if (before.isSymbolicLink())
      return { ok: false, reason: "symlink", message: "Refusing symbolic link" };
    if (!before.isFile())
      return { ok: false, reason: "not_regular_file", message: "Not a regular file" };
    const preReal = await realpath(absolute);
    if (
      isUnsafeWindowsPath(preReal) ||
      (process.platform === "win32" &&
        normalizeDrivePath(preReal).split("/").some(protectedSegment))
    )
      return { ok: false, reason: "invalid_path", message: "Protected path" };
    if (!isPathStrictlyInside(preReal, realRoot) || relative(preReal, absolute) !== "") {
      return {
        ok: false,
        reason: "symlink",
        message: `Refusing symlinked path or ancestor: ${normalizedRel}`,
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { ok: false, reason: "not_found", message: `File not found: ${normalizedRel}` };
    }
    return {
      ok: false,
      reason: "unreadable",
      message: `Failed to resolve path ${normalizedRel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let handle: FileHandle;
  try {
    handle = await open(absolute, previewOpenFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "symlink",
        message: `Refusing symbolic link: ${normalizedRel}`,
      };
    }
    if (code === "ENOENT") {
      return { ok: false, reason: "not_found", message: `File not found: ${normalizedRel}` };
    }
    return {
      ok: false,
      reason: "unreadable",
      message: `Failed to open ${normalizedRel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let keepOpen = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return {
        ok: false,
        reason: "not_regular_file",
        message: `Artifact is not a regular file: ${normalizedRel}`,
      };
    }
    if (stat.nlink !== 1) {
      return {
        ok: false,
        reason: "hardlink",
        message: `Refusing hard-linked file (nlink=${stat.nlink}): ${normalizedRel}`,
      };
    }
    if (stat.size < minBytes) {
      return {
        ok: false,
        reason: "empty",
        message: `Artifact file is empty: ${normalizedRel}`,
      };
    }
    if (stat.size > options.maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        message: `Artifact size ${stat.size} exceeds max ${options.maxBytes} bytes: ${normalizedRel}`,
      };
    }

    const postLstat = await lstat(absolute, { bigint: true });
    const actual = await handle.stat({ bigint: true });
    const postReal = await realpath(absolute);
    if (
      !samePreviewFile(actual, postLstat) ||
      !samePreviewFile(actual, before) ||
      actual.nlink !== 1n ||
      postLstat.nlink !== 1n ||
      isUnsafeWindowsPath(postReal) ||
      (process.platform === "win32" &&
        normalizeDrivePath(postReal).split("/").some(protectedSegment)) ||
      relative(absolute, postReal) !== ""
    ) {
      return {
        ok: false,
        reason: "toctou",
        message: `Path changed concurrently during open verification: ${normalizedRel}`,
      };
    }

    keepOpen = true;
    return {
      ok: true,
      handle,
      stat,
      realRoot,
      absolutePath: absolute,
      relativePath: normalizedRel,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "unreadable",
      message: `Failed to verify opened artifact ${normalizedRel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (!keepOpen) {
      await handle.close().catch(() => undefined);
    }
  }
}

/**
 * Traverses `rootDir` without following symbolic links, enforcing bounded depth (default 8),
 * entry count (default 2000), and wall-clock timeout (default 5000ms).
 */
export async function traverseDirectoryNoSymlinks(
  rootDir: string,
  options?: TraverseDirectoryOptions,
): Promise<TraverseDirectoryResult> {
  const maxDepth = options?.maxDepth ?? DEFAULT_TRAVERSAL_MAX_DEPTH;
  const maxEntries = options?.maxEntries ?? DEFAULT_TRAVERSAL_MAX_ENTRIES;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TRAVERSAL_TIMEOUT_MS;
  const excludeDirNames = options?.excludeDirNames ?? new Set([".git", "node_modules"]);
  const excludeHiddenDirs = options?.excludeHiddenDirs === true;
  const truncateOnMaxDepth = options?.truncateOnMaxDepth === true;

  const realRoot = await resolveCanonicalRoot(rootDir);
  if (!realRoot) {
    return {
      realRoot: resolve(rootDir),
      files: [],
      warnings: [`Cannot traverse non-directory root: ${rootDir}`],
      truncated: true,
    };
  }

  const deadline = Date.now() + timeoutMs;
  const files: TraversedFileEntry[] = [];
  const warnings: string[] = [];
  let visitedEntries = 0;
  let truncated = false;
  let depthTruncated = false;

  const visit = async (dirPath: string, relPrefix: string, depth: number): Promise<void> => {
    if (truncated) {
      return;
    }
    if (Date.now() > deadline) {
      truncated = true;
      warnings.push(`Directory traversal timed out after ${timeoutMs}ms`);
      return;
    }
    let dirEntries: Dirent[];
    try {
      dirEntries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of dirEntries) {
      if (truncated) {
        return;
      }
      if (Date.now() > deadline) {
        truncated = true;
        warnings.push(`Directory traversal timed out after ${timeoutMs}ms`);
        return;
      }
      visitedEntries += 1;
      if (visitedEntries > maxEntries) {
        truncated = true;
        warnings.push(`Directory traversal reached entry limit (${maxEntries})`);
        return;
      }

      if (entry.isSymbolicLink()) {
        continue;
      }

      const absPath = join(dirPath, entry.name);
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;

      let lst: Stats;
      try {
        lst = await lstat(absPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        continue;
      }

      if (lst.isDirectory()) {
        if (excludeDirNames.has(entry.name) || (excludeHiddenDirs && entry.name.startsWith("."))) {
          continue;
        }
        if (depth + 1 > maxDepth) {
          depthTruncated = true;
          continue;
        }
        await visit(absPath, relPath, depth + 1);
      } else if (lst.isFile()) {
        files.push({
          relativePath: relPath,
          absolutePath: absPath,
          size: lst.size,
        });
      }
    }
  };

  await visit(realRoot, "", 0);
  if (truncateOnMaxDepth && depthTruncated) {
    truncated = true;
    warnings.push(`Directory traversal reached max depth (${maxDepth})`);
  }
  return { realRoot, files, warnings, truncated };
}

function mapRejectionToErrorCode(
  reason: OpenVerifiedRejectionReason,
): Extract<IngestVerifiedMediaResult, { ok: false }>["errorCode"] {
  switch (reason) {
    case "not_found":
      return "NOT_FOUND";
    case "too_large":
      return "TOO_LARGE";
    case "symlink":
    case "hardlink":
    case "toctou":
      return "FORBIDDEN";
    case "invalid_path":
    case "invalid_root":
    case "not_regular_file":
    case "empty":
      return "INVALID_REQUEST";
    case "unreadable":
      return "INTERNAL";
  }
}

/**
 * Performs single-fd verified media ingestion:
 * 1. Canonical root check + `openVerifiedFile` (O_RDONLY|O_NOFOLLOW|O_NONBLOCK, nlink===1, lstat+realpath match).
 * 2. Reads exclusively from that single `FileHandle` (never re-opening by path).
 * 3. Sniffs magic bytes + checks extension match + checks per-kind byte ceiling + rejects SVG.
 * 4. Extracts image dimensions from the same handle and rejects > `MAX_IMAGE_PIXELS` (64 MP).
 * 5. Streams the entire file to `<stagingDir>/<ulid>.tmp` (0600) while computing SHA-256, `fsync`ing,
 *    and verifying `bytesRead === stat.size` (aborting & unlinking on mismatch).
 */
export async function ingestVerifiedMediaToStaging(options: {
  readonly rootDir: string;
  readonly relativePath: string;
  readonly stagingDir: string;
  readonly maxCeilingBytes?: number;
  readonly skipIfSha256Equals?: string;
  readonly onSizeKnown?: (statSize: number, kind: MediaKind) => string | null;
}): Promise<IngestVerifiedMediaResult> {
  const realRoot = await resolveCanonicalRoot(options.rootDir);
  if (!realRoot) {
    return {
      ok: false,
      errorCode: "INVALID_REQUEST",
      message: `Workspace root does not exist or is not a directory: ${options.rootDir}`,
    };
  }

  const ceiling = options.maxCeilingBytes ?? MAX_VIDEO_ARTIFACT_BYTES;
  const opened = await openVerifiedFile({
    rootDir: realRoot,
    relativePath: options.relativePath,
    maxBytes: ceiling,
    minBytes: 1,
    requireCanonicalRoot: true,
  });

  if (!opened.ok) {
    return {
      ok: false,
      errorCode: mapRejectionToErrorCode(opened.reason),
      message: opened.message,
    };
  }

  const { handle, stat, relativePath } = opened;
  let stagingPath: string | null = null;
  let stagingHandle: FileHandle | null = null;
  let keepStaging = false;

  try {
    // Read leading chunk from the single verified handle for magic-byte MIME & dimension inspection.
    const headLen = Math.min(stat.size, STREAM_CHUNK_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    let headRead = 0;
    while (headRead < headLen) {
      const { bytesRead } = await handle.read(headBuf, headRead, headLen - headRead, headRead);
      if (bytesRead === 0) {
        break;
      }
      headRead += bytesRead;
    }
    const headerSlice = headRead === headLen ? headBuf : headBuf.subarray(0, headRead);

    const match = detectVerifiedMediaMime(headerSlice, relativePath);
    if (!match) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_MEDIA_TYPE",
        message: `Unsupported media format or extension/magic mismatch: ${relativePath}`,
      };
    }

    if (stat.size > match.maxBytes) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `${match.kind} artifact ${relativePath} (${stat.size} bytes) exceeds ${match.maxBytes} byte limit`,
      };
    }

    if (options.onSizeKnown) {
      const customReject = options.onSizeKnown(stat.size, match.kind);
      if (customReject !== null) {
        return {
          ok: false,
          errorCode: "TOO_LARGE",
          message: customReject,
        };
      }
    }

    let width: number | null = null;
    let height: number | null = null;
    if (match.kind === "image") {
      const dimRes = await extractImageDimensionsFromHandle(
        handle,
        stat.size,
        match.mimeType,
        headerSlice,
      );
      if (!dimRes.ok) {
        return {
          ok: false,
          errorCode: "TOO_LARGE",
          message: dimRes.reason,
        };
      }
      width = dimRes.dimensions?.width ?? null;
      height = dimRes.dimensions?.height ?? null;
    }

    await mkdir(options.stagingDir, { recursive: true, mode: 0o700 });
    stagingPath = join(options.stagingDir, `${ulid()}.tmp`);
    stagingHandle = await open(
      stagingPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );

    const hash = createHash("sha256");
    let totalBytesRead = headerSlice.length;
    if (headerSlice.length > 0) {
      hash.update(headerSlice);
      await writeAllToHandle(stagingHandle, headerSlice);
    }

    const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let fileOffset = headerSlice.length;
    while (true) {
      const { bytesRead } = await handle.read(readBuf, 0, readBuf.length, fileOffset);
      if (bytesRead === 0) {
        break;
      }
      totalBytesRead += bytesRead;
      if (totalBytesRead > stat.size) {
        return {
          ok: false,
          errorCode: "FORBIDDEN",
          message: `File grew while streaming from handle (${totalBytesRead} > ${stat.size}): ${relativePath}`,
        };
      }
      const chunk = bytesRead === readBuf.length ? readBuf : readBuf.subarray(0, bytesRead);
      hash.update(chunk);
      await writeAllToHandle(stagingHandle, chunk);
      fileOffset += bytesRead;
    }

    if (totalBytesRead !== stat.size) {
      return {
        ok: false,
        errorCode: "INTERNAL",
        message: `Truncated read while streaming ${relativePath} (${totalBytesRead} !== ${stat.size})`,
      };
    }

    await stagingHandle.sync();
    await stagingHandle.close();
    stagingHandle = null;

    const sha256 = hash.digest("hex");
    if (options.skipIfSha256Equals && sha256 === options.skipIfSha256Equals) {
      return {
        ok: false,
        errorCode: "INVALID_REQUEST",
        message: `Artifact ${relativePath} is unchanged from pre-command manifest`,
        unchanged: true,
      };
    }

    keepStaging = true;

    return {
      ok: true,
      stagingPath,
      sha256,
      mimeType: match.mimeType,
      kind: match.kind,
      byteLength: totalBytesRead,
      width,
      height,
      relativePath,
    };
  } finally {
    await handle.close().catch(() => undefined);
    if (stagingHandle) {
      await stagingHandle.close().catch(() => undefined);
    }
    if (!keepStaging && stagingPath) {
      await unlink(stagingPath).catch(() => undefined);
    }
  }
}

async function writeAllToHandle(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write to media staging file");
    }
    offset += bytesWritten;
  }
}

/**
 * Computes the SHA-256 hex digest of an existing file via `openVerifiedFile` (single fd,
 * symlink/hardlink safe) for INV-MED-002 pre-command verification manifest diffing.
 */
export async function hashVerifiedFileForManifest(options: {
  readonly rootDir: string;
  readonly relativePath: string;
  readonly maxBytes?: number;
}): Promise<{ readonly sha256: string; readonly size: number } | null> {
  const opened = await openVerifiedFile({
    rootDir: options.rootDir,
    relativePath: options.relativePath,
    maxBytes: options.maxBytes ?? MAX_VIDEO_ARTIFACT_BYTES,
    minBytes: 0,
    requireCanonicalRoot: true,
  });
  if (!opened.ok) {
    return null;
  }
  const { handle, stat } = opened;
  try {
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (bytesRead === 0) {
        break;
      }
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset !== stat.size) {
      return null;
    }
    return { sha256: hash.digest("hex"), size: offset };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
