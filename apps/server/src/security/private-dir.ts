import { chmod, lstat, mkdir, readlink, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ensureWindowsPrivateDir } from "./windows-acl.js";

export function absoluteXdgPath(value: string | undefined): string | undefined {
  const path = value?.trim();
  return path && isAbsolute(path) ? resolve(path) : undefined;
}

export function defaultVerifyRoot(
  scope: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): string {
  if (platform === "win32")
    return join(
      env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"),
      "anyprojects-cache",
      "verify",
      scope.slice(0, 16),
    );
  const base =
    platform === "linux"
      ? join(
          absoluteXdgPath(env.XDG_CACHE_HOME) ?? join(homedir(), ".cache"),
          "anyprojects",
          "verify",
        )
      : join(tmpdir(), "anyprojects-verify");
  return join(base, scope.slice(0, 16));
}

/** リンク元とリンク先の全経路を検査する。末尾のリンクは既存の dataDir の別名に限る。 */
export async function ensurePrivateDir(
  dirPath: string,
  options: { readonly checkOnly?: boolean; readonly allowTrustedSymlinkLeaf?: boolean } = {},
): Promise<void> {
  if (process.platform === "win32") {
    return ensureWindowsPrivateDir(dirPath, options);
  }
  const uid = process.getuid?.();
  const fail = (path: string, reason: string) =>
    new Error(`Unsafe private directory (${reason}): ${path}`);
  const target = resolve(dirPath);
  if (uid === undefined || target === "/") throw fail(target, "invalid owner or root");

  let hops = 0;
  // realpath だけでは途中のリンクや ".." の直前のディレクトリが検査から抜ける。
  async function walk(
    absolute: string,
    original: boolean,
  ): Promise<{ path: string; sticky: boolean }> {
    const parts = ["", ...absolute.split("/").filter((part) => part && part !== ".")];
    let creating = false;
    let path = "/";
    let stickyParent = false;
    for (const [index, segment] of parts.entries()) {
      const leaf = original && index === parts.length - 1;
      if (segment === "..") stickyParent = false;
      const parent = path;
      path = join(parent, segment);
      const info = await lstat(path).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT" || !original || options.checkOnly) throw err;
        creating = true;
        await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST") throw e;
        });
        return lstat(path);
      });
      const alias = leaf && options.allowTrustedSymlinkLeaf === true && info.isSymbolicLink();
      if (info.uid !== uid && ((leaf && !alias) || creating || stickyParent || info.uid !== 0))
        throw fail(path, "wrong uid");
      if (info.isSymbolicLink()) {
        if ((leaf && !alias) || creating) throw fail(path, "symlink");
        if (++hops > 32) throw fail(path, "too many symlink hops");
        const link = await readlink(path);
        const dest = isAbsolute(link) ? link : `${parent}/${link}`;
        const checked = await walk(dest, false);
        if ((await realpath(path)) !== checked.path) throw fail(path, "symlink target changed");
        if (alias) {
          // リンク先の存在と経路を確認してから、実体を通常の末尾として再検査する。
          await ensurePrivateDir(checked.path, { ...options, allowTrustedSymlinkLeaf: false });
          return checked;
        }
        path = checked.path;
        stickyParent = checked.sticky;
        continue;
      }
      if (!info.isDirectory()) throw fail(path, "non-directory");
      if (stickyParent && (info.mode & 0o077) !== 0) throw fail(path, "exposed sticky child");
      if (leaf || creating) {
        if ((info.mode & 0o1000) !== 0 && (info.mode & 0o022) !== 0)
          throw fail(path, "shared sticky directory");
        if (!options.checkOnly) await chmod(path, 0o700);
        const verified = await lstat(path);
        if (!verified.isDirectory() || verified.uid !== uid || (verified.mode & 0o777) !== 0o700)
          throw fail(path, "expected mode 0700");
        stickyParent = (verified.mode & 0o1000) !== 0;
      } else {
        stickyParent = (info.mode & 0o1000) !== 0;
        if (!stickyParent && (info.mode & 0o022) !== 0) throw fail(path, "writable ancestor");
      }
    }
    return { path, sticky: stickyParent };
  }
  await walk(target, true);
}
