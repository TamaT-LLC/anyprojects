import { access } from "./platform.js";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const HEX_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export function normalizeBranchName(branch: string): string {
  const trimmed = branch.trim();
  return trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
}

export function assertSafeSegment(label: string, value: string): void {
  if (
    !SAFE_SEGMENT_RE.test(value) ||
    value.includes("..") ||
    value.endsWith(".lock") ||
    value.endsWith(".")
  ) {
    throw new Error(`Invalid safe segment for ${label}: ${JSON.stringify(value)}`);
  }
}

export function assertSafeGitRefArg(label: string, value: string): void {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || /\s/.test(trimmed)) {
    throw new Error(`Invalid git ref for ${label}: ${JSON.stringify(value)}`);
  }
}

export function sanitizeBranchSlug(slug: string): string {
  const cleaned = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : "work";
}

export function buildWorktreeBranchName(slug: string, threadId: string): string {
  assertSafeSegment("threadId", threadId);
  const sanitizedSlug = sanitizeBranchSlug(slug);
  const compactThreadId = threadId.toLowerCase().replace(/[^a-z0-9]/g, "");
  const shortThreadId =
    compactThreadId.length > 8
      ? compactThreadId.slice(-8)
      : compactThreadId.length > 0
        ? compactThreadId
        : "thread";
  return `ap/${sanitizedSlug}-${shortThreadId}`;
}

export function buildDetachedReadOnlyDirName(threadId: string, prefix = "btw-ro"): string {
  assertSafeSegment("threadId", threadId);
  assertSafeSegment("prefix", prefix);
  return `${prefix}-${threadId}`;
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
