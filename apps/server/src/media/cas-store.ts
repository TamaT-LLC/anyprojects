import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, stat, statfs, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  DEFAULT_MEDIA_CAS_QUOTA_BYTES,
  type MediaArtifact,
  type MediaKind,
  MIN_MEDIA_FREE_DISK_BYTES,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";
import { ingestVerifiedMediaToStaging } from "./verified-open.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export function casBlobPath(root: string, sha256: string): string {
  if (!SHA256_HEX_RE.test(sha256)) throw new Error(`Invalid sha256 for CAS path: ${sha256}`);
  return join(root, sha256.slice(0, 2), sha256);
}
const DEFAULT_MEDIA_CACHE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface MediaCasStoreOptions {
  readonly dataDir: string;
  readonly mainDb?: Pick<
    MainDb,
    "countAvailableRefsBySha256" | "listEvictableMediaArtifacts" | "listAllAvailableMediaSha256s"
  >;
  readonly quotaBytes?: number;
  readonly minFreeDiskBytes?: number;
  readonly cacheRetentionMs?: number;
  readonly onEvictArtifacts?: (
    artifactIds: readonly string[],
    reason: "quota" | "retention",
    artifacts: readonly MediaArtifact[],
  ) => Promise<void>;
  readonly countAvailableRefsBySha256?: (sha256: string) => number;
  readonly listEvictableMediaArtifacts?: () => readonly MediaArtifact[];
  readonly statfsFn?: (
    path: string,
  ) => Promise<{ readonly bavail: number; readonly bsize: number }>;
  readonly now?: () => number;
}

export interface CasIngestSuccess {
  readonly ok: true;
  readonly sha256: string;
  readonly casPath: string;
  readonly kind: MediaKind;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly relativePath: string;
  readonly deduplicated: boolean;
  readonly releaseLease: () => void;
}

export interface CasIngestFailure {
  readonly ok: false;
  readonly errorCode:
    | "INVALID_REQUEST"
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "TOO_LARGE"
    | "UNSUPPORTED_MEDIA_TYPE"
    | "INTERNAL";
  readonly message: string;
  readonly unchanged?: boolean;
}

export type CasIngestResult = CasIngestSuccess | CasIngestFailure;

export interface MediaCasSweepResult {
  readonly removedStagingFiles: number;
  readonly removedCasBlobs: number;
  readonly removedCacheFiles: number;
}

export class MediaCasStore {
  readonly dataDir: string;
  readonly mediaRoot: string;
  readonly stagingDir: string;
  readonly mediaCacheDir: string;
  readonly quotaBytes: number;
  readonly minFreeDiskBytes: number;
  private readonly cacheRetentionMs: number;
  private readonly onEvictArtifacts:
    | ((
        artifactIds: readonly string[],
        reason: "quota" | "retention",
        artifacts: readonly MediaArtifact[],
      ) => Promise<void>)
    | undefined;
  private readonly countRefs: (sha256: string) => number;
  private readonly listEvictable: () => readonly MediaArtifact[];
  private readonly statfsFn: (
    path: string,
  ) => Promise<{ readonly bavail: number; readonly bsize: number }>;
  private readonly now: () => number;

  private readonly leases = new Map<string, number>();
  private readonly activeStreams = new Map<string, number>();
  private reservedBytes = 0;
  private publishChain: Promise<void> = Promise.resolve();

  constructor(options: MediaCasStoreOptions) {
    this.dataDir = resolve(options.dataDir);
    this.mediaRoot = join(this.dataDir, "media");
    this.stagingDir = join(this.mediaRoot, "staging");
    this.mediaCacheDir = join(this.dataDir, "media-cache");
    this.quotaBytes = options.quotaBytes ?? DEFAULT_MEDIA_CAS_QUOTA_BYTES;
    this.minFreeDiskBytes = options.minFreeDiskBytes ?? MIN_MEDIA_FREE_DISK_BYTES;
    this.cacheRetentionMs = options.cacheRetentionMs ?? DEFAULT_MEDIA_CACHE_RETENTION_MS;
    this.onEvictArtifacts = options.onEvictArtifacts;
    this.countRefs =
      options.countAvailableRefsBySha256 ??
      ((sha256) => options.mainDb?.countAvailableRefsBySha256(sha256) ?? 0);
    this.listEvictable =
      options.listEvictableMediaArtifacts ??
      (() => options.mainDb?.listEvictableMediaArtifacts() ?? []);
    this.statfsFn =
      options.statfsFn ??
      (async (targetPath) => {
        const res = await statfs(targetPath);
        return { bavail: Number(res.bavail), bsize: Number(res.bsize) };
      });
    this.now = options.now ?? (() => Date.now());
  }

  getCasPath(sha256: string): string {
    return casBlobPath(this.mediaRoot, sha256);
  }

  getMediaCachePath(sha256: string): string {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new Error(`Invalid sha256 for media-cache path: ${sha256}`);
    }
    return join(this.mediaCacheDir, `${sha256}.h264.mp4`);
  }

  isLeased(sha256: string): boolean {
    return (this.leases.get(sha256) ?? 0) > 0;
  }

  isStreaming(sha256: string): boolean {
    return (this.activeStreams.get(sha256) ?? 0) > 0;
  }

  getLeaseCount(sha256: string): number {
    return this.leases.get(sha256) ?? 0;
  }

  getActiveStreamCount(sha256: string): number {
    return this.activeStreams.get(sha256) ?? 0;
  }

  /** Acquires an in-memory lease for `sha256`, preventing quota/orphan deletion until released. */
  acquireLease(sha256: string): () => void {
    this.leases.set(sha256, (this.leases.get(sha256) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = (this.leases.get(sha256) ?? 0) - 1;
      if (next <= 0) {
        this.leases.delete(sha256);
      } else {
        this.leases.set(sha256, next);
      }
    };
  }

  /** Retains an active stream counter for `sha256`, protecting both CAS and derived cache files. */
  retainStream(sha256: string): () => void {
    this.activeStreams.set(sha256, (this.activeStreams.get(sha256) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = (this.activeStreams.get(sha256) ?? 0) - 1;
      if (next <= 0) {
        this.activeStreams.delete(sha256);
      } else {
        this.activeStreams.set(sha256, next);
      }
    };
  }

  /**
   * Serializes quota checks, byte reservations, and CAS eviction/publication so concurrent
   * ingests never bypass `quotaBytes` or `minFreeDiskBytes`.
   */
  private withPublishLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.publishChain.then(fn, fn);
    this.publishChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Computes total bytes currently occupied by `<dataDir>/media/<ab>/*` and `<dataDir>/media-cache/*`. */
  async computeUsedBytes(): Promise<number> {
    let total = 0;

    if (existsSync(this.mediaRoot)) {
      const topEntries = await readdir(this.mediaRoot, { withFileTypes: true }).catch(() => []);
      for (const entry of topEntries) {
        if (entry.name === "staging" || entry.isSymbolicLink() || !entry.isDirectory()) {
          continue;
        }
        const subDir = join(this.mediaRoot, entry.name);
        const blobs = await readdir(subDir, { withFileTypes: true }).catch(() => []);
        for (const blob of blobs) {
          if (blob.isSymbolicLink() || !blob.isFile()) {
            continue;
          }
          const st = await lstat(join(subDir, blob.name)).catch(() => null);
          if (st?.isFile()) {
            total += st.size;
          }
        }
      }
    }

    if (existsSync(this.mediaCacheDir)) {
      const cacheEntries = await readdir(this.mediaCacheDir, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of cacheEntries) {
        if (entry.isSymbolicLink() || !entry.isFile()) {
          continue;
        }
        const st = await lstat(join(this.mediaCacheDir, entry.name)).catch(() => null);
        if (st?.isFile()) {
          total += st.size;
        }
      }
    }

    return total;
  }

  async getFreeDiskBytes(): Promise<number> {
    await mkdir(this.mediaRoot, { recursive: true, mode: 0o700 });
    const fsStats = await this.statfsFn(this.mediaRoot);
    return Math.max(0, fsStats.bavail * fsStats.bsize);
  }

  /**
   * Reserves `neededBytes` against `quotaBytes` and `minFreeDiskBytes`.
   * Pre-checks reclaimable bytes before evicting anything, evicts regenerable `media-cache`
   * before primary CAS blobs (`onEvictArtifacts` BEFORE `unlink`), and credits only succeeded unlinks.
   */
  private async ensureCapacityLocked(
    neededBytes: number,
    options?: { readonly alreadyStagedOnDisk?: boolean },
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    let usedBytes = await this.computeUsedBytes();
    let freeBytes = await this.getFreeDiskBytes();
    const effectiveFreeNeeded = options?.alreadyStagedOnDisk ? 0 : neededBytes;

    const hasCapacity = (): boolean =>
      usedBytes + this.reservedBytes + neededBytes <= this.quotaBytes &&
      freeBytes - this.reservedBytes - effectiveFreeNeeded >= this.minFreeDiskBytes;

    if (hasCapacity()) {
      return { ok: true };
    }

    const cacheItems: Array<{
      path: string;
      sha256: string | null;
      size: number;
      mtimeMs: number;
    }> = [];
    const seenCachePaths = new Set<string>();
    if (existsSync(this.mediaCacheDir)) {
      const cacheEntries = await readdir(this.mediaCacheDir, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of cacheEntries) {
        if (!entry.isFile() || entry.isSymbolicLink()) {
          continue;
        }
        const fullPath = join(this.mediaCacheDir, entry.name);
        const st = await lstat(fullPath).catch(() => null);
        if (!st?.isFile()) {
          continue;
        }
        const match = /^([0-9a-f]{64})\.h264\.mp4$/.exec(entry.name);
        const sha256 = match?.[1] ?? null;
        if (sha256 && (this.isLeased(sha256) || this.isStreaming(sha256))) {
          continue;
        }
        seenCachePaths.add(fullPath);
        cacheItems.push({
          path: fullPath,
          sha256,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
      cacheItems.sort((a, b) => a.mtimeMs - b.mtimeMs);
    }

    // Group evictable DB artifacts by sha256 in priority order (videos oldest first).
    const evictable = this.listEvictable();
    const groupsBySha = new Map<string, MediaArtifact[]>();
    for (const art of evictable) {
      let group = groupsBySha.get(art.sha256);
      if (!group) {
        group = [];
        groupsBySha.set(art.sha256, group);
      }
      group.push(art);
    }

    // Pre-check total reclaimable bytes before evicting any primary artifact.
    let reclaimableBytes = 0;
    for (const item of cacheItems) {
      reclaimableBytes += item.size;
    }
    for (const [sha256] of groupsBySha) {
      if (this.isLeased(sha256) || this.isStreaming(sha256)) {
        continue;
      }
      const casStat = await lstat(this.getCasPath(sha256)).catch(() => null);
      const casSize = casStat?.isFile() ? casStat.size : 0;
      const cachePath = this.getMediaCachePath(sha256);
      const cacheStat = seenCachePaths.has(cachePath)
        ? null
        : await lstat(cachePath).catch(() => null);
      const cacheSize = cacheStat?.isFile() ? cacheStat.size : 0;
      reclaimableBytes += casSize + cacheSize;
    }

    const canEverFit =
      Math.max(0, usedBytes - reclaimableBytes) + this.reservedBytes + neededBytes <=
        this.quotaBytes &&
      freeBytes + reclaimableBytes - this.reservedBytes - effectiveFreeNeeded >=
        this.minFreeDiskBytes;
    if (!canEverFit) {
      const reason =
        freeBytes + reclaimableBytes - this.reservedBytes - effectiveFreeNeeded <
        this.minFreeDiskBytes
          ? `Insufficient free disk space (free=${freeBytes}, reclaimable=${reclaimableBytes}, minFree=${this.minFreeDiskBytes}, needed=${neededBytes})`
          : `Media CAS quota exceeded (used=${usedBytes}, reclaimable=${reclaimableBytes}, quota=${this.quotaBytes}, needed=${neededBytes})`;
      return { ok: false, message: reason };
    }

    // 1. Evict regenerable media-cache entries before primary CAS blobs.
    for (const item of cacheItems) {
      if (hasCapacity()) {
        break;
      }
      if (item.sha256 && (this.isLeased(item.sha256) || this.isStreaming(item.sha256))) {
        continue;
      }
      const unlinked = await unlink(item.path).then(
        () => true,
        () => false,
      );
      if (unlinked) {
        usedBytes = Math.max(0, usedBytes - item.size);
        freeBytes += item.size;
      }
    }

    // 2. Evict oldest unleased, non-streaming primary artifacts via durable DB event BEFORE unlink.
    for (const [sha256, artifacts] of groupsBySha) {
      if (hasCapacity()) {
        break;
      }
      if (this.isLeased(sha256) || this.isStreaming(sha256)) {
        continue;
      }
      const artifactIds = artifacts.map((a) => a.id);
      if (this.onEvictArtifacts && artifactIds.length > 0) {
        await this.onEvictArtifacts(artifactIds, "quota", artifacts);
      }

      // Re-verify strictly right before unlink so concurrent retains/references are never broken.
      if (this.countRefs(sha256) === 0 && !this.isLeased(sha256) && !this.isStreaming(sha256)) {
        const casPath = this.getCasPath(sha256);
        const casStat = await lstat(casPath).catch(() => null);
        if (casStat?.isFile()) {
          const unlinkedCas = await unlink(casPath).then(
            () => true,
            () => false,
          );
          if (unlinkedCas) {
            usedBytes = Math.max(0, usedBytes - casStat.size);
            freeBytes += casStat.size;
          }
        }
        const cachePath = this.getMediaCachePath(sha256);
        const cacheStat = await lstat(cachePath).catch(() => null);
        if (cacheStat?.isFile()) {
          const unlinkedCache = await unlink(cachePath).then(
            () => true,
            () => false,
          );
          if (unlinkedCache) {
            usedBytes = Math.max(0, usedBytes - cacheStat.size);
            freeBytes += cacheStat.size;
          }
        }
      }
    }

    if (!hasCapacity()) {
      const reason =
        freeBytes - this.reservedBytes - effectiveFreeNeeded < this.minFreeDiskBytes
          ? `Insufficient free disk space (free=${freeBytes}, minFree=${this.minFreeDiskBytes}, needed=${neededBytes})`
          : `Media CAS quota exceeded (used=${usedBytes}, quota=${this.quotaBytes}, needed=${neededBytes})`;
      return { ok: false, message: reason };
    }

    return { ok: true };
  }

  /**
   * Reserves capacity in `media-cache` before publishing a derived transcoded file.
   * Caller MUST invoke `release()` in a `finally` block once rename/cleanup finishes.
   */
  async ensureCacheCapacityForBytes(
    neededBytes: number,
  ): Promise<{ ok: true; release: () => void } | { ok: false; message: string }> {
    return this.withPublishLock(async () => {
      const cap = await this.ensureCapacityLocked(neededBytes);
      if (!cap.ok) {
        return cap;
      }
      this.reservedBytes += neededBytes;
      let released = false;
      return {
        ok: true as const,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          this.reservedBytes = Math.max(0, this.reservedBytes - neededBytes);
        },
      };
    });
  }

  /**
   * Ingests a workspace file via single-fd verification into staging and publishes it atomically
   * into `<dataDir>/media/<sha256[0..2]>/<sha256>` while holding a `sha256` lease.
   * Caller MUST invoke `result.releaseLease()` inside a `finally` block after durable DB commit.
   */
  async ingestFromWorkspace(options: {
    readonly rootDir: string;
    readonly relativePath: string;
    readonly maxCeilingBytes?: number;
    readonly skipIfSha256Equals?: string;
    readonly onSizeKnown?: (statSize: number, kind: MediaKind) => string | null;
  }): Promise<CasIngestResult> {
    await mkdir(this.mediaRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });

    const staged = await ingestVerifiedMediaToStaging({
      rootDir: options.rootDir,
      relativePath: options.relativePath,
      stagingDir: this.stagingDir,
      ...(options.maxCeilingBytes !== undefined
        ? { maxCeilingBytes: options.maxCeilingBytes }
        : {}),
      ...(options.skipIfSha256Equals !== undefined
        ? { skipIfSha256Equals: options.skipIfSha256Equals }
        : {}),
      ...(options.onSizeKnown ? { onSizeKnown: options.onSizeKnown } : {}),
    });

    if (!staged.ok) {
      return staged;
    }

    const releaseLease = this.acquireLease(staged.sha256);
    let leaseHandedOff = false;

    try {
      const casPath = this.getCasPath(staged.sha256);
      const publishRes = await this.withPublishLock(async () => {
        const existingStat = await stat(casPath).catch(() => null);
        if (existingStat?.isFile() && existingStat.size === staged.byteLength) {
          await unlink(staged.stagingPath).catch(() => undefined);
          return { ok: true as const, deduplicated: true };
        }

        // stagingPath is already written on disk so statfs freeBytes already reflects staged.byteLength.
        const cap = await this.ensureCapacityLocked(staged.byteLength, {
          alreadyStagedOnDisk: true,
        });
        if (!cap.ok) {
          return { ok: false as const, message: cap.message };
        }

        this.reservedBytes += staged.byteLength;
        try {
          const parentDir = join(this.mediaRoot, staged.sha256.slice(0, 2));
          await mkdir(parentDir, { recursive: true, mode: 0o700 });
          await chmod(parentDir, 0o700).catch(() => undefined);

          // Ensure staging file is fsynced before atomic rename.
          const fh = await open(staged.stagingPath, "r+");
          try {
            await fh.sync();
          } finally {
            await fh.close();
          }

          await rename(staged.stagingPath, casPath);
          await chmod(casPath, 0o600);
          return { ok: true as const, deduplicated: false };
        } finally {
          this.reservedBytes = Math.max(0, this.reservedBytes - staged.byteLength);
        }
      });

      if (!publishRes.ok) {
        await unlink(staged.stagingPath).catch(() => undefined);
        return {
          ok: false,
          errorCode: "TOO_LARGE",
          message: publishRes.message,
        };
      }

      leaseHandedOff = true;
      return {
        ok: true,
        sha256: staged.sha256,
        casPath,
        kind: staged.kind,
        mimeType: staged.mimeType,
        byteLength: staged.byteLength,
        width: staged.width,
        height: staged.height,
        relativePath: staged.relativePath,
        deduplicated: publishRes.deduplicated,
        releaseLease,
      };
    } catch (err) {
      await unlink(staged.stagingPath).catch(() => undefined);
      return {
        ok: false,
        errorCode: "INTERNAL",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (!leaseHandedOff) {
        releaseLease();
      }
    }
  }

  /**
   * Releases an ingestion lease and, if the artifact was never persisted in DB
   * (`countAvailableRefsBySha256 === 0`) and no other leases or streams remain,
   * unlinks the orphaned CAS blob under `publishChain` so failed enqueues do not leak quota.
   */
  async releaseAndRollbackUncommitted(sha256: string, releaseLease: () => void): Promise<void> {
    await this.withPublishLock(async () => {
      releaseLease();
      if (
        this.getLeaseCount(sha256) === 0 &&
        this.getActiveStreamCount(sha256) === 0 &&
        this.countRefs(sha256) === 0
      ) {
        await unlink(this.getCasPath(sha256)).catch(() => undefined);
      }
    });
  }

  /**
   * Startup recovery Step 3 media sweep (`docs/02 §1.3`):
   * - Removes leftover `<dataDir>/media/staging/*` temporary files.
   * - Unlinks unreferenced CAS blobs under `<dataDir>/media/<ab>/<sha256>` that are neither
   *   in `referencedSha256s` nor currently leased/streaming.
   * - Unlinks unreferenced or expired derived files in `<dataDir>/media-cache/`.
   */
  async sweepStartupOrphans(referencedSha256s: ReadonlySet<string>): Promise<MediaCasSweepResult> {
    let removedStagingFiles = 0;
    let removedCasBlobs = 0;
    let removedCacheFiles = 0;

    if (existsSync(this.stagingDir)) {
      const stagingEntries = await readdir(this.stagingDir, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of stagingEntries) {
        if (entry.isFile() || entry.isSymbolicLink()) {
          await unlink(join(this.stagingDir, entry.name)).catch(() => undefined);
          removedStagingFiles += 1;
        }
      }
    }

    if (existsSync(this.mediaRoot)) {
      const shards = await readdir(this.mediaRoot, { withFileTypes: true }).catch(() => []);
      for (const shard of shards) {
        if (shard.name === "staging" || shard.isSymbolicLink() || !shard.isDirectory()) {
          continue;
        }
        const shardDir = join(this.mediaRoot, shard.name);
        const blobs = await readdir(shardDir, { withFileTypes: true }).catch(() => []);
        for (const blob of blobs) {
          if (blob.isSymbolicLink() || !blob.isFile()) {
            continue;
          }
          const sha256 = blob.name;
          if (
            (!SHA256_HEX_RE.test(sha256) || !referencedSha256s.has(sha256)) &&
            !this.isLeased(sha256) &&
            !this.isStreaming(sha256) &&
            this.countRefs(sha256) === 0
          ) {
            await unlink(join(shardDir, blob.name)).catch(() => undefined);
            removedCasBlobs += 1;
          }
        }
      }
    }

    if (existsSync(this.mediaCacheDir)) {
      const nowMs = this.now();
      const cacheEntries = await readdir(this.mediaCacheDir, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of cacheEntries) {
        if (entry.isSymbolicLink() || !entry.isFile()) {
          continue;
        }
        const fullPath = join(this.mediaCacheDir, entry.name);
        const match = /^([0-9a-f]{64})\.h264\.mp4$/.exec(entry.name);
        const sha256 = match?.[1] ?? null;
        if (sha256 && (this.isLeased(sha256) || this.isStreaming(sha256))) {
          continue;
        }
        const st = await lstat(fullPath).catch(() => null);
        const isExpired = st !== null && nowMs - st.mtimeMs > this.cacheRetentionMs;
        if (!sha256 || !referencedSha256s.has(sha256) || isExpired) {
          await unlink(fullPath).catch(() => undefined);
          removedCacheFiles += 1;
        }
      }
    }

    return {
      removedStagingFiles,
      removedCasBlobs,
      removedCacheFiles,
    };
  }
}
