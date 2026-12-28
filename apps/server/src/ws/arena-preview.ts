import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { type FileHandle, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArenaPreviewResult } from "@anyprojects/contracts";
import { openVerifiedFile } from "../media/verified-open.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";

// Only dedicated preview & build artifacts, never a general-purpose file server or project runner.
const ENTRY_POINTS = [
  // 1. Dedicated HTML & static builds
  "preview.html",
  "preview/index.html",
  "dist/index.html",
  "build/index.html",
  "out/index.html",
  "storybook-static/index.html",
  "apps/web/dist/index.html",
  "web/dist/index.html",
  // 2. Images
  "preview.png",
  "preview.webp",
  "preview.jpg",
  "preview.jpeg",
  "preview.gif",
  "preview.avif",
  "preview.svg",
  "preview/preview.png",
  "preview/preview.webp",
  "preview/preview.jpg",
  "preview/preview.jpeg",
  "preview/preview.gif",
  "preview/preview.avif",
  "preview/preview.svg",
  "preview/index.svg",
  // 3. Videos
  "preview.mp4",
  "preview.webm",
  "preview.mov",
  "preview/preview.mp4",
  "preview/preview.webm",
  "preview/preview.mov",
  // 4. Audio
  "preview.mp3",
  "preview.wav",
  "preview.flac",
  "preview.ogg",
  "preview.opus",
  "preview.m4a",
  "preview.aac",
  "preview.aiff",
  "preview.aif",
  "preview.weba",
  "preview/preview.mp3",
  "preview/preview.wav",
  "preview/preview.flac",
  "preview/preview.ogg",
  "preview/preview.opus",
  "preview/preview.m4a",
  "preview/preview.aac",
  "preview/preview.aiff",
  "preview/preview.aif",
  "preview/preview.weba",
  // 5. 3D Models
  "preview.glb",
  "preview.gltf",
  "preview/preview.glb",
  "preview/preview.gltf",
  // 6. Diagrams
  "preview.mmd",
  "preview.mermaid",
  "preview/preview.mmd",
  "preview/diagram.mmd",
  // 7. Markdown
  "preview.md",
  "preview/index.md",
  "preview/README.md",
  // 8. Tabular data
  "preview.csv",
  "preview.tsv",
  "preview/preview.csv",
  "preview/preview.tsv",
  // 9. Structured data / text
  "preview.json",
  "preview.yaml",
  "preview.yml",
  "preview.toml",
  "preview.xml",
  "preview.sql",
  "preview.txt",
  "preview/preview.json",
  "preview/preview.yaml",
  "preview/preview.yml",
  "preview/preview.toml",
  "preview/preview.txt",
  // 10. Root fallback HTML
  "index.html",
] as const;

const CONTENT_TYPES = new Map(
  Object.entries({
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".aif": "audio/aiff",
    ".aiff": "audio/aiff",
    ".aifc": "audio/aiff",
    ".weba": "audio/webm",
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
    ".bin": "application/octet-stream",
    ".wasm": "application/wasm",
    ".json": "application/json; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".tsv": "text/tab-separated-values; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mmd": "text/plain; charset=utf-8",
    ".mermaid": "text/plain; charset=utf-8",
    ".yaml": "text/plain; charset=utf-8",
    ".yml": "text/plain; charset=utf-8",
    ".toml": "text/plain; charset=utf-8",
    ".sql": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
  }),
);

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_MODEL3D_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_DIAGRAM_PREVIEW_BYTES = 256 * 1024;
const MAX_SESSIONS = 12;
const DISCOVER_HTML_CHUNK_BYTES = 64 * 1024;
const DISCOVER_HTML_OVERLAP_CHARS = 512;
const DISCOVER_MEDIA_HEADER_BYTES = 64;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DISALLOWED_PATH_CHARS_RE = /[\\?#:]/;
const UNBUILT_SOURCE_SCRIPT_RE =
  /<script\b[^>]*\bsrc\s*=\s*["']?(?:\.?\/?src\/|[^"'\s>]*\.(?:tsx?|jsx|vue|svelte)\b)/i;
const HTML_SUBASSET_EXTS = new Set([
  ".css",
  ".js",
  ".mjs",
  ".png",
  ".webp",
  ".gif",
  ".ico",
  ".jpg",
  ".jpeg",
  ".avif",
  ".svg",
  ".woff2",
  ".woff",
  ".ttf",
  ".otf",
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".opus",
  ".m4a",
  ".aac",
  ".aif",
  ".aiff",
  ".aifc",
  ".weba",
  ".wasm",
  ".json",
  ".glb",
  ".gltf",
  ".bin",
]);
const ROOT_HTML_ASSET_ALLOWED_RE =
  /^(?:(?:assets|static|css|js|images|fonts|media)\/|(?:styles?|main|index|app|script|preview)\.(?:css|m?js)$|preview\.(?:json|wasm|glb|gltf)$|[^/]+\.(?:png|webp|gif|ico|jpe?g|avif|svg|mp4|webm|mov|mp3|wav|flac|ogg|opus|m4a|aac|aiff?|aifc|weba)$)/i;
const DOCTYPE_PREFIX_RE = /^(\s*(?:<!doctype\s+[^>]*>)?)/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;
const RANGE_HEADER_RE = /^bytes=(\d*)-(\d*)$/i;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const MEDIA_STREAM_EXTS = new Set([
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".opus",
  ".m4a",
  ".aac",
  ".aif",
  ".aiff",
  ".aifc",
  ".weba",
]);
let listening = 0;

interface Candidate {
  readonly threadId: string;
  readonly worktreePath: string | null;
}

/** The client may name an Arena, never a pathname, command, or list of other threads. */
export function previewCandidates(
  state: OrchestratorState,
  projectId: string,
  arenaId: string,
  dataDir?: string,
): Candidate[] {
  const arena = state.arenas[arenaId];
  if (
    !projectId ||
    !arena ||
    arena.projectId !== projectId ||
    (arena.status !== "running" && arena.status !== "ready") ||
    arena.workerThreadIds.length > 4
  )
    return [];
  return arena.workerThreadIds.map((threadId) => {
    const thread = state.threads[threadId];
    const tree = state.worktrees[threadId];
    const participant =
      thread?.role === "worker" &&
      thread.origin === "arena" &&
      thread.projectId === projectId &&
      thread.arenaGroupId === arenaId;
    if (arena.repoId === null) {
      const safe = (id: string) =>
        !!id && id !== "." && id !== ".." && basename(id) === id && !id.includes("\\");
      return {
        threadId,
        worktreePath:
          participant &&
          thread.repoId === null &&
          !thread.requiresWorktree &&
          dataDir &&
          safe(projectId) &&
          safe(threadId)
            ? resolve(dataDir, "workspaces", projectId, threadId)
            : null,
      };
    }
    const valid =
      participant &&
      tree?.threadId === threadId &&
      tree.branchName &&
      state.repositories[tree.repoId]?.projectId === projectId &&
      basename(tree.worktreePath) === threadId &&
      basename(dirname(tree.worktreePath)) === projectId;
    return { threadId, worktreePath: valid ? tree.worktreePath : null };
  });
}

type DataLanguage = Extract<ArenaPreviewResult, { kind: "data" }>["language"];
type TableFormat = Extract<ArenaPreviewResult, { kind: "table" }>["format"];
type Model3DFormat = Extract<ArenaPreviewResult, { kind: "model3d" }>["format"];

type EntryClassification =
  | { readonly kind: "site" | "image" | "video" | "audio" }
  | { readonly kind: "model3d"; readonly format: Model3DFormat }
  | { readonly kind: "markdown" | "diagram" }
  | { readonly kind: "table"; readonly format: TableFormat }
  | { readonly kind: "data"; readonly language: DataLanguage };

type HttpSite =
  | {
      readonly root: string;
      readonly entry: string;
      readonly kind: "site" | "image" | "video" | "audio";
      readonly modifiedAt: number;
    }
  | {
      readonly root: string;
      readonly entry: string;
      readonly kind: "model3d";
      readonly format: Model3DFormat;
      readonly allowedAssets?: ReadonlySet<string>;
      readonly modifiedAt: number;
    };

type TextPreview = Extract<ArenaPreviewResult, { text: string }>;
type Unavailable = Extract<ArenaPreviewResult, { kind: "unavailable" }>;
type LocalPreviewResult = Unavailable | Extract<ArenaPreviewResult, { url: string }> | TextPreview;

function classifyEntry(entry: string): EntryClassification {
  switch (extname(entry).toLowerCase()) {
    case ".html":
      return { kind: "site" };
    case ".png":
    case ".webp":
    case ".jpg":
    case ".jpeg":
    case ".gif":
    case ".avif":
    case ".svg":
      return { kind: "image" };
    case ".mp4":
    case ".webm":
    case ".mov":
      return { kind: "video" };
    case ".mp3":
    case ".wav":
    case ".flac":
    case ".ogg":
    case ".opus":
    case ".m4a":
    case ".aac":
    case ".aif":
    case ".aiff":
    case ".aifc":
    case ".weba":
      return { kind: "audio" };
    case ".glb":
      return { kind: "model3d", format: "glb" };
    case ".gltf":
      return { kind: "model3d", format: "gltf" };
    case ".mmd":
    case ".mermaid":
      return { kind: "diagram" };
    case ".md":
      return { kind: "markdown" };
    case ".csv":
      return { kind: "table", format: "csv" };
    case ".tsv":
      return { kind: "table", format: "tsv" };
    case ".json":
      return { kind: "data", language: "json" };
    case ".yaml":
    case ".yml":
      return { kind: "data", language: "yaml" };
    case ".toml":
      return { kind: "data", language: "toml" };
    case ".xml":
      return { kind: "data", language: "xml" };
    case ".sql":
      return { kind: "data", language: "sql" };
    default:
      return { kind: "data", language: "text" };
  }
}

function isTextClassification(
  info: EntryClassification,
): info is
  | { readonly kind: "markdown" | "diagram" }
  | { readonly kind: "table"; readonly format: TableFormat }
  | { readonly kind: "data"; readonly language: DataLanguage } {
  return (
    info.kind === "markdown" ||
    info.kind === "diagram" ||
    info.kind === "table" ||
    info.kind === "data"
  );
}

function isHttpSite(value: HttpSite | TextPreview | Unavailable): value is HttpSite {
  return (
    value.kind === "site" ||
    value.kind === "image" ||
    value.kind === "video" ||
    value.kind === "audio" ||
    value.kind === "model3d"
  );
}

function maxBytesForAsset(path: string): number {
  const ext = extname(path).toLowerCase();
  if (ext === ".html") return MAX_HTML_BYTES;
  if (MEDIA_STREAM_EXTS.has(ext)) return MAX_MEDIA_BYTES;
  if (ext === ".glb") return MAX_MODEL3D_BYTES;
  return MAX_BYTES;
}

function maxBytesForDiscovery(info: EntryClassification): number {
  switch (info.kind) {
    case "site":
      return MAX_HTML_BYTES;
    case "video":
    case "audio":
      return MAX_MEDIA_BYTES;
    case "model3d":
      return info.format === "glb" ? MAX_MODEL3D_BYTES : MAX_BYTES;
    case "diagram":
      return MAX_DIAGRAM_PREVIEW_BYTES;
    case "markdown":
    case "table":
    case "data":
      return MAX_TEXT_PREVIEW_BYTES;
    case "image":
      return MAX_BYTES;
  }
}

function decodeVerifiedUtf8(body: Buffer): string | null {
  if (body.includes(0)) return null;
  try {
    return UTF8_DECODER.decode(body);
  } catch {
    return null;
  }
}

function isValidGlbHeader(buf: Buffer): boolean {
  return (
    buf.byteLength >= 4 && buf[0] === 0x67 && buf[1] === 0x6c && buf[2] === 0x54 && buf[3] === 0x46
  );
}

function parseVerifiedGltfObject(body: Buffer): Record<string, unknown> | null {
  const text = decodeVerifiedUtf8(body);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractGltfLocalAssets(doc: Record<string, unknown>): ReadonlySet<string> | null {
  const allowed = new Set<string>();
  const sections: readonly [string, boolean][] = [
    ["buffers", true],
    ["images", false],
  ];
  for (const [key, isBuffer] of sections) {
    const list = doc[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return null;
    for (const entry of list) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const uri = (entry as Record<string, unknown>).uri;
      if (uri === undefined) continue;
      if (typeof uri !== "string") return null;
      const trimmed = uri.trim();
      if (!trimmed || /^data:/i.test(trimmed)) continue;
      if (trimmed.startsWith("//") || GLTF_SCHEME_RE.test(trimmed)) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(trimmed);
      } catch {
        continue;
      }
      const localPath = LOCAL_PATH_RE.exec(decoded)?.[1];
      if (!localPath || !allowedPath(localPath)) continue;
      const ext = extname(localPath).toLowerCase();
      const mime = CONTENT_TYPES.get(ext) ?? "";
      if (isBuffer ? ext === ".bin" : mime.startsWith("image/") && ext !== ".svg") {
        allowed.add(localPath);
      }
    }
  }
  return allowed;
}

function buildTextPreview(
  threadId: string,
  entry: string,
  modifiedAt: number,
  info:
    | { readonly kind: "markdown" | "diagram" }
    | { readonly kind: "table"; readonly format: TableFormat }
    | { readonly kind: "data"; readonly language: DataLanguage },
  text: string,
): TextPreview {
  const meta = { threadId, entry, modifiedAt };
  switch (info.kind) {
    case "markdown":
      return { ...meta, kind: "markdown", text };
    case "diagram":
      return { ...meta, kind: "diagram", text };
    case "table":
      return { ...meta, kind: "table", format: info.format, text };
    case "data":
      return { ...meta, kind: "data", language: info.language, text };
  }
}

function hasControlChar(path: string): boolean {
  for (let i = 0; i < path.length; i += 1) {
    if (path.charCodeAt(i) < 32) {
      return true;
    }
  }
  return false;
}

function allowedPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    !DISALLOWED_PATH_CHARS_RE.test(path) &&
    !hasControlChar(path) &&
    !path
      .split("/")
      .some(
        (segment) =>
          !segment || segment.startsWith(".") || segment.toLowerCase() === "node_modules",
      ) &&
    CONTENT_TYPES.has(extname(path).toLowerCase())
  );
}

async function openVerifiedArtifact(root: string, path: string, maxBytes?: number) {
  if (!allowedPath(path)) return { ok: false as const, missing: false, tooLarge: false };
  const limit =
    maxBytes === undefined
      ? maxBytesForAsset(path)
      : path.endsWith(".html")
        ? Math.min(maxBytes, MAX_HTML_BYTES)
        : maxBytes;
  const res = await openVerifiedFile({
    rootDir: root,
    relativePath: path,
    maxBytes: limit,
    minBytes: 1,
    requireCanonicalRoot: true,
  });
  if (!res.ok) {
    return {
      ok: false as const,
      missing: res.reason === "not_found",
      tooLarge: res.reason === "too_large",
    };
  }
  return { ok: true as const, handle: res.handle, stat: res.stat };
}

async function readHandleExact(handle: FileHandle, size: number): Promise<Buffer | null> {
  const body = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < body.length) {
    const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
    if (bytesRead === 0) return null;
    offset += bytesRead;
  }
  return body;
}

async function readArtifact(root: string, path: string, maxBytes?: number) {
  const opened = await openVerifiedArtifact(root, path, maxBytes);
  if (!opened.ok) {
    return opened;
  }
  const { handle, stat } = opened;
  try {
    const body = await readHandleExact(handle, stat.size);
    if (!body) return { ok: false as const, missing: false, tooLarge: false };
    return { ok: true as const, body, modifiedAt: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function containsUnbuiltSourceScript(handle: FileHandle, size: number): Promise<boolean> {
  const buf = Buffer.allocUnsafe(Math.min(size, DISCOVER_HTML_CHUNK_BYTES));
  let offset = 0;
  let carry = "";
  while (offset < size) {
    const toRead = Math.min(buf.byteLength, size - offset);
    const { bytesRead } = await handle.read(buf, 0, toRead, offset);
    if (bytesRead === 0) break;
    const chunk = buf.toString("utf8", 0, bytesRead);
    const window = carry + chunk;
    if (UNBUILT_SOURCE_SCRIPT_RE.test(window)) return true;
    carry = window.slice(-DISCOVER_HTML_OVERLAP_CHARS);
    offset += bytesRead;
  }
  return false;
}

function buildAssetEtag(stat: Stats, isHtml: boolean): string {
  const prefix = isHtml ? "h" : "a";
  return `"${prefix}-${stat.ino.toString(36)}-${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}-${Math.trunc(stat.ctimeMs).toString(36)}"`;
}

function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (typeof raw !== "string" || raw.trim().length === 0) return false;
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (token === "*" || token === etag || token === `W/${etag}`) return true;
  }
  return false;
}

/** RFC 9110 §13.1.5: If-Range requires an exact strong entity-tag match to serve 206. */
function ifRangeMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return true;
  if (typeof header !== "string") return false;
  const trimmed = header.trim();
  if (trimmed.length === 0) return true;
  return trimmed === etag;
}

function parseSingleByteRange(
  header: string,
  size: number,
): { readonly start: number; readonly end: number } | null {
  const match = RANGE_HEADER_RE.exec(header.trim());
  if (!match || size <= 0) return null;
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (!startRaw && !endRaw) return null;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return null;
  if (!endRaw) {
    return { start, end: size - 1 };
  }
  const rawEnd = Number(endRaw);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return null;
  return { start, end: Math.min(rawEnd, size - 1) };
}

async function discoverSite({
  threadId,
  worktreePath,
}: Candidate): Promise<HttpSite | TextPreview | Unavailable> {
  const unavailable = (reason: Unavailable["reason"]): Unavailable => ({
    threadId,
    kind: "unavailable",
    reason,
  });
  if (!worktreePath) return unavailable("no-worktree");
  try {
    const projectRoot = dirname(worktreePath);
    const root = resolve(
      await realpath(dirname(projectRoot)),
      basename(projectRoot),
      basename(worktreePath),
    );
    if ((await realpath(worktreePath)) !== root) return unavailable("unreadable");
    let reason: Unavailable["reason"] = "missing";
    for (const entry of ENTRY_POINTS) {
      try {
        const info = classifyEntry(entry);
        const opened = await openVerifiedArtifact(root, entry, maxBytesForDiscovery(info));
        if (!opened.ok) {
          if (opened.tooLarge) {
            reason = "too-large";
          } else if (!opened.missing) {
            reason = "unreadable";
          }
          continue;
        }
        const { handle, stat } = opened;
        try {
          if (info.kind === "site") {
            if (await containsUnbuiltSourceScript(handle, stat.size)) {
              reason = "build";
              continue;
            }
            return { kind: "site", root, entry, modifiedAt: stat.mtimeMs };
          }
          if (isTextClassification(info)) {
            const body = await readHandleExact(handle, stat.size);
            if (!body) {
              reason = "unreadable";
              continue;
            }
            const text = decodeVerifiedUtf8(body);
            if (text === null || text.trim().length === 0) {
              reason = "unreadable";
              continue;
            }
            return buildTextPreview(threadId, entry, stat.mtimeMs, info, text);
          }
          if (info.kind === "model3d") {
            let allowedAssets: ReadonlySet<string> | undefined;
            if (info.format === "glb") {
              const probeLen = Math.min(stat.size, 4);
              const probe = Buffer.allocUnsafe(probeLen);
              const { bytesRead } = await handle.read(probe, 0, probeLen, 0);
              if (bytesRead < 4 || !isValidGlbHeader(probe)) {
                reason = "unreadable";
                continue;
              }
            } else {
              const body = await readHandleExact(handle, stat.size);
              const doc = body ? parseVerifiedGltfObject(body) : null;
              const extracted = doc ? extractGltfLocalAssets(doc) : null;
              if (!extracted) {
                reason = "unreadable";
                continue;
              }
              allowedAssets = extracted;
            }
            return {
              kind: "model3d",
              format: info.format,
              ...(allowedAssets ? { allowedAssets } : {}),
              root,
              entry,
              modifiedAt: stat.mtimeMs,
            };
          }
          const probeLen = Math.min(stat.size, DISCOVER_MEDIA_HEADER_BYTES);
          const probe = Buffer.allocUnsafe(probeLen);
          const { bytesRead } = await handle.read(probe, 0, probeLen, 0);
          if (bytesRead === 0) {
            reason = "unreadable";
            continue;
          }
          return { kind: info.kind, root, entry, modifiedAt: stat.mtimeMs };
        } finally {
          await handle.close().catch(() => undefined);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") reason = "unreadable";
      }
    }
    return unavailable(reason);
  } catch {
    return unavailable("unreadable");
  }
}

async function discoverInline({
  threadId,
  worktreePath,
}: Candidate): Promise<(HttpSite & { body: Buffer }) | TextPreview | Unavailable> {
  const unavailable = (reason: Unavailable["reason"]): Unavailable => ({
    threadId,
    kind: "unavailable",
    reason,
  });
  if (!worktreePath) return unavailable("no-worktree");
  try {
    const projectRoot = dirname(worktreePath);
    const root = resolve(
      await realpath(dirname(projectRoot)),
      basename(projectRoot),
      basename(worktreePath),
    );
    if ((await realpath(worktreePath)) !== root) return unavailable("unreadable");
    let reason: Unavailable["reason"] = "missing";
    for (const entry of ENTRY_POINTS) {
      try {
        const info = classifyEntry(entry);
        const maxBytes = isTextClassification(info)
          ? Math.min(INLINE_LIMIT, maxBytesForDiscovery(info))
          : INLINE_LIMIT;
        const artifact = await readArtifact(root, entry, maxBytes);
        if (!artifact.ok) {
          if (artifact.tooLarge) return unavailable("too-large");
          if (!artifact.missing) {
            reason = "unreadable";
          }
          continue;
        }
        if (info.kind === "site") {
          if (UNBUILT_SOURCE_SCRIPT_RE.test(artifact.body.toString("utf8"))) {
            reason = "build";
            continue;
          }
          return {
            kind: "site",
            root,
            entry,
            modifiedAt: artifact.modifiedAt,
            body: artifact.body,
          };
        }
        if (isTextClassification(info)) {
          const text = decodeVerifiedUtf8(artifact.body);
          if (text === null || text.trim().length === 0) {
            reason = "unreadable";
            continue;
          }
          return buildTextPreview(threadId, entry, artifact.modifiedAt, info, text);
        }
        if (info.kind === "model3d") {
          let allowedAssets: ReadonlySet<string> | undefined;
          if (info.format === "glb") {
            if (!isValidGlbHeader(artifact.body)) {
              reason = "unreadable";
              continue;
            }
          } else {
            const doc = parseVerifiedGltfObject(artifact.body);
            const extracted = doc ? extractGltfLocalAssets(doc) : null;
            if (!extracted) {
              reason = "unreadable";
              continue;
            }
            allowedAssets = extracted;
          }
          return {
            kind: "model3d",
            format: info.format,
            ...(allowedAssets ? { allowedAssets } : {}),
            root,
            entry,
            modifiedAt: artifact.modifiedAt,
            body: artifact.body,
          };
        }
        return {
          kind: info.kind,
          root,
          entry,
          modifiedAt: artifact.modifiedAt,
          body: artifact.body,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") reason = "unreadable";
      }
    }
    return unavailable(reason);
  } catch {
    return unavailable("unreadable");
  }
}

// The bridge carries no application data. Parent checks the sending WindowProxy
// and forwards only a bounded fraction to other managed, opaque-origin frames.
const BRIDGE = `<script>
(() => {
  const tell = (type, ratio) => parent.postMessage({type: "anyprojects.preview." + type, ratio}, "*");
  let target = -1;
  let position;
  const range = () => Math.max(0, (document.scrollingElement ?? document.documentElement).scrollHeight - innerHeight);
  const align = () => {
    if (position === undefined || !innerWidth || !innerHeight) return;
    target = Math.round(position * range());
    scrollTo({ top: target, behavior: "instant" });
  };
  addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.type !== "anyprojects.preview.scroll") return;
    const ratio = event.data.ratio;
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return;
    position = ratio;
    align();
  });
  addEventListener("resize", align);
  addEventListener("scroll", () => {
    if (!innerWidth || !innerHeight || (target >= 0 && Math.abs(scrollY - target) <= 1)) return;
    target = -1;
    const height = range();
    if (height) {
      position = Math.min(1, Math.max(0, scrollY / height));
      tell("scroll", position);
    }
  }, { passive: true });
  addEventListener("error", (event) => {
    if (event.target === window || event.target?.tagName === "SCRIPT" ||
        event.target?.rel === "stylesheet") tell("error");
  }, true);
  addEventListener("unhandledrejection", () => tell("error"));
  addEventListener("load", () => { align(); tell("ready"); });
})();
</script>`;

function resolveAsset(site: HttpSite, url: string): string | null {
  if (!url.startsWith("/") || url.startsWith("//")) return null;
  const path = decodeURIComponent(url.slice(1).split("?")[0] ?? "");
  if (!path || path === basename(site.entry)) return site.entry;
  const canServeSiblings =
    site.kind === "site" || (site.kind === "model3d" && site.format === "gltf");
  if (!canServeSiblings || !allowedPath(path)) return null;
  const ext = extname(path).toLowerCase();
  const dir = dirname(site.entry);
  if (site.kind === "model3d") {
    const type = CONTENT_TYPES.get(ext) ?? "";
    if (ext !== ".bin" && !(type.startsWith("image/") && ext !== ".svg")) return null;
    if (!site.allowedAssets?.has(path)) return null;
    return join(dir, path);
  }
  // Standalone text preview formats (.sql, .yaml, .csv, .md, .txt, etc.) are never served to HTML.
  if (!HTML_SUBASSET_EXTS.has(ext)) return null;
  // A root-level HTML preview is not a license to traverse repository source or data files.
  if (dir === "." && !ROOT_HTML_ASSET_ALLOWED_RE.test(path)) return null;
  return join(dir, path);
}

function fail(res: ServerResponse, status = 404): void {
  res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "text/plain" });
  res.end("Preview unavailable");
}

const BRIDGE_BYTE_LENGTH = Buffer.byteLength(BRIDGE, "utf8");

function createHandleReadStream(
  handle: FileHandle,
  endExclusive: number,
  startOffset = 0,
): Readable {
  let cursor = startOffset;
  let reading = false;
  let activeHandle: FileHandle | null = handle;
  return new Readable({
    async read() {
      if (reading || !activeHandle || this.destroyed) return;
      if (cursor >= endExclusive) {
        this.push(null);
        return;
      }
      reading = true;
      const currentHandle = activeHandle;
      try {
        const toRead = Math.min(STREAM_CHUNK_BYTES, endExclusive - cursor);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await currentHandle.read(buf, 0, toRead, cursor);
        reading = false;
        if (!activeHandle || this.destroyed) return;
        if (bytesRead === 0) {
          this.destroy(new Error("Unexpected EOF while streaming preview asset"));
          return;
        }
        cursor += bytesRead;
        this.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      } catch (err) {
        reading = false;
        if (!this.destroyed) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      }
    },
    destroy(err, cb) {
      const current = activeHandle;
      activeHandle = null;
      if (current) {
        void current.close().then(
          () => cb(err),
          () => cb(err),
        );
      } else {
        cb(err);
      }
    },
  });
}

function isClientDisconnected(req: IncomingMessage, res: ServerResponse): boolean {
  return res.closed || res.destroyed || res.writableEnded || req.socket?.destroyed === true;
}

async function respond(req: IncomingMessage, res: ServerResponse, site: HttpSite, host: string) {
  const path = resolveAsset(site, req.url ?? "");
  if (!path) return fail(res);
  if (isClientDisconnected(req, res)) return;
  const opened = await openVerifiedArtifact(site.root, path);
  if (!opened.ok) {
    if (!isClientDisconnected(req, res)) fail(res);
    return;
  }
  const { handle, stat } = opened;
  let handedOff = false;
  try {
    if (isClientDisconnected(req, res)) return;
    const isHead = req.method === "HEAD";
    const origin = `http://${host}`;
    const type = CONTENT_TYPES.get(extname(path).toLowerCase()) ?? "application/octet-stream";
    const isHtml = type.startsWith("text/html");
    const etag = buildAssetEtag(stat, isHtml);
    const policy = isHtml
      ? [
          "sandbox allow-scripts",
          "default-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors http://localhost:* http://127.0.0.1:* file:",
          `script-src 'unsafe-inline' ${origin}`,
          `style-src 'unsafe-inline' ${origin}`,
          `img-src data: blob: ${origin}`,
          `media-src data: blob: ${origin}`,
          `font-src data: ${origin}`,
          `connect-src ${origin}`,
        ]
      : [
          "sandbox",
          "default-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors http://localhost:* http://127.0.0.1:* file:",
          "style-src 'unsafe-inline'",
          "img-src data:",
          "media-src 'self'",
        ];
    const reqOrigin = req.headers.origin;
    const allowLoopbackCors =
      site.kind === "model3d" &&
      typeof reqOrigin === "string" &&
      LOOPBACK_ORIGIN_RE.test(reqOrigin);
    const baseHeaders: Record<string, string | number> = {
      "Content-Security-Policy": policy.join("; "),
      "Access-Control-Allow-Origin": allowLoopbackCors ? reqOrigin : "null",
      ...(allowLoopbackCors ? { Vary: "Origin" } : {}),
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "private, no-cache",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(isHtml ? {} : { "Accept-Ranges": "bytes" }),
    };
    if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }
    if (isHtml) {
      if (isHead) {
        res.writeHead(200, {
          ...baseHeaders,
          "Content-Type": type,
          "Content-Length": stat.size + BRIDGE_BYTE_LENGTH,
        });
        res.end();
        return;
      }
      const body = await readHandleExact(handle, stat.size);
      if (isClientDisconnected(req, res)) return;
      if (!body) return fail(res);
      const html = body.toString("utf8");
      const injected = Buffer.from(
        html.replace(DOCTYPE_PREFIX_RE, (_, prefix: string) => prefix + BRIDGE),
        "utf8",
      );
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": type,
        "Content-Length": injected.byteLength,
      });
      res.end(injected);
      return;
    }
    if (isHead) {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": type,
        "Content-Length": stat.size,
      });
      res.end();
      return;
    }
    const rawRange = req.headers.range;
    if (
      typeof rawRange === "string" &&
      rawRange.trim().length > 0 &&
      ifRangeMatches(req.headers["if-range"], etag)
    ) {
      const range = parseSingleByteRange(rawRange, stat.size);
      if (!range) {
        res.writeHead(416, {
          ...baseHeaders,
          "Content-Type": "text/plain",
          "Content-Range": `bytes */${stat.size}`,
          "Content-Length": 0,
        });
        res.end();
        return;
      }
      const length = range.end - range.start + 1;
      const stream = createHandleReadStream(handle, range.end + 1, range.start);
      handedOff = true;
      res.writeHead(206, {
        ...baseHeaders,
        "Content-Type": type,
        "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
        "Content-Length": length,
      });
      try {
        await pipeline(stream, res);
      } catch {
        if (!stream.destroyed) stream.destroy();
        if (!res.destroyed) res.destroy();
      }
      return;
    }
    const headers: Record<string, string | number> = {
      ...baseHeaders,
      "Content-Type": type,
      "Content-Length": stat.size,
    };
    const stream = createHandleReadStream(handle, stat.size);
    handedOff = true;
    res.writeHead(200, headers);
    try {
      await pipeline(stream, res);
    } catch {
      if (!stream.destroyed) stream.destroy();
      if (!res.destroyed) res.destroy();
    }
  } finally {
    if (!handedOff) await handle.close().catch(() => undefined);
  }
}

/** One short-lived loopback listener per comparison. Each candidate has its own random origin. */
export class ArenaPreviewSession {
  private server: Server | null = null;
  private closed = false;
  private readonly sites = new Map<string, HttpSite>();

  readonly requestId: string;
  readonly arenaId: string;
  readonly candidates: readonly Candidate[];

  constructor(requestId: string, arenaId: string, candidates: readonly Candidate[]) {
    this.requestId = requestId;
    this.arenaId = arenaId;
    this.candidates = candidates;
  }

  get port(): number | null {
    const addr = this.server?.address();
    return addr && typeof addr !== "string" ? addr.port : null;
  }

  isCurrent(state: OrchestratorState, projectId: string, dataDir?: string): boolean {
    const next = previewCandidates(state, projectId, this.arenaId, dataDir);
    return (
      next.length > 0 &&
      next.length === this.candidates.length &&
      next.every(
        (item, i) =>
          item.threadId === this.candidates[i]?.threadId &&
          item.worktreePath === this.candidates[i]?.worktreePath,
      )
    );
  }

  async start(): Promise<LocalPreviewResult[]> {
    const results = await Promise.all(this.candidates.map((candidate) => discoverSite(candidate)));
    if (this.closed) return [];
    if (!results.some(isHttpSite)) return results as LocalPreviewResult[];
    const failed = (): Unavailable[] =>
      this.candidates.map(({ threadId }) => ({
        threadId,
        kind: "unavailable",
        reason: "unreadable",
      }));
    if (listening >= MAX_SESSIONS) return failed();
    let inFlight = 0;
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
      const host = req.headers.host ?? "";
      const site = this.sites.get(host);
      if (!site || req.socket.remoteAddress !== "127.0.0.1") return fail(res);
      if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405);
      if (inFlight >= 12) return fail(res, 503);
      inFlight++;
      void respond(req, res, site, host)
        .catch(() => {
          if (isClientDisconnected(req, res)) return;
          if (!res.headersSent) fail(res);
          else res.destroy();
        })
        .finally(() => {
          inFlight--;
        });
    });
    server.maxConnections = 32;
    this.server = server;
    listening++;
    await new Promise<void>((done) => {
      server.once("error", () => {
        this.close();
        done();
      });
      server.once("close", done);
      server.listen(0, "127.0.0.1", () => {
        // A release can race the asynchronous bind.
        if (this.closed) server.close();
        done();
      });
    });
    const address = server.address();
    if (this.closed || !address || typeof address === "string") {
      this.close();
      return failed();
    }
    return results.map((site, index): LocalPreviewResult => {
      if (!isHttpSite(site)) return site;
      const host = `${randomBytes(16).toString("hex")}.localhost:${address.port}`;
      this.sites.set(host, site);
      const base = {
        threadId: this.candidates[index]?.threadId ?? "",
        url: `http://${host}/`,
        entry: site.entry,
        modifiedAt: site.modifiedAt,
      };
      if (site.kind === "model3d") {
        return { ...base, kind: "model3d", format: site.format };
      }
      return { ...base, kind: site.kind };
    });
  }

  close(): void {
    this.closed = true;
    this.sites.clear();
    if (this.server) {
      this.server.close();
      this.server.closeAllConnections();
      this.server = null;
      listening--;
    }
  }
}

const INLINE_LIMIT = 2 * 1024 * 1024;
const INLINE_POLICY =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'\">";
const TAG_RE =
  /<(base|link|script|img|video|audio|source|meta)(?=[\s/>])(?:[^'"<>]|"[^"<]*"|'[^'<]*')*>/gi;
const ATTR_RE = /(?<!\s)\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
const SELF_CLOSING_RE = /(?<!\s)\s*\/>$/;
const SCRIPT_END_RE = /<\/script\s*>/gi;
const LOCAL_PATH_RE = /^(?!\/\/)(?:\.\/|\/)?([^/:\\?#]+(?:\/[^/:\\?#]+)*)(?:[?#].*)?$/;
function dataUrl(type: string, body: Buffer) {
  return `data:${type};base64,${body.toString("base64")}`;
}

function matchesInlineTagType(name: string, type: string | undefined): boolean {
  if (!type) return false;
  switch (name) {
    case "img":
      return type.startsWith("image/");
    case "video":
      return type.startsWith("video/");
    case "audio":
      return type.startsWith("audio/");
    case "source":
      return type.startsWith("video/") || type.startsWith("audio/") || type.startsWith("image/");
    case "link":
      return type.startsWith("text/css");
    case "script":
      return type.startsWith("text/javascript");
    default:
      return false;
  }
}

async function inlineTag(site: HttpSite, tag: string, name: string): Promise<string | null> {
  const attrs = new Map<string, { value: string; raw: string }>();
  const start = name === "script" ? tag.replace(SELF_CLOSING_RE, () => ">") : tag;
  for (const match of start.matchAll(ATTR_RE)) {
    attrs.set(match[1]?.toLowerCase() ?? "", {
      value: match[2] ?? match[3] ?? match[4] ?? "",
      raw: match[0],
    });
  }
  if (name === "meta") return attrs.get("http-equiv")?.value.toLowerCase() === "refresh" ? "" : tag;
  if (name === "base") return "";
  if (name === "link" && attrs.get("rel")?.value.toLowerCase() !== "stylesheet") return tag;
  const attr = attrs.get(name === "link" ? "href" : "src");
  if (!attr) return tag;
  const path = LOCAL_PATH_RE.exec(attr.value.trim())?.[1];
  if (!path) return tag;
  let file: string | null;
  try {
    file = resolveAsset(site, `/${path}`);
  } catch {
    return tag;
  }
  if (!file) return tag;
  const type = CONTENT_TYPES.get(extname(file).toLowerCase());
  if (!matchesInlineTagType(name, type) || !type) return tag;
  const read = await readArtifact(site.root, file, INLINE_LIMIT);
  if (!read.ok) return read.tooLarge ? null : tag;
  if (name === "img" || name === "video" || name === "audio" || name === "source") {
    return tag.replace(attr.raw, () => ` src="${dataUrl(type, read.body)}"`);
  }
  const code = read.body.toString("utf8");
  if (name === "link")
    return `<style>${code.replace(/<\/style/gi, (m) => `<\\/${m.slice(2)}`)}</style>`;
  const opening = start.replace(attr.raw, () => "");
  const escaped = code.replace(/<\/script/gi, (m) => `<\\/${m.slice(2)}`);
  return `${opening}${escaped}</script>`;
}

async function inlineDocument(
  site: HttpSite,
  html: string,
  cancelled: () => boolean,
): Promise<string | null> {
  const prefix = html.match(/^\s*<!doctype\s+html\s*>/i)?.[0] ?? "";
  const parts = [prefix, INLINE_POLICY, BRIDGE];
  let bytes = Buffer.byteLength(parts.join(""));
  let cursor = prefix.length;
  let count = 0;
  const tags = new RegExp(TAG_RE);
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    if (cancelled()) return null;
    if (++count > 2048) return null;
    const name = match[1]?.toLowerCase() ?? "";
    const replacement = await inlineTag(site, match[0], name);
    if (replacement === null) return null;
    const before = html.slice(cursor, match.index);
    bytes += Buffer.byteLength(before) + Buffer.byteLength(replacement);
    if (bytes > INLINE_LIMIT) return null;
    parts.push(before, replacement);
    cursor = tags.lastIndex;
    if (name === "script" && !SELF_CLOSING_RE.test(match[0])) {
      const end = new RegExp(SCRIPT_END_RE);
      end.lastIndex = cursor;
      const close = end.exec(html);
      // Only replaced scripts discard the original body. Preserve inline scripts verbatim.
      if (replacement !== match[0]) cursor = close ? end.lastIndex : html.length;
      if (!close) break;
      tags.lastIndex = end.lastIndex;
    }
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}

const GLTF_SAFE_BUFFER_DATA_RE = /^data:application\/(?:octet-stream|gltf-buffer)(?:;[^,]*)?,/i;
const GLTF_SAFE_IMAGE_DATA_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif)(?:;[^,]*)?,/i;
const GLTF_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

async function inlineGltfDocument(
  site: Extract<HttpSite, { kind: "model3d" }>,
  body: Buffer,
  cancelled: () => boolean,
): Promise<
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly reason: "unreadable" | "too-large" }
> {
  const text = decodeVerifiedUtf8(body);
  if (text === null) return { ok: false, reason: "unreadable" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "unreadable" };
  }
  const doc = parsed as Record<string, unknown>;
  let totalBytes = body.byteLength;
  const sections: readonly [string, RegExp, boolean][] = [
    ["buffers", GLTF_SAFE_BUFFER_DATA_RE, true],
    ["images", GLTF_SAFE_IMAGE_DATA_RE, false],
  ];
  for (const [key, safeDataRe, isBuffer] of sections) {
    const list = doc[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return { ok: false, reason: "unreadable" };
    for (const entry of list) {
      if (cancelled()) return { ok: false, reason: "unreadable" };
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (item.uri === undefined) continue;
      if (typeof item.uri !== "string") return { ok: false, reason: "unreadable" };
      const uri = item.uri.trim();
      if (!uri) return { ok: false, reason: "unreadable" };
      if (/^data:/i.test(uri)) {
        if (!safeDataRe.test(uri)) return { ok: false, reason: "unreadable" };
        continue;
      }
      if (uri.startsWith("//") || GLTF_SCHEME_RE.test(uri)) {
        return { ok: false, reason: "unreadable" };
      }
      let decodedUri: string;
      try {
        decodedUri = decodeURIComponent(uri);
      } catch {
        return { ok: false, reason: "unreadable" };
      }
      const localPath = LOCAL_PATH_RE.exec(decodedUri)?.[1];
      if (!localPath) return { ok: false, reason: "unreadable" };
      let file: string | null;
      try {
        file = resolveAsset(site, `/${localPath}`);
      } catch {
        return { ok: false, reason: "unreadable" };
      }
      if (!file) return { ok: false, reason: "unreadable" };
      const ext = extname(file).toLowerCase();
      const mime = CONTENT_TYPES.get(ext);
      if (isBuffer) {
        if (ext !== ".bin" || !mime) return { ok: false, reason: "unreadable" };
      } else if (!mime?.startsWith("image/") || ext === ".svg") {
        return { ok: false, reason: "unreadable" };
      }
      const read = await readArtifact(site.root, file, INLINE_LIMIT);
      if (!read.ok) {
        return { ok: false, reason: read.tooLarge ? "too-large" : "unreadable" };
      }
      const encoded = dataUrl(mime, read.body);
      totalBytes += Buffer.byteLength(encoded, "utf8");
      if (totalBytes > INLINE_LIMIT) return { ok: false, reason: "too-large" };
      item.uri = encoded;
    }
  }
  const serialized = Buffer.from(JSON.stringify(doc), "utf8");
  if (serialized.byteLength > INLINE_LIMIT) return { ok: false, reason: "too-large" };
  return { ok: true, body: serialized };
}

let inlineInFlight = 0;
export async function buildInlineArenaPreviews(
  candidates: readonly Candidate[],
  cancelled: () => boolean = () => false,
): Promise<ArenaPreviewResult[]> {
  if (inlineInFlight >= MAX_SESSIONS)
    return candidates.map(({ threadId }) => ({
      threadId,
      kind: "unavailable",
      reason: "unreadable",
    }));
  inlineInFlight++;
  try {
    return await collectInlinePreviews(candidates, cancelled);
  } finally {
    inlineInFlight--;
  }
}

async function collectInlinePreviews(
  candidates: readonly Candidate[],
  cancelled: () => boolean,
): Promise<ArenaPreviewResult[]> {
  const results: ArenaPreviewResult[] = [];
  // Reserve JSON framing and a fallback record for every remaining candidate.
  const fallback = candidates.map(({ threadId }) => ({
    threadId,
    kind: "unavailable",
    reason: "no-worktree",
  }));
  let remaining = 6 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(fallback));
  for (const candidate of candidates) {
    if (cancelled()) return [];
    const { threadId } = candidate;
    const large = { threadId, kind: "unavailable", reason: "too-large" } as const;
    try {
      const discovered = await discoverInline(candidate);
      if (discovered.kind === "unavailable") {
        results.push(discovered);
        continue;
      }
      let result: ArenaPreviewResult;
      if (!isHttpSite(discovered)) {
        result = discovered;
      } else {
        const { entry, modifiedAt, body } = discovered;
        const meta = { threadId, entry, modifiedAt };
        if (discovered.kind === "site") {
          const payload = await inlineDocument(discovered, body.toString("utf8"), cancelled);
          if (payload === null) {
            results.push(large);
            continue;
          }
          result = { ...meta, kind: "site", srcdoc: payload };
        } else if (discovered.kind === "model3d") {
          let payloadBody = body;
          if (discovered.format === "gltf") {
            const inlined = await inlineGltfDocument(discovered, body, cancelled);
            if (!inlined.ok) {
              results.push({ threadId, kind: "unavailable", reason: inlined.reason });
              continue;
            }
            payloadBody = inlined.body;
          }
          const mime = discovered.format === "glb" ? "model/gltf-binary" : "model/gltf+json";
          result = {
            ...meta,
            kind: "model3d",
            format: discovered.format,
            dataUrl: dataUrl(mime, payloadBody),
          };
        } else {
          const mime =
            CONTENT_TYPES.get(extname(entry).toLowerCase()) ??
            (discovered.kind === "video"
              ? "video/mp4"
              : discovered.kind === "audio"
                ? "audio/mpeg"
                : "image/png");
          result = { ...meta, kind: discovered.kind, dataUrl: dataUrl(mime, body) };
        }
      }
      const size = Buffer.byteLength(JSON.stringify(result));
      const extra = size - Buffer.byteLength(JSON.stringify(fallback[results.length]));
      if (size > INLINE_LIMIT || extra > remaining) {
        results.push(large);
        continue;
      }
      remaining -= extra;
      results.push(result);
    } catch {
      results.push({ threadId, kind: "unavailable", reason: "unreadable" });
    }
  }
  return results;
}
