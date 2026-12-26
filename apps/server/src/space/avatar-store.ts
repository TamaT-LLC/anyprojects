import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  MAX_VRM_ASSET_BYTES,
  MAX_VRM_ASSET_COUNT,
  MAX_VRM_TOTAL_QUOTA_BYTES,
  SPACE_AVATAR_SLOTS,
  validatedVrmVersion,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";
import { ensurePrivateDir } from "../security/private-dir.js";

interface Asset {
  id: string;
  sha256: string;
  name: string;
  byteLength: number;
  vrmVersion: string;
  createdAt: number;
}
class Failure extends Error {
  constructor(
    readonly status: number,
    message = "INVALID_REQUEST",
  ) {
    super(message);
  }
}
function key(slot: unknown, model: unknown) {
  if (slot == null && typeof model === "string" && model.trim() && model.length <= 256)
    return `model:${model}`;
  if (model == null && SPACE_AVATAR_SLOTS.some((s) => s === slot)) return `slot:${slot}`;
  throw new Failure(400);
}
async function body(req: IncomingMessage, max: number) {
  if (Number(req.headers["content-length"]) > max) throw new Failure(413, "TOO_LARGE");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new Failure(413, "TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export class AvatarStore {
  private readonly dir: string;
  private tail = Promise.resolve();
  constructor(
    dataDir: string,
    private readonly db: MainDb,
  ) {
    this.dir = join(dataDir, "avatars");
  }
  private path(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Failure(400);
    return join(this.dir, `${hash}.bin`);
  }
  private state() {
    const assets = this.db.writer
      .prepare(
        "SELECT id,sha256,name,byte_length AS byteLength,vrm_version AS vrmVersion,created_at AS createdAt FROM avatar_assets ORDER BY created_at,rowid",
      )
      .all() as Asset[];
    const slots: Record<string, string> = Object.create(null),
      variants: Record<string, string> = Object.create(null);
    for (const row of this.db.writer
      .prepare("SELECT slot_key,asset_id FROM avatar_slots")
      .all() as { slot_key: string; asset_id: string }[]) {
      const family = row.slot_key.startsWith("slot:");
      (family ? slots : variants)[row.slot_key.slice(family ? 5 : 6)] = row.asset_id;
    }
    return { assets, slots, variants };
  }
  private assign(k: string, id: unknown) {
    if (id === null) {
      this.db.writer.prepare("DELETE FROM avatar_slots WHERE slot_key=?").run(k);
      return;
    }
    if (
      typeof id !== "string" ||
      !this.db.writer.prepare("SELECT 1 FROM avatar_assets WHERE id=?").get(id)
    )
      throw new Failure(400);
    this.db.writer
      .prepare(
        "INSERT INTO avatar_slots VALUES(?,?,?) ON CONFLICT(slot_key) DO UPDATE SET asset_id=excluded.asset_id,updated_at=excluded.updated_at",
      )
      .run(k, id, Date.now());
  }
  private async remove(asset: Asset) {
    await rm(this.path(asset.sha256), { force: true });
    this.db.writer.prepare("DELETE FROM avatar_assets WHERE id=?").run(asset.id);
  }
  private async verifiedFile(asset: Asset) {
    const path = this.path(asset.sha256);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== asset.byteLength || stat.size > MAX_VRM_ASSET_BYTES)
      throw new Failure(404);
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const actual = await file.stat();
      if (
        !actual.isFile() ||
        actual.ino !== stat.ino ||
        actual.dev !== stat.dev ||
        actual.size !== stat.size
      )
        throw new Failure(404);
      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(65536);
      for (let pos = 0; pos < actual.size; ) {
        const { bytesRead } = await file.read(
          chunk,
          0,
          Math.min(chunk.length, actual.size - pos),
          pos,
        );
        if (!bytesRead) throw new Failure(404);
        hash.update(chunk.subarray(0, bytesRead));
        pos += bytesRead;
      }
      if (hash.digest("hex") !== asset.sha256) throw new Failure(404);
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  private async save(bytes: Buffer, name: string, k: string | null) {
    const vrmVersion = validatedVrmVersion(bytes);
    if (!vrmVersion) throw new Failure(400, "INVALID_VRM");
    const sha256 = digest(bytes);
    const { assets, slots, variants } = this.state();
    const existing = assets.find((a) => a.sha256 === sha256);
    if (existing) {
      const file = await this.verifiedFile(existing).catch((error: unknown) => {
        if (
          (error instanceof Failure && error.status === 404) ||
          (error instanceof Error && "code" in error && error.code === "ENOENT")
        )
          return null;
        throw error;
      });
      if (file) {
        await file.close();
        if (k) this.assign(k, existing.id);
        return existing;
      }
    }
    const used = new Set([...Object.values(slots), ...Object.values(variants)]);
    let total = assets.reduce((n, a) => n + a.byteLength, 0),
      count = assets.length;
    const victims: Asset[] = [];
    if (!existing) {
      for (const asset of assets) {
        if (count < MAX_VRM_ASSET_COUNT && total + bytes.length <= MAX_VRM_TOTAL_QUOTA_BYTES) break;
        if (used.has(asset.id)) continue;
        victims.push(asset);
        count--;
        total -= asset.byteLength;
      }
      if (count >= MAX_VRM_ASSET_COUNT || total + bytes.length > MAX_VRM_TOTAL_QUOTA_BYTES)
        throw new Failure(409, "QUOTA_EXCEEDED");
    }
    const asset = existing ?? {
      id: randomUUID(),
      sha256,
      name: name.slice(0, 256),
      byteLength: bytes.length,
      vrmVersion,
      createdAt: Date.now(),
    };
    const tmp = join(this.dir, `${randomUUID()}.tmp`);
    let installed = false;
    try {
      await writeFile(tmp, bytes, { mode: 0o600, flag: "wx" });
      await rename(tmp, this.path(sha256));
      installed = true;
      this.db.writer.transaction(() => {
        for (const victim of victims)
          this.db.writer.prepare("DELETE FROM avatar_assets WHERE id=?").run(victim.id);
        if (!existing)
          this.db.writer
            .prepare(
              "INSERT INTO avatar_assets VALUES(@id,@sha256,@name,@byteLength,@vrmVersion,@createdAt)",
            )
            .run(asset);
        if (k) this.assign(k, asset.id);
      })();
    } catch (error) {
      if (!installed) await this.cleanup(tmp);
      else if (!existing) await this.cleanup(this.path(sha256));
      throw error;
    }
    // コミット後の回収失敗は次回起動の sweep で再試行する。
    for (const victim of victims) await this.cleanup(this.path(victim.sha256));
    return asset;
  }
  private async cleanup(path: string) {
    try {
      await rm(path, { force: true });
    } catch (error) {
      console.warn("未参照のアバターファイルを削除できませんでした", error);
    }
  }
  async sweep() {
    await ensurePrivateDir(this.dir);
    const hashes = new Set(this.state().assets.map((a) => `${a.sha256}.bin`));
    for (const name of await readdir(this.dir)) {
      if (/^(?:[a-f0-9]{64}\.bin|[a-f0-9-]{36}\.tmp)$/.test(name) && !hashes.has(name))
        await rm(join(this.dir, name), { force: true });
    }
  }
  async http(req: IncomingMessage, res: ServerResponse, url: URL) {
    const q = url.searchParams;
    res.setHeader("Content-Type", "application/json");
    try {
      const bytes =
        req.method === "POST" || req.method === "PUT"
          ? await body(req, req.method === "POST" ? MAX_VRM_ASSET_BYTES : 8192)
          : Buffer.alloc(0);
      const task = this.tail.then(async () => {
        await ensurePrivateDir(this.dir);
        if (req.method === "GET") {
          const hash = q.get("sha256");
          if (hash === null) return { ok: true, ...this.state() };
          this.path(hash);
          const asset = this.state().assets.find((a) => a.sha256 === hash);
          if (!asset) throw new Failure(404);
          const file = await this.verifiedFile(asset);
          // 低速な受信側が CAS の更新を止めないよう、転送は直列処理から切り離す。
          void streamAvatar(file, asset.byteLength, res).catch(() => res.destroy());
          return;
        }
        let asset: Asset | undefined;
        if (req.method === "POST") {
          const k = q.has("slot") || q.has("modelId") ? key(q.get("slot"), q.get("modelId")) : null;
          asset = await this.save(
            bytes,
            q.get("name") ?? String(req.headers["x-avatar-name"] ?? "avatar.vrm"),
            k,
          );
        } else if (req.method === "PUT") {
          const input = JSON.parse(bytes.toString());
          if (!input) throw new Failure(400);
          this.assign(key(input.slot, input.modelId), input.assetId);
        } else if (req.method === "DELETE") {
          const target = this.state().assets.find((a) => a.id === q.get("id"));
          if (!target) throw new Failure(404);
          await this.remove(target);
        } else throw new Failure(405);
        return { ok: true, asset, state: this.state() };
      });
      this.tail = task.then(
        () => {},
        () => {},
      );
      const result = await task;
      if (result) res.end(JSON.stringify(result));
    } catch (error) {
      const status =
        error instanceof Failure
          ? error.status
          : error instanceof SyntaxError
            ? 400
            : (error as NodeJS.ErrnoException).code === "ENOENT"
              ? 404
              : 500;
      if (status === 413) res.setHeader("Connection", "close");
      res.writeHead(status).end(
        JSON.stringify({
          ok: false,
          error: error instanceof Failure ? error.message : "AVATAR_ERROR",
        }),
      );
    }
  }
}

export async function streamAvatar(file: FileHandle, byteLength: number, res: ServerResponse) {
  try {
    if (res.destroyed || res.closed || res.writableEnded) return;
    res.writeHead(200, {
      "Content-Type": "model/gltf-binary",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=31536000, immutable",
    });

    const stream = file.createReadStream({ autoClose: true, start: 0, end: byteLength - 1 });
    await pipeline(stream, res);
  } finally {
    await file.close();
  }
}
