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
