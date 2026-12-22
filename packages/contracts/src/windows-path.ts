/** ファイルシステムへの問い合わせ前に、ネットワーク参照と Win32 の別名を除外する。 */
export function isUnsafeWindowsPath(path: string): boolean {
  if (/^[\\/]{2}/.test(path)) return true;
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
