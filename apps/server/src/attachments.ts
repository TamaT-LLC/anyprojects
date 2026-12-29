import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import type { AcpContentBlock } from "@anyprojects/acp-adapters";
import {
  type AttachmentReply,
  type AttachmentRequest,
  MAX_E2EE_MEDIA_CHUNK_BYTES as chunkSize,
  classifyMediaMimeType,
  type EngineCaps,
  isAttachmentImage,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  type PromptAttachment,
  sanitizeAttachmentName,
  validateAttachments,
} from "@anyprojects/contracts";
import type { MainDb } from "./db/main-db.js";
import { casBlobPath } from "./media/cas-store.js";
import { detectVerifiedMediaMime, extractImageDimensionsFromBuffer } from "./media/magic-mime.js";

const MAX_VERIFIED_ENTRIES = 256;
const MAX_DOWNLOAD_CACHE_ENTRIES = 16;
const MAX_DOWNLOAD_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_SINGLE_DOWNLOAD_BYTES = 4 * 1024 * 1024;
const HASH_READ_CHUNK_BYTES = 64 * 1024;
const IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable";
const RANGE_BYTES_PREFIX_RE = /^bytes=(.+)$/i;
const RANGE_EXPLICIT_RE = /^(\d+)-(\d+)$/;
const RANGE_SUFFIX_LENGTH_RE = /^-(\d+)$/;
const RANGE_OPEN_END_RE = /^(\d+)-$/;

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function atomic(path: string, bytes: Buffer, mode: number) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync.native(dir) !== dir) throw new Error("添付保存先が不正です");
  const temp = resolve(dir, randomUUID());
  try {
    writeFileSync(temp, bytes, { flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
async function atomicAsync(path: string, bytes: Buffer, mode: number) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw new Error("添付保存先が不正です");
  const temp = resolve(dir, randomUUID());
  try {
    await writeFile(temp, bytes, { flag: "wx", mode });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}
function parseHttpByteRange(
  rawHeader: string,
  totalBytes: number,
): { readonly ok: true; readonly start: number; readonly end: number } | { readonly ok: false } {
  if (totalBytes <= 0) return { ok: false };
  const prefixMatch = RANGE_BYTES_PREFIX_RE.exec(rawHeader.trim());
  if (!prefixMatch?.[1]) return { ok: false };
  const spec = prefixMatch[1].trim();
  if (spec.length === 0 || spec.includes(",")) return { ok: false };
  const explicit = RANGE_EXPLICIT_RE.exec(spec);
  if (explicit) {
    const start = Number(explicit[1]);
    const end = Number(explicit[2]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= totalBytes
    ) {
      return { ok: false };
    }
    return { ok: true, start, end: Math.min(end, totalBytes - 1) };
  }
  const openEnd = RANGE_OPEN_END_RE.exec(spec);
  if (openEnd) {
    const start = Number(openEnd[1]);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) return { ok: false };
    return { ok: true, start, end: totalBytes - 1 };
  }
  const suffix = RANGE_SUFFIX_LENGTH_RE.exec(spec);
  if (suffix) {
    const suffixLength = Number(suffix[1]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { ok: false };
    return { ok: true, start: Math.max(0, totalBytes - suffixLength), end: totalBytes - 1 };
  }
  return { ok: false };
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
function isClientDisconnected(req: IncomingMessage, res: ServerResponse): boolean {
  return res.closed || res.destroyed || res.writableEnded || req.socket?.destroyed === true;
}
class AttachmentTooLarge extends Error {
  constructor() {
    super("添付サイズの上限を超えました");
  }
}
function disposition(item: PromptAttachment) {
  const fallback = item.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(item.name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${item.kind === "image" ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
class Upload {
  readonly chunks: Buffer[] = [];
  size = 0;
  constructor(
    readonly project: string,
    readonly thread: string,
    readonly name: string,
    readonly mime: string,
  ) {
    if (
      ![project, thread, name, mime].every(
        (v) => typeof v === "string" && v.length > 0 && v.length <= 1024,
      )
    )
      throw new Error("添付先または名前が不正です");
  }
  append(b: Buffer) {
    this.size += b.length;
    if (
      this.size >
      (isAttachmentImage(this.mime) ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES)
    )
      throw new AttachmentTooLarge();
    if (this.chunks.length >= 8192) throw new Error("チャンク数が上限を超えました");
    this.chunks.push(b);
  }
}
export class AttachmentStore {
  readonly root: string;
  private uploads = new Map<object, { id: string; upload: Upload; until: number }>();
  private active = 0;
  private downloads = new Map<string, Buffer>();
  private downloadCacheBytes = 0;
  private collecting: Promise<void> | null = null;
  private readonly blobLocks = new Map<string, Promise<void>>();
  private async withBlobLock<T>(hash: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.blobLocks.get(hash) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prev.then(() => next);
    this.blobLocks.set(hash, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.blobLocks.get(hash) === tail) {
        this.blobLocks.delete(hash);
      }
    }
  }
  constructor(
    dataDir: string,
    private db: MainDb,
  ) {
    this.root = resolve(realpathSync.native(dataDir), "attachments");
  }
  private path(hash: string) {
    return casBlobPath(resolve(this.root, "blobs"), hash);
  }
  // 入力検証と ACP 配信の間に置換・変更があれば再検証する。バイナリは保持しない。
  private readonly verified = new Map<string, string>();
  private markVerified(sha256: string, stamp: string) {
    if (this.verified.has(sha256)) {
      this.verified.delete(sha256);
    } else if (this.verified.size >= MAX_VERIFIED_ENTRIES) {
      const oldest = this.verified.keys().next().value;
      if (oldest !== undefined) this.verified.delete(oldest);
    }
    this.verified.set(sha256, stamp);
  }
  private isVerified(sha256: string, stamp: string): boolean {
    if (this.verified.get(sha256) !== stamp) return false;
    this.verified.delete(sha256);
    this.verified.set(sha256, stamp);
    return true;
  }
  private getCachedDownload(sha256: string): Buffer | undefined {
    const existing = this.downloads.get(sha256);
    if (!existing) return undefined;
    this.downloads.delete(sha256);
    this.downloads.set(sha256, existing);
    return existing;
  }
  private putCachedDownload(sha256: string, bytes: Buffer) {
    if (bytes.byteLength > MAX_CACHED_SINGLE_DOWNLOAD_BYTES) return;
    const existing = this.downloads.get(sha256);
    if (existing) {
      this.downloads.delete(sha256);
      this.downloadCacheBytes -= existing.byteLength;
    }
    while (
      this.downloads.size >= MAX_DOWNLOAD_CACHE_ENTRIES ||
      (this.downloads.size > 0 &&
        this.downloadCacheBytes + bytes.byteLength > MAX_DOWNLOAD_CACHE_BYTES)
    ) {
      const oldestKey = this.downloads.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.downloads.get(oldestKey);
      this.downloads.delete(oldestKey);
      if (evicted) this.downloadCacheBytes -= evicted.byteLength;
    }
    this.downloads.set(sha256, bytes);
    this.downloadCacheBytes += bytes.byteLength;
  }
  private deleteCachedDownload(sha256: string) {
    const existing = this.downloads.get(sha256);
    if (!existing) return;
    this.downloads.delete(sha256);
    this.downloadCacheBytes -= existing.byteLength;
  }
  private async verifyAndOpenAsync(
    item: PromptAttachment,
  ): Promise<{ readonly fh: FileHandle; readonly stamp: string }> {
    const filePath = this.path(item.sha256);
    if ((await realpath(filePath)) !== filePath) throw new Error("添付の保存先が不正です");
    const fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let keepOpen = false;
    try {
      const fingerprint = async () => {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile() || st.size !== BigInt(item.byteLength))
          throw new Error("添付が破損しています");
        return [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(":");
      };
      const stamp = await fingerprint();
      if (!this.isVerified(item.sha256, stamp)) {
        const hash = createHash("sha256");
        const scratch = Buffer.allocUnsafe(
          Math.min(Math.max(item.byteLength, 1), HASH_READ_CHUNK_BYTES),
        );
        let offset = 0;
        while (offset < item.byteLength) {
          const { bytesRead } = await fh.read(
            scratch,
            0,
            Math.min(scratch.byteLength, item.byteLength - offset),
            offset,
          );
          if (bytesRead === 0) throw new Error("添付が破損しています");
          hash.update(bytesRead === scratch.byteLength ? scratch : scratch.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if ((await fingerprint()) !== stamp || hash.digest("hex") !== item.sha256)
          throw new Error("添付が破損しています");
        this.markVerified(item.sha256, stamp);
      }
      keepOpen = true;
      return { fh, stamp };
    } finally {
      if (!keepOpen) await fh.close().catch(() => undefined);
    }
  }
  private async readAsync(item: PromptAttachment): Promise<Buffer> {
    const filePath = this.path(item.sha256);
    if ((await realpath(filePath)) !== filePath) throw new Error("添付の保存先が不正です");
    const fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fingerprint = async () => {
        const st = await fh.stat({ bigint: true });
        if (!st.isFile() || st.size !== BigInt(item.byteLength))
          throw new Error("添付が破損しています");
        return [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(":");
      };
      const stamp = await fingerprint();
      const checked = this.isVerified(item.sha256, stamp);
      const bytes = Buffer.allocUnsafe(item.byteLength);
      let offset = 0;
      while (offset < item.byteLength) {
        const { bytesRead } = await fh.read(bytes, offset, item.byteLength - offset, offset);
        if (bytesRead === 0) throw new Error("添付が破損しています");
        offset += bytesRead;
      }
      if ((await fingerprint()) !== stamp || (!checked && digest(bytes) !== item.sha256))
        throw new Error("添付が破損しています");
      if (!checked) this.markVerified(item.sha256, stamp);
      return bytes;
    } finally {
      await fh.close().catch(() => undefined);
    }
  }
  private async readRangeAsync(
    item: PromptAttachment,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    const { fh, stamp } = await this.verifyAndOpenAsync(item);
    try {
      const out = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await fh.read(out, read, length - read, offset + read);
        if (bytesRead === 0) throw new Error("添付が破損しています");
        read += bytesRead;
      }
      const st = await fh.stat({ bigint: true });
      const currentStamp = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(":");
      if (!st.isFile() || currentStamp !== stamp) throw new Error("添付が破損しています");
      return out;
    } finally {
      await fh.close().catch(() => undefined);
    }
  }
  read(item: PromptAttachment): Buffer;
  read(item: PromptAttachment, verifyOnly: true): undefined;
  read(item: PromptAttachment, verifyOnly = false): Buffer | undefined {
    const path = this.path(item.sha256);
    if (realpathSync.native(path) !== path) throw new Error("添付の保存先が不正です");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fingerprint = () => {
        const stat = fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.size !== BigInt(item.byteLength))
          throw new Error("添付が破損しています");
        return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
      };
      const stamp = fingerprint();
      const checked = this.isVerified(item.sha256, stamp);
      if (checked && verifyOnly) return;
      const bytes = readFileSync(fd);
      if (fingerprint() !== stamp || (!checked && digest(bytes) !== item.sha256))
        throw new Error("添付が破損しています");
      if (!checked) this.markVerified(item.sha256, stamp);
      return verifyOnly ? undefined : bytes;
    } finally {
      closeSync(fd);
    }
  }
  async save(
    project: string,
    thread: string,
    name: string,
    mime: string,
    bytes: Buffer,
  ): Promise<PromptAttachment> {
    if (bytes.length > MAX_FILE_ATTACHMENT_BYTES) throw new AttachmentTooLarge();
    const safeName = sanitizeAttachmentName(name);
    const svg = mime === "image/svg+xml" || name.toLowerCase().endsWith(".svg");
    const imageMatch = svg ? null : detectVerifiedMediaMime(bytes.subarray(0, 65536));
    const image =
      imageMatch?.kind === "image" && isAttachmentImage(imageMatch.mimeType)
        ? imageMatch.mimeType
        : null;
    if (image && bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) throw new AttachmentTooLarge();
    if (!svg && isAttachmentImage(mime) && image !== mime)
      throw new Error("画像形式が一致しません");
    const mediaMatch =
      svg || image ? null : detectVerifiedMediaMime(bytes.subarray(0, 65536), safeName);
    const verifiedMediaKind =
      mediaMatch?.kind === "audio" ? "audio" : mediaMatch?.kind === "video" ? "video" : null;
    const verifiedMediaMime = verifiedMediaKind && mediaMatch ? mediaMatch.mimeType : null;
    const declaredMediaKind = classifyMediaMimeType(mime);
    const fallbackMime =
      declaredMediaKind === "audio" || declaredMediaKind === "video"
        ? "application/octet-stream"
        : /^[\w.+-]+\/[\w.+-]+$/.test(mime)
          ? mime
          : "application/octet-stream";
    const mimeType = svg ? "image/svg+xml" : (image ?? verifiedMediaMime ?? fallbackMime);
    const byteLength = bytes.length;
    validateAttachments([{ mimeType, byteLength }]);
    const dimensions = image ? await extractImageDimensionsFromBuffer(bytes, image) : null;
    if (dimensions && (!dimensions.ok || !dimensions.dimensions))
      throw new Error(dimensions.ok ? "画像の寸法が不正です" : dimensions.reason);
    const info = dimensions?.ok ? dimensions.dimensions : null;
    const item: PromptAttachment = {
      id: randomUUID(),
      name: safeName,
      sha256: digest(bytes),
      mimeType,
      byteLength,
      kind: image ? "image" : "file",
      ...(verifiedMediaKind ? { verifiedMediaKind } : {}),
      ...(info ? { width: info.width, height: info.height } : {}),
    };
    await this.withBlobLock(item.sha256, async () => {
      const sql = this.db.writer;
      if (
        sql
          .prepare(
            "SELECT COUNT(*) FROM prompt_attachments HAVING COUNT(*) >= 10000 OR SUM(size)+? > 2147483648",
          )
          .get(byteLength)
      )
        throw new Error("添付容量が不足しています");
      await atomicAsync(this.path(item.sha256), bytes, 0o600);
      sql
        .prepare(
          "INSERT INTO prompt_attachments(id,project,thread,meta,hash,size,updated) VALUES(?,?,?,?,?,?,?)",
        )
        .run(item.id, project, thread, JSON.stringify(item), item.sha256, byteLength, Date.now());
    });
    return item;
  }
  lookup(project: string, thread: string, id: string) {
    const meta = this.db.writer
      .prepare("SELECT meta FROM prompt_attachments WHERE id=? AND project=? AND thread=?")
      .pluck()
      .get(id, project, thread);
    if (typeof meta !== "string") throw new Error("添付を参照できません");
    return JSON.parse(meta) as PromptAttachment;
  }
  verify(project: string, thread: string, items: readonly PromptAttachment[]) {
    validateAttachments(items);
    const verified = items.map((input) => {
      const item = this.lookup(project, thread, input.id);
      if (input.sha256 !== item.sha256) throw new Error("添付の照合に失敗しました");
      return item;
    });
    validateAttachments(verified);
    for (const item of verified) {
      this.read(item, true);
      this.db.writer
        .prepare("UPDATE prompt_attachments SET updated=? WHERE id=?")
        .run(Date.now(), item.id);
    }
    return verified;
  }
  async collect(now = Date.now()): Promise<void> {
    if (this.collecting) {
      await this.collecting;
      return;
    }
    const task = this.collectInternal(now).finally(() => {
      if (this.collecting === task) this.collecting = null;
    });
    this.collecting = task;
    await task;
  }
  private async collectInternal(now: number): Promise<void> {
    for (const [client, u] of this.uploads) if (u.until < now) this.uploads.delete(client);
    const cutoff = now - 86400000;
    const sql = this.db.writer;
    if (!sql.open) return;
    sql
      .prepare(
        "DELETE FROM prompt_attachments WHERE updated<? AND id NOT IN (SELECT json_extract(j.value,'$.id') FROM messages m,json_each(m.attachments_json) j WHERE m.attachments_json IS NOT NULL UNION ALL SELECT json_extract(j.value,'$.id') FROM threads t,json_each(t.queued_prompt_json,'$.attachments') j WHERE t.queued_prompt_json IS NOT NULL)",
      )
      .run(cutoff);
    const staged = resolve(this.root, "staged");
    await mkdir(staged, { recursive: true, mode: 0o700 });
    if ((await realpath(staged)) === staged) {
      if (!sql.open) return;
      // 1 登録につき最大 1 コピー。登録の論理容量上限と同じ 2 GiB が上限。
      const active = new Set(
        sql
          .prepare(
            "SELECT DISTINCT thread_id FROM turns WHERE status IN ('requested','dispatched','streaming')",
          )
          .pluck()
          .all(),
      );
      const owner = sql.prepare("SELECT thread FROM prompt_attachments WHERE id=?").pluck();
      for (const dir of await readdir(staged, { withFileTypes: true })) {
        if (!dir.isDirectory() || !/^[a-f0-9-]{36}$/.test(dir.name)) continue;
        if (!sql.open) return;
        const entryPath = resolve(staged, dir.name);
        const thread = owner.get(dir.name);
        if (!thread) {
          await rm(entryPath, { recursive: true, force: true });
          continue;
        }
        const entryStat = await stat(entryPath).catch(() => null);
        if (entryStat && entryStat.mtimeMs < cutoff && !active.has(thread))
          await rm(entryPath, { recursive: true, force: true });
      }
    }
    const root = resolve(this.root, "blobs");
    await mkdir(root, { recursive: true, mode: 0o700 });
    if ((await realpath(root)) !== root) return;
    if (!sql.open) return;
    const exists = sql.prepare("SELECT 1 FROM prompt_attachments WHERE hash=? LIMIT 1");
    for (const dir of await readdir(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const entry of await readdir(resolve(root, dir.name), { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!sql.open) return;
        const hash = entry.name;
        const entryPath = resolve(root, dir.name, hash);
        await this.withBlobLock(hash, async () => {
          if (!sql.open) return;
          const entryStat = await stat(entryPath).catch(() => null);
          if (entryStat && entryStat.mtimeMs < cutoff && !exists.get(hash)) {
            await rm(entryPath, { force: true });
            this.deleteCachedDownload(hash);
            this.verified.delete(hash);
          }
        });
      }
    }
  }
  private commit(u: Upload) {
    return this.save(u.project, u.thread, u.name, u.mime, Buffer.concat(u.chunks));
  }
  async request(client: object, r: AttachmentRequest): Promise<AttachmentReply> {
    const reply = { t: "attachment.result" as const, requestId: r.requestId };
    try {
      const { projectId: p, threadId: t, id, offset } = r;
      if (typeof id !== "string" || !id || id.length > 128) throw new Error("Invalid id");
      if (r.op === "read") {
        const item = this.lookup(p, t, id);
        if (
          offset === undefined ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset > item.byteLength
        )
          throw new Error("Invalid offset");
        const len = Math.min(chunkSize, item.byteLength - offset);
        let data: string;
        if (len === 0) {
          data = "";
        } else if (item.byteLength <= MAX_CACHED_SINGLE_DOWNLOAD_BYTES) {
          let bytes = this.getCachedDownload(item.sha256);
          if (!bytes) {
            bytes = await this.readAsync(item);
            this.putCachedDownload(item.sha256, bytes);
          }
          data = bytes.subarray(offset, offset + len).toString("base64");
        } else {
          const slice = await this.readRangeAsync(item, offset, len);
          data = slice.toString("base64");
        }
        return { ...reply, data };
      }
      if (r.op === "begin") {
        if (this.uploads.size + this.active >= 6) throw new Error("添付処理が混み合っています");
        this.uploads.set(client, {
          id,
          upload: new Upload(p, t, r.name ?? "", r.mimeType ?? "application/octet-stream"),
          until: Date.now() + 300000,
        });
        return reply;
      }
      const entry = this.uploads.get(client);
      if (
        !entry ||
        entry.id !== id ||
        entry.until < Date.now() ||
        entry.upload.project !== p ||
        entry.upload.thread !== t ||
        offset !== entry.upload.size
      )
        throw new Error("添付転送が無効です");
      if (r.op === "finish") {
        this.uploads.delete(client);
        this.active++;
        try {
          return { ...reply, item: await this.commit(entry.upload) };
        } finally {
          this.active--;
        }
      }
      if (r.op !== "chunk" || typeof r.data !== "string" || r.data.length > 43692)
        throw new Error("Invalid chunk");
      const b = Buffer.from(r.data, "base64");
      if (!b.length || b.length > chunkSize || b.toString("base64") !== r.data)
        throw new Error("Invalid chunk");
      entry.upload.append(b);
      entry.until = Date.now() + 300000;
      return reply;
    } catch (e) {
      if (r.op !== "read") this.uploads.delete(client);
      return { ...reply, error: e instanceof Error ? e.message : "添付に失敗しました" };
    }
  }
  release(client: object) {
    this.uploads.delete(client);
  }
  async http(req: IncomingMessage, res: ServerResponse, url: URL) {
    const q = url.searchParams,
      p = q.get("projectId") ?? "",
      t = q.get("threadId") ?? "";
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Cache-Control", "no-store");
    try {
      if (req.method === "POST") {
        if (this.active + this.uploads.size >= 6) {
          res.writeHead(429).end();
          return;
        }
        const u = new Upload(
          p,
          t,
          q.get("filename") ?? "",
          q.get("mimeType") ?? req.headers["content-type"] ?? "application/octet-stream",
        );
        this.active++;
        try {
          if (
            Number(req.headers["content-length"]) >
            (isAttachmentImage(u.mime) ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES)
          ) {
            throw new AttachmentTooLarge();
          }
          for await (const b of req.iterator({ destroyOnReturn: false })) u.append(b);
          const item = await this.commit(u);
          if (isClientDisconnected(req, res)) return;
          res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(item));
        } finally {
          this.active--;
        }
      } else if (req.method === "GET" || req.method === "HEAD") {
        if (isClientDisconnected(req, res)) return;
        const item = this.lookup(p, t, q.get("id") ?? "");
        const { fh } = await this.verifyAndOpenAsync(item);
        let handedOff = false;
        try {
          if (isClientDisconnected(req, res)) return;
          const etag = `"${item.sha256}"`;
          const baseHeaders: Record<string, string | number> = {
            "content-type": item.mimeType,
            "content-disposition": disposition(item),
            "accept-ranges": "bytes",
            etag,
            "cache-control": IMMUTABLE_CACHE_CONTROL,
          };
          if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
            res.writeHead(304, {
              "content-disposition": disposition(item),
              etag,
              "cache-control": IMMUTABLE_CACHE_CONTROL,
            });
            res.end();
            return;
          }
          const rangeHeader = req.headers.range;
          let statusCode = 200;
          let start = 0;
          let end = item.byteLength > 0 ? item.byteLength - 1 : -1;
          if (rangeHeader !== undefined) {
            const parsedRange = parseHttpByteRange(rangeHeader, item.byteLength);
            if (!parsedRange.ok) {
              res.writeHead(416, {
                "content-range": `bytes */${item.byteLength}`,
                "accept-ranges": "bytes",
              });
              res.end();
              return;
            }
            statusCode = 206;
            start = parsedRange.start;
            end = parsedRange.end;
          }
          const contentLength = item.byteLength === 0 ? 0 : end - start + 1;
          const headers: Record<string, string | number> = {
            ...baseHeaders,
            "content-length": contentLength,
            ...(statusCode === 206
              ? { "content-range": `bytes ${start}-${end}/${item.byteLength}` }
              : {}),
          };
          if (req.method === "HEAD" || item.byteLength === 0) {
            res.writeHead(statusCode, headers).end();
            return;
          }
          const stream = fh.createReadStream({ start, end, autoClose: true });
          handedOff = true;
          res.writeHead(statusCode, headers);
          try {
            await pipeline(stream, res);
          } catch {
            if (!stream.destroyed) stream.destroy();
            if (!res.destroyed) res.destroy();
          }
        } finally {
          if (!handedOff) await fh.close().catch(() => undefined);
        }
      } else res.writeHead(405, { allow: "GET, HEAD, POST" }).end();
    } catch (error) {
      if (error instanceof AttachmentTooLarge) {
        req.pause();
        if (!res.headersSent && !res.destroyed)
          res.writeHead(413, { Connection: "close" }).end(() => req.destroy());
        else req.destroy();
        return;
      }
      if (isClientDisconnected(req, res)) return;
      if (!res.headersSent) {
        res
          .writeHead(req.method === "GET" || req.method === "HEAD" ? 404 : 400)
          .end("Invalid attachment");
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  }
  stagePath(item: PromptAttachment) {
    if (!/^[a-f0-9-]{36}$/.test(item.id)) throw new Error("Invalid id");
    return resolve(this.root, "staged", item.id, sanitizeAttachmentName(item.name));
  }
  blocks(items: readonly PromptAttachment[], caps: EngineCaps["promptCapabilities"]) {
    const blocks: AcpContentBlock[] = [];
    for (const item of items) {
      const bytes = this.read(item);
      const label = JSON.stringify([item.name, item.mimeType, item.byteLength]);
      if (item.kind === "image" && caps?.image) {
        blocks.push(
          { type: "text", text: `添付画像 ${label}` },
          { type: "image", mimeType: item.mimeType, data: bytes.toString("base64") },
        );
      } else {
        const path = this.stagePath(item);
        atomic(path, bytes, 0o444);
        blocks.push({
          type: "text",
          text: `読み取り専用の添付 ${label} ${JSON.stringify(path)}`,
        });
        if (caps?.embeddedContext && bytes.length <= 65536 && !bytes.includes(0)) {
          const text = bytes.toString("utf8");
          if (Buffer.from(text).equals(bytes))
            blocks.push({
              type: "resource",
              resource: { uri: pathToFileURL(path).href, mimeType: "text/plain", text },
            });
        }
      }
    }
    return blocks;
  }
}
