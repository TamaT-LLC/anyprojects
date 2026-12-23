import { createHash, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { HTML_ARTIFACT_MAX_BYTES } from "@anyprojects/contracts";
import { ensurePrivateDir } from "./security/private-dir.js";

const HASH = /^[a-f0-9]{64}$/;
const TEMP = /^([a-f0-9]{64})\.[a-f0-9-]{36}\.tmp$/;
const TEMP_MAX_AGE = 60 * 60 * 1000;

function digest(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

export function htmlByteLength(html: string): number {
  if (typeof html !== "string" || !html.trim()) throw new Error("空の HTML は保存できません");
  const size = Buffer.byteLength(html);
  if (size > HTML_ARTIFACT_MAX_BYTES)
    throw new Error("HTML は UTF-8 で 256 KiB 以内にしてください");
  return size;
}

export class HtmlArtifactStore {
  readonly root: string;
  private readonly locks = new Map<string, Promise<void>>();
  constructor(dataDir: string) {
    this.root = join(realpathSync(dataDir), "html-artifacts");
  }

  // 同じハッシュの公開から DB コミットまでを、読み取り・回収と直列化する。
  private async withBlobLock<T>(hash: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(hash);
    let resolve!: () => void;
    const promise = new Promise<void>((release) => {
      resolve = release;
    });
    this.locks.set(hash, promise);
    try {
      await previous;
      return await run();
    } finally {
      resolve();
      if (this.locks.get(hash) === promise) this.locks.delete(hash);
    }
  }

  private async path(hash: string, create = false) {
    if (!HASH.test(hash)) throw new Error("不正な HTML ハッシュです");
    const dir = join(this.root, hash.slice(0, 2));
    await ensurePrivateDir(this.root, { checkOnly: !create });
    await ensurePrivateDir(dir, { checkOnly: !create });
    if ((await realpath(dir)) !== dir) throw new Error("HTML 保存先が変更されました");
    return join(dir, hash);
  }

  async save<T>(
    html: string,
    commit: (sha256: string, byteLength: number) => Promise<T>,
  ): Promise<T> {
    htmlByteLength(html);
    const bytes = Buffer.from(html);
    const hash = digest(bytes);
    return this.withBlobLock(hash, async () => {
      const path = await this.path(hash, true);
      const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing) {
        await this.readVerified(path, hash, bytes.length);
      } else {
        const tmp = `${path}.${randomUUID()}.tmp`;
        const file = await open(
          tmp,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          try {
            await file.writeFile(bytes);
            await file.sync();
          } finally {
            await file.close();
          }
          await rename(tmp, path);
        } catch (error) {
          await unlink(tmp).catch(() => undefined);
          throw error;
        }
      }
      return commit(hash, bytes.length);
    });
  }

  read(hash: string, byteLength: number) {
    return this.withBlobLock(hash, async () =>
      this.readVerified(await this.path(hash), hash, byteLength),
    );
  }

  private async readVerified(path: string, hash: string, byteLength: number) {
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size !== byteLength ||
      info.size < 1 ||
      info.size > HTML_ARTIFACT_MAX_BYTES ||
      (process.platform !== "win32" &&
        (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600))
    )
      throw new Error("HTML ファイルを確認できません");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      if (
        !opened.isFile() ||
        opened.ino !== info.ino ||
        opened.dev !== info.dev ||
        opened.nlink !== 1
      )
        throw new Error("HTML ファイルが変更されました");
      const data = Buffer.alloc(byteLength + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== byteLength || digest(data.subarray(0, offset)) !== hash)
        throw new Error("HTML の長さまたは SHA-256 が一致しません");
      return data.toString("utf8", 0, offset);
    } finally {
      await file.close();
    }
  }

  async collect(referenced: ReadonlySet<string> | ((hash: string) => boolean), now = Date.now()) {
    await ensurePrivateDir(this.root);
    for (const shard of await readdir(this.root, { withFileTypes: true })) {
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
      const dir = join(this.root, shard.name);
      await ensurePrivateDir(dir, { checkOnly: true });
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const temp = TEMP.exec(entry.name);
        const hash = temp?.[1] ?? entry.name;
        if (!HASH.test(hash) || !hash.startsWith(shard.name)) continue;
        await this.withBlobLock(hash, async () => {
          await this.path(hash);
          const file = join(dir, entry.name);
          // 列挙からロック取得までに一時ファイルが公開される場合がある。
          const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          if (!info?.isFile() || info.nlink !== 1) return;
          if (
            temp
              ? now - info.mtimeMs < TEMP_MAX_AGE
              : typeof referenced === "function"
                ? referenced(hash)
                : referenced.has(hash)
          )
            return;
          await unlink(file);
        });
      }
    }
  }
}
