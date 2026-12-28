import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir } from "../security/private-dir.js";

export class RehydrationFiles {
  private readonly writing = new Set<string>();
  private readonly active = new Map<string, string>();
  private readonly deleted = new Set<string>();
  constructor(private readonly dir: string) {}
  path(thread: string, generation: number) {
    if (!/^[a-zA-Z0-9_.:-]+$/.test(thread)) throw new Error("Invalid transcript id");
    return join(this.dir, `${thread}-gen${generation}.txt`);
  }
  async save(thread: string, turn: string, generation: number, content: string) {
    const dest = this.path(thread, generation);
    this.active.set(turn, dest);
    await ensurePrivateDir(this.dir);
    const tmp = `${dest}.${randomUUID()}.tmp`;
    this.writing.add(tmp);
    try {
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      await rename(tmp, dest);
    } finally {
      await unlink(tmp).catch(() => undefined);
      this.writing.delete(tmp);
    }
    await this.prune(thread);
  }
  async release(thread: string, turn: string) {
    if (this.active.delete(turn)) await this.prune(thread);
  }
  async remove(thread: string) {
    this.deleted.add(thread);
    await this.prune(thread);
  }
  // 旧版は UUID のみ。新しい一時ファイルにはスレッドと世代を含める。
  private async listGenerations() {
    await ensurePrivateDir(this.dir);
    const files: string[] = [];
    for (const name of await readdir(this.dir)) {
      const file = join(this.dir, name);
      const id = name.match(/^.+-gen\d+\.txt\.([a-f0-9-]+)\.tmp$/)?.[1] ?? name;
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
        files.push(name);
      } else if (!this.writing.has(file)) {
        await unlink(file).catch((err) => {
          if (err.code !== "ENOENT") throw err;
        });
      }
    }
    return files;
  }
  private async protect(file: string) {
    if (process.platform === "win32") return;
    try {
      const before = await lstat(file);
      if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o777) === 0o600) return;
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const current = await handle.stat();
        if (
          current.isFile() &&
          current.nlink === 1 &&
          current.dev === before.dev &&
          current.ino === before.ino
        )
          await handle.chmod(0o600);
      } finally {
        await handle.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  async maintain(expired: (id: string) => boolean) {
    const groups = new Map<string, string[]>();
    for (const name of await this.listGenerations()) {
      const id = /^(.+)-gen\d+\.txt$/.exec(name)?.[1];
      if (!id) continue;
      const group = groups.get(id) ?? [];
      group.push(name);
      groups.set(id, group);
    }
    for (const [id, names] of groups) {
      if (expired(id)) this.deleted.add(id);
      await this.trim(id, names);
    }
  }
  private async prune(thread: string) {
    const prefix = `${thread}-gen`;
    await this.trim(
      thread,
      (await this.listGenerations()).filter(
        (name) => name.startsWith(prefix) && /^\d+\.txt$/.test(name.slice(prefix.length)),
      ),
    );
  }
  private async trim(thread: string, files: string[]) {
    const prefix = `${thread}-gen`;
    const isActive = (file: string) => Array.from(this.active.values()).includes(file);
    files.sort(
      (a, b) =>
        Number.parseInt(b.slice(prefix.length), 10) - Number.parseInt(a.slice(prefix.length), 10),
    );
    const keep = this.deleted.has(thread) ? 0 : 2;
    for (const [index, name] of files.entries()) {
      const file = join(this.dir, name);
      if (index < keep || isActive(file)) await this.protect(file);
      else
        await unlink(file).catch((err) => {
          if (err.code !== "ENOENT") throw err;
        });
    }
    if (!files.some((name) => isActive(join(this.dir, name)))) this.deleted.delete(thread);
  }
}
