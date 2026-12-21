import { chmod, lstat, mkdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function defaultVerifyRoot(
  scope: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): string {
  const base =
    platform === "linux"
      ? join(env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"), "anyprojects", "verify")
      : join(tmpdir(), "anyprojects-verify");
  return join(base, scope.slice(0, 16));
}

/** 親から順に検査し、安全を確認した親の下だけに新しい要素を作る。 */
export async function ensurePrivateDir(
  dirPath: string,
  options: { readonly checkOnly?: boolean } = {},
): Promise<void> {
  if (process.platform === "win32") {
    if (!options.checkOnly) await mkdir(dirPath, { recursive: true, mode: 0o700 });
    return;
  }
  const uid = process.getuid?.();
  const fail = (path: string, reason: string) =>
    new Error(`Unsafe private directory (${reason}): ${path}`);
  let target = resolve(dirPath);
  if (uid === undefined || target === "/") throw fail(target, "invalid owner or root");
  // macOS のシステムリンクだけを許可し、末尾や利用者が用意したリンクは辿らない。
  if (process.platform === "darwin") {
    const anchor = /^\/(var|tmp|etc)\//.exec(target)?.[1];
    if (anchor && (await realpath(`/${anchor}`)) === `/private/${anchor}`)
      target = `/private${target}`;
  }
  let path = "/";
  let stickyParent = false;
  for (const segment of target.split("/")) {
    path = join(path, segment);
    const leaf = path === target;
    const info = await lstat(path).catch(async (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT" || options.checkOnly) throw err;
      await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      return lstat(path);
    });
    if (!info.isDirectory()) throw fail(path, "symlink or non-directory");
    if (info.uid !== uid && (leaf || stickyParent || info.uid !== 0)) throw fail(path, "wrong uid");
    if (stickyParent && (info.mode & 0o077) !== 0) throw fail(path, "exposed sticky child");
    if (leaf) {
      if ((info.mode & 0o1000) !== 0 && (info.mode & 0o022) !== 0)
        throw fail(path, "shared sticky directory");
      if (!options.checkOnly) await chmod(path, 0o700);
      const verified = await lstat(path);
      if (!verified.isDirectory() || verified.uid !== uid || (verified.mode & 0o777) !== 0o700) {
        throw fail(path, "expected mode 0700");
      }
      return;
    }
    stickyParent = (info.mode & 0o1000) !== 0;
    if (!stickyParent && (info.mode & 0o022) !== 0) throw fail(path, "writable ancestor");
  }
}
