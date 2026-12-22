import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, mkdtempSync } from "node:fs";
import { chmod, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import {
  type DiffFileEntry,
  MAX_VIDEO_ARTIFACT_BYTES,
  type MediaErrorCode,
  type MediaKind,
} from "@anyprojects/contracts";
import { ulid } from "ulid";
import { createIsolatedGitEnv } from "../git/checkpoint.js";
import { execGit, gitArgs, gitExecutable } from "../git/git-command.js";
import { detectVerifiedMediaMime } from "./magic-mime.js";

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const LFS_POINTER_PREFIX = Buffer.from("version https://git-lfs.github.com/spec/v1", "utf8");
const DEFAULT_MAX_CAPABILITIES = 2000;
const DEFAULT_CAPABILITY_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_MATERIALIZED = 64;
const DEFAULT_MAX_CACHE_BYTES = 256 * 1024 * 1024;
const HEADER_SNIFF_BYTES = 4096;

export interface DiffBlobCapability {
  readonly threadId: string;
  readonly repoId: string | null;
  readonly repoPath: string;
  readonly blobOid: string;
  readonly path: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type InspectDiffBlobResult =
  | {
      readonly ok: true;
      readonly blobOid: string;
      readonly repoPath: string;
      readonly mimeType: string;
      readonly kind: MediaKind;
      readonly byteLength: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: MediaErrorCode;
      readonly message: string;
      readonly isLfsPointer?: boolean;
    };

export interface MaterializedDiffBlob {
  readonly filePath: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly kind: MediaKind;
  readonly retain: () => () => void;
}

export interface DiffBlobRegistryOptions {
  readonly dataDir?: string;
  readonly cacheDir?: string;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly maxMaterialized?: number;
  readonly maxCacheBytes?: number;
  readonly now?: () => number;
  readonly statFile?: (filePath: string) => Promise<{ isFile(): boolean; size: number } | null>;
}

export function isGitLfsPointerBuffer(buf: Buffer): boolean {
  if (buf.length < LFS_POINTER_PREFIX.length) {
    return false;
  }
  return buf.subarray(0, LFS_POINTER_PREFIX.length).equals(LFS_POINTER_PREFIX);
}

/**
 * Bounded TTL/LRU registry of authorized snapshot-pinned Git blob OIDs (`DiffFileEntry.oldBlobOid` / `newBlobOid`)
 * with `git cat-file -s <= 100MiB`, magic-byte MIME & LFS pointer checks, and stream/materialized delivery.
 */
export class DiffBlobRegistry {
  private readonly capabilities = new Map<string, DiffBlobCapability>();
  private readonly materialized = new Map<
    string,
    {
      readonly filePath: string;
      readonly byteLength: number;
      readonly sha256: string;
      readonly mimeType: string;
      readonly kind: MediaKind;
      refCount: number;
    }
  >();
  private readonly materializeInFlight = new Map<
    string,
    Promise<
      | { readonly ok: true; readonly value: MaterializedDiffBlob }
      | { readonly ok: false; readonly errorCode: MediaErrorCode; readonly message: string }
    >
  >();

  private readonly cacheDir: string;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly maxMaterialized: number;
  private readonly maxCacheBytes: number;
  private readonly now: () => number;
  private readonly statFile: (
    filePath: string,
  ) => Promise<{ isFile(): boolean; size: number } | null>;
  private totalCacheBytes = 0;
  private pendingCacheBytes = 0;
  private closed = false;

  constructor(options: DiffBlobRegistryOptions = {}) {
    this.cacheDir = options.cacheDir
      ? resolve(options.cacheDir)
      : options.dataDir
        ? join(resolve(options.dataDir), "media-diff-cache")
        : mkdtempSync(join(tmpdir(), "anyprojects-diff-blobs-"));
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_CAPABILITIES);
    this.ttlMs = Math.max(1000, options.ttlMs ?? DEFAULT_CAPABILITY_TTL_MS);
    this.maxMaterialized = Math.max(1, options.maxMaterialized ?? DEFAULT_MAX_MATERIALIZED);
    this.maxCacheBytes = Math.max(1, options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES);
    this.now = options.now ?? (() => Date.now());
    this.statFile = options.statFile ?? ((p) => stat(p).catch(() => null));
  }

  private buildCapabilityKey(threadId: string, repoId: string | null, blobOid: string): string {
    return `${threadId}\0${repoId ?? ""}\0${blobOid.toLowerCase()}`;
  }

  private pruneExpired(nowMs = this.now()): void {
    for (const [key, cap] of this.capabilities) {
      if (cap.expiresAt <= nowMs) {
        this.capabilities.delete(key);
      }
    }
  }

  /** Registers an authorized `(threadId, repoId, blobOid, path)` capability in bounded LRU/TTL storage. */
  registerCapability(params: {
    readonly threadId: string;
    readonly repoId: string | null;
    readonly repoPath: string;
    readonly blobOid: string;
    readonly path: string;
  }): void {
    const oid = params.blobOid.trim().toLowerCase();
    if (!HEX_OID_RE.test(oid) || /^0+$/.test(oid)) {
      return;
    }
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    const key = this.buildCapabilityKey(params.threadId, params.repoId, oid);
    if (this.capabilities.has(key)) {
      this.capabilities.delete(key);
    }
    this.capabilities.set(key, {
      threadId: params.threadId,
      repoId: params.repoId,
      repoPath: resolve(params.repoPath),
      blobOid: oid,
      path: params.path,
      createdAt: nowMs,
      expiresAt: nowMs + this.ttlMs,
    });

    while (this.capabilities.size > this.maxEntries) {
      const oldestKey = this.capabilities.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.capabilities.delete(oldestKey);
    }
  }

  /** Registers both `oldBlobOid` and `newBlobOid` from binary `DiffFileEntry` rows returned by `extractDiff`. */
  registerFromDiff(params: {
    readonly threadId: string;
    readonly repoId: string | null;
    readonly repoPath: string;
    readonly files: readonly DiffFileEntry[];
  }): void {
    for (const file of params.files) {
      if (!file.binary) {
        continue;
      }
      if (file.oldBlobOid) {
        this.registerCapability({
          threadId: params.threadId,
          repoId: params.repoId,
          repoPath: params.repoPath,
          blobOid: file.oldBlobOid,
          path: file.oldPath ?? file.path,
        });
      }
      if (file.newBlobOid) {
        this.registerCapability({
          threadId: params.threadId,
          repoId: params.repoId,
          repoPath: params.repoPath,
          blobOid: file.newBlobOid,
          path: file.path,
        });
      }
    }
  }

  /** Resolves an active, unexpired capability for `(threadId, repoId?, blobOid)`. */
  resolveCapability(params: {
    readonly threadId: string;
    readonly repoId?: string | null;
    readonly blobOid: string;
  }): DiffBlobCapability | null {
    const oid = params.blobOid.trim().toLowerCase();
    if (!HEX_OID_RE.test(oid) || /^0+$/.test(oid)) {
      return null;
    }
    const nowMs = this.now();
    this.pruneExpired(nowMs);

    if (params.repoId !== undefined) {
      const exactKey = this.buildCapabilityKey(params.threadId, params.repoId ?? null, oid);
      const exact = this.capabilities.get(exactKey);
      if (exact && exact.expiresAt > nowMs) {
        this.capabilities.delete(exactKey);
        this.capabilities.set(exactKey, exact);
        return exact;
      }
      return null;
    }

    for (const [key, cap] of this.capabilities) {
      if (cap.threadId === params.threadId && cap.blobOid === oid && cap.expiresAt > nowMs) {
        this.capabilities.delete(key);
        this.capabilities.set(key, cap);
        return cap;
      }
    }
    return null;
  }

  /**
   * Verifies `git cat-file -s <= 100MiB`, sniffs leading blob bytes for LFS pointer vs
   * allowed magic-byte MIME, and enforces the per-kind byte ceiling.
   */
  async inspectBlob(
    repoPath: string,
    blobOid: string,
    filePath?: string,
  ): Promise<InspectDiffBlobResult> {
    const oid = blobOid.trim().toLowerCase();
    if (!HEX_OID_RE.test(oid) || /^0+$/.test(oid)) {
      return {
        ok: false,
        errorCode: "INVALID_REQUEST",
        message: `Invalid Git blob OID: ${JSON.stringify(blobOid)}`,
      };
    }

    const env = createIsolatedGitEnv();
    let byteLength: number;
    try {
      const { stdout } = await execGit(["cat-file", "-s", oid], {
        cwd: resolve(repoPath),
        env,
        timeout: 10_000,
      });
      const parsed = Number.parseInt(stdout.trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return {
          ok: false,
          errorCode: "INVALID_REQUEST",
          message: `Git blob ${oid} is empty or invalid`,
        };
      }
      byteLength = parsed;
    } catch {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        message: `Git blob ${oid} not found in repository`,
      };
    }

    if (byteLength > MAX_VIDEO_ARTIFACT_BYTES) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `Git blob ${oid} (${byteLength} bytes) exceeds 100 MiB cap`,
      };
    }

    const headBuf = await this.readBlobHead(resolve(repoPath), oid, HEADER_SNIFF_BYTES).catch(
      () => null,
    );
    if (!headBuf) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        message: `Failed to read Git blob ${oid}`,
      };
    }

    if (isGitLfsPointerBuffer(headBuf)) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_MEDIA_TYPE",
        message: `Git blob ${oid} is a Git LFS pointer rather than raw media bytes`,
        isLfsPointer: true,
      };
    }

    const mimeMatch = detectVerifiedMediaMime(headBuf, filePath);
    if (!mimeMatch) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_MEDIA_TYPE",
        message: `Git blob ${oid} is not a supported v1 media type`,
      };
    }

    if (byteLength > mimeMatch.maxBytes) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `Git blob ${oid} (${byteLength} bytes) exceeds ${mimeMatch.kind} cap (${mimeMatch.maxBytes} bytes)`,
      };
    }

    return {
      ok: true,
      blobOid: oid,
      repoPath: resolve(repoPath),
      mimeType: mimeMatch.mimeType,
      kind: mimeMatch.kind,
      byteLength,
    };
  }

  private async readBlobHead(repoPath: string, oid: string, maxBytes: number): Promise<Buffer> {
    return new Promise<Buffer>((resolvePromise, rejectPromise) => {
      const child = spawn(gitExecutable(), gitArgs(["cat-file", "blob", oid]), {
        windowsHide: true,
        cwd: repoPath,
        env: createIsolatedGitEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (err) {
          rejectPromise(err);
        } else {
          resolvePromise(Buffer.concat(chunks, total));
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          total += slice.length;
        }
        if (total >= maxBytes && !settled) {
          child.kill("SIGTERM");
          finish();
        }
      });
      child.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      child.on("close", (code) => {
        if (settled) {
          return;
        }
        if (code === 0) {
          finish();
        } else {
          finish(new Error(`git cat-file blob ${oid} failed with exit code ${code}`));
        }
      });
    });
  }

  /** Spawns a direct streaming `git cat-file blob <oid>` handle for streaming delivery. */
  openBlobStream(
    repoPath: string,
    blobOid: string,
  ): { readonly stream: Readable; readonly kill: () => void } {
    const oid = blobOid.trim().toLowerCase();
    if (!HEX_OID_RE.test(oid) || /^0+$/.test(oid)) {
      throw new Error(`Invalid Git blob OID: ${blobOid}`);
    }
    const child = spawn(gitExecutable(), gitArgs(["cat-file", "blob", oid]), {
      windowsHide: true,
      cwd: resolve(repoPath),
      env: createIsolatedGitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    return {
      stream: child.stdout,
      kill: () => {
        if (!child.killed) {
          child.kill("SIGTERM");
        }
      },
    };
  }

  /**
   * Materializes an inspected Git blob to a `0600` temp file under `cacheDir` (single-flight
   * & refcounted) so HTTP `Range` and E2EE chunk reads can seek in O(1) without respawning `git`.
   */
  async materializeBlob(
    repoPath: string,
    blobOid: string,
    filePath?: string,
  ): Promise<
    | { readonly ok: true; readonly value: MaterializedDiffBlob }
    | { readonly ok: false; readonly errorCode: MediaErrorCode; readonly message: string }
  > {
    if (this.closed) {
      return { ok: false, errorCode: "INTERNAL", message: "DiffBlobRegistry is closed" };
    }
    const oid = blobOid.trim().toLowerCase();
    const resolvedRepo = resolve(repoPath);
    const key = `${resolvedRepo}\0${oid}`;

    const cached = this.materialized.get(key);
    if (cached) {
      const st = await this.statFile(cached.filePath);
      const stillCurrent = this.materialized.get(key) === cached;
      if (st?.isFile() && st.size === cached.byteLength && stillCurrent) {
        this.materialized.delete(key);
        this.materialized.set(key, cached);
        return {
          ok: true,
          value: {
            filePath: cached.filePath,
            byteLength: cached.byteLength,
            sha256: cached.sha256,
            mimeType: cached.mimeType,
            kind: cached.kind,
            retain: () => this.retainMaterialized(key),
          },
        };
      }
      if (stillCurrent) {
        this.materialized.delete(key);
        this.totalCacheBytes = Math.max(0, this.totalCacheBytes - cached.byteLength);
      }
    }

    const inFlight = this.materializeInFlight.get(key);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.doMaterializeBlob(key, resolvedRepo, oid, filePath);
    this.materializeInFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.materializeInFlight.get(key) === promise) {
        this.materializeInFlight.delete(key);
      }
    }
  }

  private retainMaterialized(key: string): () => void {
    const entry = this.materialized.get(key);
    if (entry) {
      entry.refCount += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const cur = this.materialized.get(key);
      if (cur) {
        cur.refCount = Math.max(0, cur.refCount - 1);
      }
    };
  }

  private async doMaterializeBlob(
    key: string,
    repoPath: string,
    oid: string,
    filePath?: string,
  ): Promise<
    | { readonly ok: true; readonly value: MaterializedDiffBlob }
    | { readonly ok: false; readonly errorCode: MediaErrorCode; readonly message: string }
  > {
    const inspected = await this.inspectBlob(repoPath, oid, filePath);
    if (!inspected.ok) {
      return {
        ok: false,
        errorCode: inspected.errorCode,
        message: inspected.message,
      };
    }
    if (inspected.byteLength > this.maxCacheBytes) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `Git diff blob ${oid} (${inspected.byteLength} bytes) exceeds media-diff-cache limit (${this.maxCacheBytes} bytes)`,
      };
    }
    this.evictMaterializedOverflow(this.pendingCacheBytes + inspected.byteLength);
    if (this.totalCacheBytes + this.pendingCacheBytes + inspected.byteLength > this.maxCacheBytes) {
      return {
        ok: false,
        errorCode: "TOO_LARGE",
        message: `media-diff-cache byte ceiling (${this.maxCacheBytes} bytes) exceeded by active diff blobs`,
      };
    }

    this.pendingCacheBytes += inspected.byteLength;
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      const tmpTarget = join(this.cacheDir, `.tmp-${ulid()}`);
      const finalTarget = join(this.cacheDir, `${oid}-${ulid().slice(-6)}.blob`);

      const fh = await open(
        tmpTarget,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      const hasher = createHash("sha256");
      let written = 0;
      try {
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const child = spawn(gitExecutable(), gitArgs(["cat-file", "blob", oid]), {
            windowsHide: true,
            cwd: repoPath,
            env: createIsolatedGitEnv(),
            stdio: ["ignore", "pipe", "pipe"],
          });
          const stderrChunks: Buffer[] = [];
          let writeChain = Promise.resolve();
          let failed = false;

          const fail = (err: Error) => {
            if (!failed) {
              failed = true;
              child.kill("SIGTERM");
              rejectPromise(err);
            }
          };

          child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
          child.stdout.on("data", (chunk: Buffer) => {
            written += chunk.length;
            if (written > inspected.byteLength) {
              fail(
                new Error(`Git blob ${oid} exceeded expected byteLength ${inspected.byteLength}`),
              );
              return;
            }
            hasher.update(chunk);
            writeChain = writeChain.then(async () => {
              let off = 0;
              while (off < chunk.length) {
                const res = await fh.write(chunk, off, chunk.length - off);
                if (res.bytesWritten <= 0) {
                  throw new Error("Short write materializing git blob");
                }
                off += res.bytesWritten;
              }
            });
            writeChain.catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
          });
          child.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
          child.on("close", (code) => {
            if (failed) {
              return;
            }
            writeChain
              .then(() => {
                if (code !== 0) {
                  const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
                  rejectPromise(new Error(`git cat-file blob ${oid} exited ${code}: ${detail}`));
                } else if (written !== inspected.byteLength) {
                  rejectPromise(
                    new Error(
                      `Git blob ${oid} size mismatch (${written} !== ${inspected.byteLength})`,
                    ),
                  );
                } else {
                  resolvePromise();
                }
              })
              .catch(rejectPromise);
          });
        });

        await fh.sync();
        await fh.close();
        await rename(tmpTarget, finalTarget);
        await chmod(finalTarget, 0o600);
      } catch (err) {
        await fh.close().catch(() => undefined);
        await rm(tmpTarget, { force: true }).catch(() => undefined);
        await rm(finalTarget, { force: true }).catch(() => undefined);
        return {
          ok: false,
          errorCode: "INTERNAL",
          message: err instanceof Error ? err.message : String(err),
        };
      }

      const entry = {
        filePath: finalTarget,
        byteLength: inspected.byteLength,
        sha256: hasher.digest("hex"),
        mimeType: inspected.mimeType,
        kind: inspected.kind,
        refCount: 0,
      };
      this.materialized.set(key, entry);
      this.totalCacheBytes += entry.byteLength;
      this.evictMaterializedOverflow(0, key);

      return {
        ok: true,
        value: {
          filePath: entry.filePath,
          byteLength: entry.byteLength,
          sha256: entry.sha256,
          mimeType: entry.mimeType,
          kind: entry.kind,
          retain: () => this.retainMaterialized(key),
        },
      };
    } finally {
      this.pendingCacheBytes = Math.max(0, this.pendingCacheBytes - inspected.byteLength);
    }
  }

  private evictMaterializedOverflow(reserveIncomingBytes = 0, exemptKey?: string): void {
    for (const [key, entry] of this.materialized) {
      const withinCount = this.materialized.size <= this.maxMaterialized;
      const withinBytes = this.totalCacheBytes + reserveIncomingBytes <= this.maxCacheBytes;
      if (withinCount && withinBytes) {
        break;
      }
      if (key === exemptKey || entry.refCount > 0) {
        continue;
      }
      this.materialized.delete(key);
      this.totalCacheBytes = Math.max(0, this.totalCacheBytes - entry.byteLength);
      void rm(entry.filePath, { force: true }).catch(() => undefined);
    }
  }

  /** Sweeps any residual files left in `media-diff-cache` after an unclean shutdown. */
  async sweepStartupCache(): Promise<number> {
    const entries = await readdir(this.cacheDir, { withFileTypes: true }).catch(() => []);
    let removed = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const target = join(this.cacheDir, entry.name);
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.capabilities.clear();
    this.materialized.clear();
    this.totalCacheBytes = 0;
    await rm(this.cacheDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
