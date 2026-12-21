import { randomBytes } from "node:crypto";
import { link, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readControlSecret } from "@anyprojects/contracts/ipc-auth";
import { ensurePrivateDir } from "./private-dir.js";

export async function loadOrCreateControlSecret(dataDir: string): Promise<Buffer> {
  const dir = join(dataDir, "secrets");
  await ensurePrivateDir(dir);
  const path = join(dir, "control.key");
  const existing = await readControlSecret(path);
  if (existing) return existing;
  // 同時起動でも先に公開された鍵を置換しない。
  const temp = join(dir, `.key-${randomBytes(16).toString("hex")}`);
  await writeFile(temp, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  try {
    await link(temp, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await unlink(temp);
  }
  const key = await readControlSecret(path);
  if (!key) throw new Error("Missing control key");
  return key;
}
