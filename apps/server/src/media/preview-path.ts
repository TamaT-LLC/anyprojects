import { type BigIntStats, constants } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, parse, relative, sep } from "node:path";
import { isUnsafeWindowsPath } from "@anyprojects/contracts";

export const previewOpenFlags =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function samePreviewFile(a: BigIntStats, b: BigIntStats) {
  return (
    a.isFile() &&
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs
  );
}

export function insideRoot(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// realpath 自体がジャンクションを辿る前に各ディレクトリを確認する。
export async function checkWindowsParents(path: string, root = parse(path).root) {
  if (process.platform !== "win32") return;
  if (!root || isUnsafeWindowsPath(root) || isUnsafeWindowsPath(path) || !insideRoot(root, path))
    throw new Error("Unsafe preview path");
  let parent = root;
  for (const dir of relative(root, path).split(sep).slice(0, -1)) {
    parent = join(parent, dir);
    if (!(await lstat(parent)).isDirectory()) throw new Error("Unsafe preview directory");
  }
}

export function protectedSegment(segment: string) {
  const name = segment.toLowerCase();
  return (
    [".git", ".ssh", ".aws", ".gnupg", ".npmrc", ".netrc", ".pypirc"].includes(name) ||
    (/^\.env(?:\.|$)/.test(name) && !/^\.env\.(example|sample|template)$/.test(name)) ||
    /\.(pem|key|p8|p12|pfx|jks|keystore|token|db|sqlite.*)$/.test(name) ||
    /^id_(rsa|ed25519|ecdsa)/.test(name) ||
    /(credentials|service-account|secret).*\.json$/.test(name)
  );
}
