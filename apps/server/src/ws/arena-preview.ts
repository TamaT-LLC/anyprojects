import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ArenaPreviewResult } from "@anyprojects/contracts";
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
    const valid =
      thread?.role === "worker" &&
      thread.origin === "arena" &&
      thread.projectId === projectId &&
      thread.arenaGroupId === arenaId &&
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

async function openVerifiedArtifact(root: string, path: string) {
  if (!allowedPath(path)) return null;
  const absolute = join(root, path);
  // The root is already canonical. Check the path on both sides of open, including
  // directory symlinks, and compare the inode to reject replacements during open.
  if ((await realpath(absolute)) !== absolute) return null;
  const handle = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let keepOpen = false;
  try {
    const stat = await handle.stat();
    const max = path.endsWith(".html") ? MAX_HTML_BYTES : MAX_BYTES;
    if (!stat.isFile() || stat.size < 1 || stat.size > max || stat.nlink !== 1) return null;
    const current = await lstat(absolute);
    if (
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      (await realpath(absolute)) !== absolute
    ) {
      return null;
    }
    keepOpen = true;
    return { handle, stat };
  } finally {
    if (!keepOpen) {
      await handle.close();
    }
  }
}

async function readArtifact(root: string, path: string) {
  const opened = await openVerifiedArtifact(root, path);
  if (!opened) return null;
  const { handle, stat } = opened;
  try {
    const body = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < body.length) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    return { body, modifiedAt: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function statArtifact(root: string, path: string) {
  const opened = await openVerifiedArtifact(root, path);
  if (!opened) return null;
  const { handle, stat } = opened;
  await handle.close();
  return { modifiedAt: stat.mtimeMs };
}

type Unavailable = Extract<ArenaPreviewResult, { kind: "unavailable" }>;
async function discover({ threadId, worktreePath }: Candidate): Promise<Site | Unavailable> {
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
        const artifact = await readArtifact(root, entry);
        if (!artifact) {
          reason = "unreadable";
          continue;
        }
        if (kind === "site" && UNBUILT_SOURCE_SCRIPT_RE.test(artifact.body.toString("utf8"))) {
          reason = "build";
          continue;
        }
        return { kind, root, entry, modifiedAt: artifact.modifiedAt };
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

async function respond(req: IncomingMessage, res: ServerResponse, site: Site, host: string) {
  const path = resolveAsset(site, req.url ?? "");
  if (!path) return fail(res);
  const isHead = req.method === "HEAD";
  const body = isHead
    ? (await statArtifact(site.root, path))
      ? null
      : undefined
    : (await readArtifact(site.root, path))?.body;
  if (body === undefined) return fail(res);
  const origin = `http://${host}`;
  const type = CONTENT_TYPES.get(extname(path).toLowerCase()) ?? "application/octet-stream";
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
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Security-Policy": policy.join("; "),
    "Access-Control-Allow-Origin": "null",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (body === null) return res.end();
  if (type.startsWith("text/html")) {
    const html = body.toString("utf8");
    res.end(html.replace(DOCTYPE_PREFIX_RE, (_, prefix: string) => prefix + BRIDGE));
  } else {
    res.end(body);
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

  isCurrent(state: OrchestratorState, projectId: string): boolean {
    const next = previewCandidates(state, projectId, this.arenaId);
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

  async start(): Promise<ArenaPreviewResult[]> {
    const results = await Promise.all(this.candidates.map(discover));
    if (this.closed) return [];
    if (results.every((entry): entry is Unavailable => entry.kind === "unavailable"))
      return results;
    const failed = (): ArenaPreviewResult[] =>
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
      this.sites.set(host, site);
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
