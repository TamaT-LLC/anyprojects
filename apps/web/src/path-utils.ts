/** Returns the parent directory of a POSIX or Windows path, or `undefined` for root/empty paths. */
export function parentDirOf(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (sep <= 0) return undefined;
  return trimmed.slice(0, sep);
}

/** Returns the trailing folder name of a POSIX or Windows path. */
export function folderLabel(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return sep >= 0 ? trimmed.slice(sep + 1) || filePath : filePath;
}
