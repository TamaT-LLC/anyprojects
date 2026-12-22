import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireFileLock } from "../src/flock.js";

it("排他ロック中も owner PID の診断情報を読み取れる", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lock test "));
  const path = join(dir, "server.lock");
  const lock = await acquireFileLock(path);
  try {
    expect((await readFile(path, "utf8")).split("\n")[0]).toBe(`pid=${process.pid}`);
    await expect(acquireFileLock(path)).rejects.toMatchObject({ holderPid: process.pid });
  } finally {
    await lock.release();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
