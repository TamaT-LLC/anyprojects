import { randomUUID } from "node:crypto";
import {
  MAX_SHARED_FILE_BYTES,
  SHARED_FILE_LEASE_MS,
  SHARED_FILE_SHARE_MS,
  type SharedFileContent,
  type SharedFileMetadata,
} from "@anyprojects/contracts";

const MAX_SHARES_PER_PROJECT = 16;
const MAX_TOTAL_SHARES = 128;
const TEXT_NAME =
  /\.(?:c|cc|cpp|cs|css|go|h|html\.txt|java|js|jsx|kt|md|mdx|mjs|cjs|py|rs|sql|swift|ts|tsx|txt)$/i;
const PRIVATE_NAME =
  /(?:^|[._-])(?:credential|credentials|secret|secrets|password|passwords|token|tokens|id_rsa|id_ed25519)(?:[._-]|$)/i;

/** These are labels only: this feature never opens a path on the host. */
export function isAllowedSharedFilePath(path: string, roots: readonly string[]): boolean {
  if (!path.startsWith("/") || path.length > 4096) return false;
  if ([...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === "\\")) {
    return false;
  }
  const root = roots
    .map((value) => value.replace(/\/+$/, ""))
    .filter((value) => value.startsWith("/") && path.startsWith(`${value}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) return false;
  const segments = path.slice(root.length + 1).split("/");
  const name = segments.at(-1);
  if (
    !name ||
    !TEXT_NAME.test(name) ||
    segments.some((segment) => !segment || segment.startsWith(".") || PRIVATE_NAME.test(segment))
  ) {
    return false;
  }
  return true;
}

interface Entry {
  readonly meta: SharedFileMetadata & { readonly deviceId: string };
  readonly text: string;
}

type ShareInput = {
  readonly projectId: string;
  readonly path: string;
  readonly deviceId: string;
  readonly text: string;
};

/** Owner-selected snapshots, RAM only. There is deliberately no filesystem reader or disk cache. */
export class SharedFileStore {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}

  private sweep(now = this.now()): void {
    for (const [id, entry] of this.entries) {
      if (entry.meta.expiresAt <= now) this.entries.delete(id);
    }
  }

  share(input: ShareInput):
    | {
        readonly file: SharedFileMetadata;
        readonly replacedId?: string;
      }
    | "limit"
    | null {
    const now = this.now();
    this.sweep(now);
    if (
      Buffer.byteLength(input.text, "utf8") > MAX_SHARED_FILE_BYTES ||
      [...input.text].some((char) => {
        const code = char.charCodeAt(0);
        return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127;
      })
    ) {
      return null;
    }
    const projectFiles = this.list(input.projectId);
    const existing = projectFiles.find(
      (entry) => entry.path === input.path && entry.deviceId === input.deviceId,
    );
    if (
      !existing &&
      (projectFiles.length >= MAX_SHARES_PER_PROJECT || this.entries.size >= MAX_TOTAL_SHARES)
    ) {
      return "limit";
    }
    if (existing) this.entries.delete(existing.id);
    const meta = {
      id: randomUUID(),
      path: input.path,
      projectId: input.projectId,
      deviceId: input.deviceId,
      createdAt: now,
      expiresAt: now + SHARED_FILE_SHARE_MS,
    };
    this.entries.set(meta.id, { meta, text: input.text });
    return { file: meta, ...(existing ? { replacedId: existing.id } : {}) };
  }

  list(projectId: string, deviceId?: string): readonly SharedFileMetadata[] {
    this.sweep();
    return Array.from(this.entries.values(), (entry) => entry.meta).filter(
      (entry) =>
        entry.projectId === projectId && (deviceId === undefined || entry.deviceId === deviceId),
    );
  }

  read(id: string, projectId: string, deviceId: string): SharedFileContent | null {
    const now = this.now();
    this.sweep(now);
    const entry = this.entries.get(id);
    if (!entry || entry.meta.projectId !== projectId || entry.meta.deviceId !== deviceId)
      return null;
    const ttlMs = Math.min(SHARED_FILE_LEASE_MS, entry.meta.expiresAt - now);
    return {
      id,
      text: entry.text,
      createdAt: entry.meta.createdAt,
      expiresAt: now + ttlMs,
      ttlMs,
    };
  }

  revoke(id: string, projectId: string): Entry["meta"] | null {
    const entry = this.entries.get(id);
    if (!entry || entry.meta.projectId !== projectId) return null;
    this.entries.delete(id);
    return entry.meta;
  }

  revokeDevice(deviceId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.meta.deviceId === deviceId) this.entries.delete(id);
    }
  }

  pruneExpired(): void {
    this.sweep();
  }

  clear(): void {
    this.entries.clear();
  }
}
