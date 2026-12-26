/** ファイルシステムへの問い合わせ前に、ネットワーク参照と Win32 の別名を除外する。 */
export function isUnsafeWindowsPath(
  path: string,
  windows = typeof process !== "undefined" && process.platform === "win32",
): boolean {
  if (path.includes("\0") || /^[\\/]{2}/.test(path)) return true;
  if (!windows && !/^[a-z]:/i.test(path) && !path.includes("\\")) return false;
  return path
    .replace(/^[a-z]:[\\/]/i, "")
    .split(/[\\/]/)
    .some(
      (segment) =>
        segment.includes(":") ||
        /[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment),
    );
}

export function isAbsolutePreviewPath(path: string): boolean {
  return (path.startsWith("/") || /^[a-z]:[\\/]/i.test(path)) && !isUnsafeWindowsPath(path);
}

/** 表示用の名前として安全な、単一のパス区切り要素か。 */
export function isPathSegmentName(name: string): boolean {
  return (
    name.trim().length > 0 &&
    !/[\\/\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(name) &&
    !/^[a-z]:/i.test(name) &&
    name !== "." &&
    !name.includes("..")
  );
}

/** 実行環境の OS によらず、POSIX と Windows のパスから末尾の名前だけを取り出す。 */
export function pathDisplayName(path: string): string | undefined {
  const name = path.split(/[\\/]/).filter(Boolean).at(-1);
  return name !== undefined && isPathSegmentName(name) ? name : undefined;
}
