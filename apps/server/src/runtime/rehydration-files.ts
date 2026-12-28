import { randomUUID } from "node:crypto";
import { readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir } from "../security/private-dir.js";

export class RehydrationFiles {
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
    const tmp = join(this.dir, randomUUID());
    try {
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      await rename(tmp, dest);
    } finally {
      await unlink(tmp).catch(() => undefined);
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
  async maintain(expired: (id: string) => boolean) {
    await ensurePrivateDir(this.dir);
    const groups = new Map<string, string[]>();
    for (const name of await readdir(this.dir)) {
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
    await ensurePrivateDir(this.dir);
    const prefix = `${thread}-gen`;
    await this.trim(
      thread,
      (await readdir(this.dir)).filter(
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
    for (const name of files.slice(this.deleted.has(thread) ? 0 : 2)) {
      const file = join(this.dir, name);
      if (!isActive(file))
        await unlink(file).catch((err) => {
          if (err.code !== "ENOENT") throw err;
        });
    }
    if (!files.some((name) => isActive(join(this.dir, name)))) this.deleted.delete(thread);
  }
}
