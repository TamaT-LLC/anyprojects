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

// Only web artifacts, never a general-purpose file server or project runner.
const ENTRY_POINTS = [
  "preview.html",
  "preview/index.html",
  "dist/index.html",
  "build/index.html",
  "out/index.html",
  "apps/web/dist/index.html",
  "web/dist/index.html",
  "preview.png",
  "preview.webp",
  "preview.jpg",
  "index.html",
];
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
  }),
);
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 12;
const DISCOVER_HTML_CHUNK_BYTES = 64 * 1024;
const DISCOVER_HTML_OVERLAP_CHARS = 512;
const DISCOVER_IMAGE_HEADER_BYTES = 64;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DISALLOWED_PATH_CHARS_RE = /[\\?#:]/;
const UNBUILT_SOURCE_SCRIPT_RE =
  /<script\b[^>]*\bsrc\s*=\s*["']?(?:\.?\/?src\/|[^"'\s>]*\.(?:tsx?|jsx|vue|svelte)\b)/i;
const ROOT_ASSET_ALLOWED_RE =
  /^(?:(?:assets|static|css|js|images|fonts|media)\/|(?:styles?|main|index|app|script|preview)\.(?:css|m?js)$|[^/]+\.(?:png|webp|gif|ico|jpe?g|avif|svg)$)/i;
const DOCTYPE_PREFIX_RE = /^(\s*(?:<!doctype\s+[^>]*>)?)/i;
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

interface Site {
  readonly root: string;
  readonly entry: string;
  readonly kind: "site" | "image";
  readonly modifiedAt: number;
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

async function openVerifiedArtifact(root: string, path: string, maxBytes = MAX_BYTES) {
  if (!allowedPath(path)) return { ok: false as const, missing: false };
  const res = await openVerifiedFile({
    rootDir: root,
    relativePath: path,
    maxBytes: path.endsWith(".html") ? Math.min(maxBytes, MAX_HTML_BYTES) : maxBytes,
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

async function readArtifact(root: string, path: string, maxBytes = MAX_BYTES) {
  const opened = await openVerifiedArtifact(root, path, maxBytes);
  if (!opened.ok) {
    return opened;
  }
  const { handle, stat } = opened;
  try {
    const body = await readHandleExact(handle, stat.size);
    if (!body) return { ok: false as const, missing: false };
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

type Unavailable = Extract<ArenaPreviewResult, { kind: "unavailable" }>;
async function discoverSite({ threadId, worktreePath }: Candidate): Promise<Site | Unavailable> {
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
        const kind = entry.endsWith(".html") ? "site" : "image";
        const opened = await openVerifiedArtifact(root, entry, MAX_BYTES);
        if (!opened.ok) {
          if (!opened.missing) {
            reason = "unreadable";
          }
          continue;
        }
        const { handle, stat } = opened;
        try {
          if (kind === "site") {
            if (await containsUnbuiltSourceScript(handle, stat.size)) {
              reason = "build";
              continue;
            }
          } else {
            const probeLen = Math.min(stat.size, DISCOVER_IMAGE_HEADER_BYTES);
            const probe = Buffer.allocUnsafe(probeLen);
            const { bytesRead } = await handle.read(probe, 0, probeLen, 0);
            if (bytesRead === 0) {
              reason = "unreadable";
              continue;
            }
          }
          return { kind, root, entry, modifiedAt: stat.mtimeMs };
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
}: Candidate): Promise<(Site & { body: Buffer }) | Unavailable> {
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
        const kind = entry.endsWith(".html") ? "site" : "image";
        const artifact = await readArtifact(root, entry, INLINE_LIMIT);
        if (!artifact.ok) {
          if (artifact.tooLarge) return unavailable("too-large");
          if (!artifact.missing) {
            reason = "unreadable";
          }
          continue;
        }
        if (kind === "site" && UNBUILT_SOURCE_SCRIPT_RE.test(artifact.body.toString("utf8"))) {
          reason = "build";
          continue;
        }
        return { kind, root, entry, modifiedAt: artifact.modifiedAt, body: artifact.body };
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

function resolveAsset(site: Site, url: string): string | null {
  if (!url.startsWith("/") || url.startsWith("//")) return null;
  const path = decodeURIComponent(url.slice(1).split("?")[0] ?? "");
  if (!path || path === basename(site.entry)) return site.entry;
  if (site.kind === "image" || !allowedPath(path)) return null;
  const dir = dirname(site.entry);
  // A root-level preview is not a license to traverse repository source.
  if (dir === "." && !ROOT_ASSET_ALLOWED_RE.test(path)) return null;
  return join(dir, path);
}

function fail(res: ServerResponse, status = 404): void {
  res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "text/plain" });
  res.end("Preview unavailable");
}

const BRIDGE_BYTE_LENGTH = Buffer.byteLength(BRIDGE, "utf8");

function createHandleReadStream(handle: FileHandle, totalBytes: number): Readable {
  let cursor = 0;
  let reading = false;
  let activeHandle: FileHandle | null = handle;
  return new Readable({
    async read() {
      if (reading || !activeHandle || this.destroyed) return;
      if (cursor >= totalBytes) {
        this.push(null);
        return;
      }
      reading = true;
      const currentHandle = activeHandle;
      try {
        const toRead = Math.min(STREAM_CHUNK_BYTES, totalBytes - cursor);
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

async function respond(req: IncomingMessage, res: ServerResponse, site: Site, host: string) {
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
    const policy = [
      "sandbox allow-scripts",
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors http://localhost:* http://127.0.0.1:* file:",
      `script-src 'unsafe-inline' ${origin}`,
      `style-src 'unsafe-inline' ${origin}`,
      `img-src data: blob: ${origin}`,
      `font-src data: ${origin}`,
      `connect-src ${origin}`,
    ];
    const baseHeaders: Record<string, string | number> = {
      "Content-Security-Policy": policy.join("; "),
      "Access-Control-Allow-Origin": "null",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "private, no-cache",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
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
    const headers: Record<string, string | number> = {
      ...baseHeaders,
      "Content-Type": type,
      "Content-Length": stat.size,
    };
    if (isHead) {
      res.writeHead(200, headers);
      res.end();
      return;
    }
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
  private readonly sites = new Map<string, Site>();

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

  async start(): Promise<(Unavailable | Extract<ArenaPreviewResult, { url: string }>)[]> {
    const results = await Promise.all(this.candidates.map((candidate) => discoverSite(candidate)));
    if (this.closed) return [];
    if (results.every((entry): entry is Unavailable => entry.kind === "unavailable"))
      return results;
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
    return results.map((site, index) => {
      if (site.kind === "unavailable") return site;
      const host = `${randomBytes(16).toString("hex")}.localhost:${address.port}`;
      this.sites.set(host, {
        kind: site.kind,
        root: site.root,
        entry: site.entry,
        modifiedAt: site.modifiedAt,
      });
      return {
        threadId: this.candidates[index]?.threadId ?? "",
        kind: site.kind,
        url: `http://${host}/`,
        entry: site.entry,
        modifiedAt: site.modifiedAt,
      };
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
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'\">";
const TAG_RE = /<(base|link|script|img|meta)(?=[\s/>])(?:[^'"<>]|"[^"<]*"|'[^'<]*')*>/gi;
const ATTR_RE = /(?<!\s)\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
const SELF_CLOSING_RE = /(?<!\s)\s*\/>$/;
const SCRIPT_END_RE = /<\/script\s*>/gi;
const LOCAL_PATH_RE = /^(?!\/\/)(?:\.\/|\/)?([^/:\\?#]+(?:\/[^/:\\?#]+)*)(?:[?#].*)?$/;
function dataUrl(type: string, body: Buffer) {
  return `data:${type};base64,${body.toString("base64")}`;
}

async function inlineTag(site: Site, tag: string, name: string): Promise<string | null> {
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
  const expected = name === "img" ? "image/" : name === "link" ? "text/css" : "text/javascript";
  if (!type?.startsWith(expected)) return tag;
  const read = await readArtifact(site.root, file, INLINE_LIMIT);
  if (!read.ok) return read.tooLarge ? null : tag;
  if (name === "img") return tag.replace(attr.raw, () => ` src="${dataUrl(type, read.body)}"`);
  const code = read.body.toString("utf8");
  if (name === "link")
    return `<style>${code.replace(/<\/style/gi, (m) => `<\\/${m.slice(2)}`)}</style>`;
  const opening = start.replace(attr.raw, () => "");
  const escaped = code.replace(/<\/script/gi, (m) => `<\\/${m.slice(2)}`);
  return `${opening}${escaped}</script>`;
}

async function inlineDocument(
  site: Site,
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
      const site = await discoverInline(candidate);
      if (site.kind === "unavailable") {
        results.push(site);
        continue;
      }
      const { entry, modifiedAt, body } = site;
      const meta = { threadId, entry, modifiedAt };
      const payload =
        site.kind === "image"
          ? dataUrl(CONTENT_TYPES.get(extname(entry)) ?? "image/png", body)
          : await inlineDocument(site, body.toString("utf8"), cancelled);
      if (payload === null) {
        results.push(large);
        continue;
      }
      const result: ArenaPreviewResult =
        site.kind === "site"
          ? { ...meta, kind: "site", srcdoc: payload }
          : { ...meta, kind: "image", dataUrl: payload };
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
