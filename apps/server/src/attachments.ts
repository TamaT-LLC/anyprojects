import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AcpContentBlock } from "@anyprojects/acp-adapters";
import {
  type AttachmentReply,
  type AttachmentRequest,
  MAX_E2EE_MEDIA_CHUNK_BYTES as chunkSize,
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

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function atomic(path: string, bytes: Buffer, mode: number) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Error("添付保存先が不正です");
  const temp = resolve(dir, randomUUID());
  try {
    writeFileSync(temp, bytes, { flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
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
  constructor(
    dataDir: string,
    private db: MainDb,
  ) {
    this.root = resolve(realpathSync(dataDir), "attachments");
  }
  private path(hash: string) {
    return casBlobPath(resolve(this.root, "blobs"), hash);
  }
  // 入力検証と ACP 配信の間に置換・変更があれば再検証する。バイナリは保持しない。
  private readonly verified = new Map<string, string>();
  read(item: PromptAttachment): Buffer;
  read(item: PromptAttachment, verifyOnly: true): undefined;
  read(item: PromptAttachment, verifyOnly = false): Buffer | undefined {
    const path = this.path(item.sha256);
    if (realpathSync(path) !== path) throw new Error("添付の保存先が不正です");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fingerprint = () => {
        const stat = fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.size !== BigInt(item.byteLength))
          throw new Error("添付が破損しています");
        return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
      };
      const stamp = fingerprint();
      const checked = this.verified.get(item.sha256) === stamp;
      if (checked && verifyOnly) return;
      const bytes = readFileSync(fd);
      if (fingerprint() !== stamp || (!checked && digest(bytes) !== item.sha256))
        throw new Error("添付が破損しています");
      if (!checked) {
        if (this.verified.size >= 256) this.verified.clear();
        this.verified.set(item.sha256, stamp);
      }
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
    const svg = mime === "image/svg+xml" || name.toLowerCase().endsWith(".svg");
    const match = svg ? null : detectVerifiedMediaMime(bytes.subarray(0, 65536));
    const image =
      match?.kind === "image" && isAttachmentImage(match.mimeType) ? match.mimeType : null;
    if (image && bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) throw new AttachmentTooLarge();
    if (!svg && isAttachmentImage(mime) && image !== mime)
      throw new Error("画像形式が一致しません");
    const mimeType = svg
      ? "image/svg+xml"
      : (image ?? (/^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream"));
    const byteLength = bytes.length;
    validateAttachments([{ mimeType, byteLength }]);
    const dimensions = image ? await extractImageDimensionsFromBuffer(bytes, image) : null;
    if (dimensions && (!dimensions.ok || !dimensions.dimensions))
      throw new Error(dimensions.ok ? "画像の寸法が不正です" : dimensions.reason);
    const info = dimensions?.ok ? dimensions.dimensions : null;
    const item: PromptAttachment = {
      id: randomUUID(),
      name: sanitizeAttachmentName(name),
      sha256: digest(bytes),
      mimeType,
      byteLength,
      kind: image ? "image" : "file",
      ...(info ? { width: info.width, height: info.height } : {}),
    };
    const sql = this.db.writer;
    if (
      sql
        .prepare(
          "SELECT COUNT(*) FROM prompt_attachments HAVING COUNT(*) >= 10000 OR SUM(size)+? > 2147483648",
        )
        .get(byteLength)
    )
      throw new Error("添付容量が不足しています");
    atomic(this.path(item.sha256), bytes, 0o600);
    sql
      .prepare(
        "INSERT INTO prompt_attachments(id,project,thread,meta,hash,size,updated) VALUES(?,?,?,?,?,?,?)",
      )
      .run(item.id, project, thread, JSON.stringify(item), item.sha256, byteLength, Date.now());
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
  collect(now = Date.now()) {
    for (const [client, u] of this.uploads) if (u.until < now) this.uploads.delete(client);
    this.downloads.clear();
    this.verified.clear();
    const cutoff = now - 86400000;
    const sql = this.db.writer;
    sql
      .prepare(
        "DELETE FROM prompt_attachments WHERE updated<? AND id NOT IN (SELECT json_extract(j.value,'$.id') FROM messages m,json_each(m.attachments_json) j WHERE m.attachments_json IS NOT NULL)",
      )
      .run(cutoff);
    const staged = resolve(this.root, "staged");
    mkdirSync(staged, { recursive: true, mode: 0o700 });
    if (realpathSync(staged) === staged) {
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
      for (const dir of readdirSync(staged, { withFileTypes: true })) {
        if (!dir.isDirectory() || !/^[a-f0-9-]{36}$/.test(dir.name)) continue;
        const path = resolve(staged, dir.name);
        const thread = owner.get(dir.name);
        if (!thread || (statSync(path).mtimeMs < cutoff && !active.has(thread)))
          rmSync(path, { recursive: true, force: true });
      }
    }
    const root = resolve(this.root, "blobs");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (realpathSync(root) !== root) return;
    const exists = sql.prepare("SELECT 1 FROM prompt_attachments WHERE hash=? LIMIT 1");
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const entry of readdirSync(resolve(root, dir.name), { withFileTypes: true })) {
        const path = resolve(root, dir.name, entry.name);
        if (entry.isFile() && !exists.get(entry.name) && statSync(path).mtimeMs < cutoff)
          rmSync(path);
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
        let cached = this.downloads.get(id);
        if (!cached || cached.id !== id) {
          if (this.downloads.size >= 4) this.downloads.clear();
          cached = { id, bytes: this.read(item) };
          this.downloads.set(id, cached);
        }
        const data = cached.bytes.subarray(offset, offset + chunkSize).toString("base64");
        if (offset + chunkSize >= item.byteLength) this.downloads.delete(id);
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
  private downloads = new Map<string, { id: string; bytes: Buffer }>();
  release(client: object) {
    this.uploads.delete(client);
    this.downloads.clear();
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
          res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(item));
        } finally {
          this.active--;
        }
      } else if (req.method === "GET") {
        const item = this.lookup(p, t, q.get("id") ?? "");
        const bytes = this.read(item);
        res
          .writeHead(200, {
            "content-type": item.mimeType,
            "content-disposition": disposition(item),
          })
          .end(bytes);
      } else res.writeHead(405).end();
    } catch (error) {
      if (error instanceof AttachmentTooLarge) {
        req.pause();
        res.writeHead(413, { Connection: "close" }).end(() => req.destroy());
        return;
      }
      res.writeHead(req.method === "GET" ? 404 : 400).end("Invalid attachment");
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
