import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, open, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { MAX_MOBILE_VIDEO_BYTES } from "@anyprojects/contracts";
import { type ShimmedProcess, spawnWithShim } from "@anyprojects/mcp-bridge";
import { ulid } from "ulid";
import {
  hydrateLoginShellPath,
  mergePathEntries,
  parseLoginShellPath,
} from "../runtime/login-shell-path.js";
import { isOsSandboxAvailable, resolveRealpathOrAncestor } from "../verification/sandbox.js";
import type { MediaCasStore } from "./cas-store.js";
import { hasFtypMagic } from "./magic-mime.js";

const execFileAsync = promisify(execFile);

const MACOS_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
const DEFAULT_TRANSCODE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_QUEUE = 2;
const FFMPEG_MAX_OUTPUT_BYTES_ARG = "48000000";
const FFMPEG_LOOKUP_CACHE_TTL_MS = 60_000;
const FFMPEG_SHELL_TIMEOUT_MS = 3_000;
const FFMPEG_SHELL_MAX_BUFFER = 4 * 1024 * 1024;

export type TranscodeResult =
  | {
      readonly ok: true;
      readonly cachePath: string;
      readonly byteLength: number;
      readonly cached: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "transcode_unavailable" | "transfer_busy" | "too_large" | "failed";
      readonly message: string;
    };

export interface TranscodeSpawnOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly threadId: string;
  readonly shimPath?: string;
}

export interface MediaTranscoderOptions {
  readonly dataDir: string;
  readonly casStore?: MediaCasStore;
  readonly shimPath?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly osSandboxAvailableOverride?: boolean;
  readonly ffmpegPathOverride?: string | null;
  readonly timeoutMs?: number;
  readonly maxQueue?: number;
  readonly spawnOverride?: (opts: TranscodeSpawnOptions) => ShimmedProcess;
}

function escapeSbplString(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`Invalid control character in SBPL path: ${JSON.stringify(value)}`);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function findExecutableOnPath(binaryName: string, pathEnv: string | undefined): string | null {
  if (!pathEnv) {
    return null;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = join(dir, binaryName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

const ffmpegLookupCache = new Map<
  string,
  { readonly path: string | null; readonly expiresAt: number }
>();
const ffmpegLookupInFlight = new Map<string, Promise<string | null>>();

export function resetFfmpegLookupCacheForTest(): void {
  ffmpegLookupCache.clear();
  ffmpegLookupInFlight.clear();
}

export function resolveFfmpegExecutable(hostEnv?: NodeJS.ProcessEnv): string | null {
  const envCopy: NodeJS.ProcessEnv = { ...(hostEnv ?? process.env) };
  const direct = findExecutableOnPath("ffmpeg", envCopy["PATH"]);
  if (direct) {
    return direct;
  }
  const hydrated = hydrateLoginShellPath({ env: envCopy, stdinIsTTY: false });
  if (hydrated.hydrated && hydrated.path) {
    return findExecutableOnPath("ffmpeg", hydrated.path);
  }
  return null;
}

export async function resolveFfmpegExecutableAsync(
  hostEnv?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const envCopy: NodeJS.ProcessEnv = { ...(hostEnv ?? process.env) };
  const direct = findExecutableOnPath("ffmpeg", envCopy["PATH"]);
  if (direct) {
    return direct;
  }
  if (envCopy["ANYPROJECTS_SKIP_LOGIN_SHELL_PATH"] === "1") {
    return null;
  }
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return null;
  }
  const rawShell = envCopy["SHELL"]?.trim();
  const shell = rawShell?.startsWith("/")
    ? rawShell
    : platform === "darwin"
      ? "/bin/zsh"
      : "/bin/sh";
  const cacheKey = `${shell}\0${envCopy["PATH"] ?? ""}`;
  const now = Date.now();
  const cached = ffmpegLookupCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.path;
  }
  const existing = ffmpegLookupInFlight.get(cacheKey);
  if (existing) {
    return existing;
  }
  const lookup = (async (): Promise<string | null> => {
    let resolved: string | null = null;
    try {
      const { stdout } = await execFileAsync(shell, ["-lic", "env -0"], {
        timeout: FFMPEG_SHELL_TIMEOUT_MS,
        maxBuffer: FFMPEG_SHELL_MAX_BUFFER,
        killSignal: "SIGKILL",
      });
      const loginPath = parseLoginShellPath(stdout);
      if (loginPath) {
        const merged = mergePathEntries(loginPath, envCopy["PATH"]);
        resolved = findExecutableOnPath("ffmpeg", merged);
      }
    } catch {
      resolved = null;
    }
    ffmpegLookupCache.set(cacheKey, {
      path: resolved,
      expiresAt: Date.now() + FFMPEG_LOOKUP_CACHE_TTL_MS,
    });
    return resolved;
  })();
  ffmpegLookupInFlight.set(cacheKey, lookup);
  try {
    return await lookup;
  } finally {
    if (ffmpegLookupInFlight.get(cacheKey) === lookup) {
      ffmpegLookupInFlight.delete(cacheKey);
    }
  }
}

function isInsideDirectory(candidate: string, parentDir: string): boolean {
  return candidate === parentDir || candidate.startsWith(`${parentDir}/`);
}

/**
 * Builds the minimal macOS Seatbelt SBPL profile for sandboxed `ffmpeg` WebM->MP4 transcoding:
 * - `(deny network*)`
 * - `(deny file-write*)`
 * - Deny `<dataDir>` and `$HOME` reads/writes (except the single literal input CAS path,
 *   `<transcodeTmpDir>`, and a user-local `ffmpeg` prefix if `ffmpeg` resides under `$HOME`)
 * - Allow writes ONLY to `<transcodeTmpDir>` and `/dev/null`
 */
export function buildTranscoderSbplProfile(options: {
  readonly realDataDir: string;
  readonly realInputCasPath: string;
  readonly realTranscodeTmpDir: string;
  readonly realHomeDir?: string;
  readonly ffmpegPath?: string;
}): string {
  const realDataDir = resolveRealpathOrAncestor(options.realDataDir);
  const realInputCasPath = resolveRealpathOrAncestor(options.realInputCasPath);
  const realTranscodeTmpDir = resolveRealpathOrAncestor(options.realTranscodeTmpDir);
  const realHomeDir = resolveRealpathOrAncestor(options.realHomeDir ?? homedir());

  const homeFfmpegAllows: string[] = [];
  if (options.ffmpegPath) {
    const resolvedBin = resolveRealpathOrAncestor(options.ffmpegPath);
    if (isInsideDirectory(resolvedBin, realHomeDir)) {
      homeFfmpegAllows.push(`(allow file-read* (literal "${escapeSbplString(resolvedBin)}"))`);
      const binDir = dirname(resolvedBin);
      const toolPrefix = dirname(binDir);
      if (
        basename(binDir) === "bin" &&
        toolPrefix !== realHomeDir &&
        isInsideDirectory(toolPrefix, realHomeDir)
      ) {
        const libDir = join(toolPrefix, "lib");
        homeFfmpegAllows.push(`(allow file-read* (subpath "${escapeSbplString(libDir)}"))`);
      }
      if (options.ffmpegPath !== resolvedBin) {
        homeFfmpegAllows.push(
          `(allow file-read* (literal "${escapeSbplString(resolve(options.ffmpegPath))}"))`,
        );
      }
    }
  }

  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(deny file-read* file-write* (subpath "${escapeSbplString(realHomeDir)}"))`,
    ...homeFfmpegAllows,
    `(deny file-read* file-write* (subpath "${escapeSbplString(realDataDir)}"))`,
    `(allow file-read* (literal "${escapeSbplString(realInputCasPath)}"))`,
    `(allow file-read* (subpath "${escapeSbplString(realTranscodeTmpDir)}"))`,
    "(allow file-write*",
    `  (subpath "${escapeSbplString(realTranscodeTmpDir)}")`,
    '  (literal "/dev/null"))',
  ].join("\n");
}

export function buildTranscodeFfmpegArgs(inputPath: string, outputPath: string): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "file,pipe",
    "-f",
    "matroska",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-dn",
    "-sn",
    "-t",
    "600",
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "26",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    "-fs",
    FFMPEG_MAX_OUTPUT_BYTES_ARG,
    "-y",
    outputPath,
  ];
}

/**
 * Sandboxed `ffmpeg` on-demand WebM -> H.264 MP4 transcoder (`AC-904`):
 * - Never executes unsandboxed `ffmpeg`; returns `transcode_unavailable` if `sandbox-exec` or `ffmpeg` is absent.
 * - Single-flight per `sha256`, `Semaphore(1)`, max queue depth 2, 60s timeout.
 * - Verifies output `<= 48 MiB` + `ftyp` magic, then atomically renames to `<dataDir>/media-cache/<sha256>.h264.mp4`.
 */
export class MediaTranscoder {
  readonly dataDir: string;
  readonly mediaCacheDir: string;
  private readonly casStore: MediaCasStore | undefined;
  private readonly shimPath: string | undefined;
  private readonly hostEnv: NodeJS.ProcessEnv | undefined;
  private readonly osSandboxAvailableOverride: boolean | undefined;
  private readonly ffmpegPathOverride: string | null | undefined;
  private readonly timeoutMs: number;
  private readonly maxQueue: number;
  private readonly spawnOverride: ((opts: TranscodeSpawnOptions) => ShimmedProcess) | undefined;

  private readonly inFlightBySha256 = new Map<string, Promise<TranscodeResult>>();
  private activeCount = 0;
  private readonly waitQueue: Array<() => void> = [];
  private closed = false;
  private readonly shutdownController = new AbortController();

  constructor(options: MediaTranscoderOptions) {
    this.dataDir = resolve(options.dataDir);
    this.mediaCacheDir = join(this.dataDir, "media-cache");
    this.casStore = options.casStore;
    this.shimPath = options.shimPath;
    this.hostEnv = options.hostEnv;
    this.osSandboxAvailableOverride = options.osSandboxAvailableOverride;
    this.ffmpegPathOverride = options.ffmpegPathOverride;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TRANSCODE_TIMEOUT_MS;
    this.maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
    this.spawnOverride = options.spawnOverride;
  }

  private async tryReadValidCache(cachePath: string): Promise<number | null> {
    const st = await stat(cachePath).catch(() => null);
    if (!st?.isFile() || st.size < 12 || st.size > MAX_MOBILE_VIDEO_BYTES) {
      return null;
    }
    const fh = await open(cachePath, "r").catch(() => null);
    if (!fh) {
      return null;
    }
    try {
      const buf = Buffer.allocUnsafe(16);
      const { bytesRead } = await fh.read(buf, 0, 16, 0);
      if (bytesRead < 12 || !hasFtypMagic(buf.subarray(0, bytesRead))) {
        return null;
      }
      return st.size;
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  async transcodeWebmToMp4(options: {
    readonly sha256: string;
    readonly inputPath?: string;
    readonly writeVerifiedInput?: (destination: string) => Promise<void>;
    readonly signal?: AbortSignal;
  }): Promise<TranscodeResult> {
    if (this.closed) {
      return {
        ok: false,
        reason: "failed",
        message: "MediaTranscoder is closed",
      };
    }

    const existing = this.inFlightBySha256.get(options.sha256);
    if (existing) {
      return existing;
    }

    const cachePath = join(this.mediaCacheDir, `${options.sha256}.h264.mp4`);
    const combinedSignal = options.signal
      ? AbortSignal.any([this.shutdownController.signal, options.signal])
      : this.shutdownController.signal;

    const job = (async (): Promise<TranscodeResult> => {
      const cachedSize = await this.tryReadValidCache(cachePath);
      if (cachedSize !== null) {
        return {
          ok: true,
          cachePath,
          byteLength: cachedSize,
          cached: true,
        };
      }

      if (!isOsSandboxAvailable(this.osSandboxAvailableOverride)) {
        return {
          ok: false,
          reason: "transcode_unavailable",
          message: "OS sandbox (sandbox-exec) is unavailable for ffmpeg transcoding",
        };
      }

      if (this.activeCount >= 1 && this.waitQueue.length >= this.maxQueue) {
        return {
          ok: false,
          reason: "transfer_busy",
          message: "Media transcoder queue is full",
        };
      }

      const ffmpegPath =
        this.ffmpegPathOverride !== undefined
          ? this.ffmpegPathOverride
          : await resolveFfmpegExecutableAsync(this.hostEnv);
      if (!ffmpegPath) {
        return {
          ok: false,
          reason: "transcode_unavailable",
          message: "ffmpeg executable was not found in login-shell PATH",
        };
      }

      if (this.activeCount >= 1 && this.waitQueue.length >= this.maxQueue) {
        return {
          ok: false,
          reason: "transfer_busy",
          message: "Media transcoder queue is full",
        };
      }

      return this.runSingleFlightTranscode(
        options.sha256,
        options.inputPath ?? this.casStore?.getCasPath(options.sha256) ?? "",
        cachePath,
        ffmpegPath,
        combinedSignal,
        options.writeVerifiedInput,
      );
    })();
    this.inFlightBySha256.set(options.sha256, job);
    try {
      return await job;
    } finally {
      if (this.inFlightBySha256.get(options.sha256) === job) {
        this.inFlightBySha256.delete(options.sha256);
      }
    }
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < 1) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolveSlot) => {
      this.waitQueue.push(() => {
        this.activeCount += 1;
        resolveSlot();
      });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  /** Aborts active and queued transcodes and waits for in-flight processes to settle on shutdown. */
  async close(): Promise<void> {
    this.closed = true;
    this.shutdownController.abort();
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      if (next) {
        next();
      }
    }
    if (this.inFlightBySha256.size > 0) {
      await Promise.allSettled([...this.inFlightBySha256.values()]);
    }
  }

  private async runSingleFlightTranscode(
    sha256: string,
    inputPath: string,
    cachePath: string,
    ffmpegPath: string,
    signal?: AbortSignal,
    writeVerifiedInput?: (destination: string) => Promise<void>,
  ): Promise<TranscodeResult> {
    if (!writeVerifiedInput && (!inputPath || !existsSync(inputPath))) {
      return {
        ok: false,
        reason: "failed",
        message: `Input CAS blob not found for ${sha256}`,
      };
    }

    const releaseStream = this.casStore?.retainStream(sha256);
    let slotAcquired = false;
    let transcodeTmpDir: string | null = null;

    try {
      await this.acquireSlot();
      slotAcquired = true;

      if (signal?.aborted) {
        return { ok: false, reason: "failed", message: "Transcode aborted" };
      }

      // Re-check cache after waiting in queue.
      const rechecked = await this.tryReadValidCache(cachePath);
      if (rechecked !== null) {
        return { ok: true, cachePath, byteLength: rechecked, cached: true };
      }

      const realTmpRoot = realpathSync(tmpdir());
      transcodeTmpDir = await mkdtemp(join(realTmpRoot, "anyprojects-transcode-"));
      await chmod(transcodeTmpDir, 0o700);
      const realTmpDir = realpathSync(transcodeTmpDir);
      // 変換キャッシュを再確認した後にだけ、検証済みの入力を専用ディレクトリへコピーする。
      const realInputPath = writeVerifiedInput
        ? join(realTmpDir, "input.webm")
        : resolveRealpathOrAncestor(inputPath);
      if (writeVerifiedInput) await writeVerifiedInput(realInputPath);
      const tmpOutPath = join(realTmpDir, `${sha256}.mp4`);

      const sbpl = buildTranscoderSbplProfile({
        realDataDir: this.dataDir,
        realInputCasPath: realInputPath,
        realTranscodeTmpDir: realTmpDir,
        ffmpegPath,
      });

      const ffmpegArgs = buildTranscodeFfmpegArgs(realInputPath, tmpOutPath);
      const spawnOpts: TranscodeSpawnOptions = {
        command: MACOS_SANDBOX_EXEC_PATH,
        args: ["-p", sbpl, ffmpegPath, ...ffmpegArgs],
        cwd: realTmpDir,
        env: {
          PATH: (this.hostEnv ?? process.env)["PATH"] ?? "/usr/bin:/bin",
          HOME: realTmpDir,
          TMPDIR: realTmpDir,
        },
        threadId: `transcode-${sha256.slice(0, 12)}`,
        ...(this.shimPath ? { shimPath: this.shimPath } : {}),
      };

      const shimmed = this.spawnOverride ? this.spawnOverride(spawnOpts) : spawnWithShim(spawnOpts);

      const stderrChunks: Buffer[] = [];
      shimmed.child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrChunks.reduce((acc, b) => acc + b.length, 0) < 32 * 1024) {
          stderrChunks.push(chunk);
        }
      });
      shimmed.child.stdin?.on("error", () => undefined);
      shimmed.child.stdin?.end();

      let timedOut = false;
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        void shimmed.stop().catch(() => undefined);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        void shimmed.stop().catch(() => undefined);
      }, this.timeoutMs);
      timer.unref();

      let exitRes: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
      try {
        exitRes = await shimmed.exited;
      } finally {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      }

      if (aborted) {
        return { ok: false, reason: "failed", message: "Transcode aborted" };
      }
      if (timedOut) {
        return {
          ok: false,
          reason: "failed",
          message: `ffmpeg transcode timed out after ${this.timeoutMs}ms`,
        };
      }
      if (exitRes.code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        return {
          ok: false,
          reason: "failed",
          message: `ffmpeg exited with code ${exitRes.code}${stderrText ? `: ${stderrText}` : ""}`,
        };
      }

      const validSize = await this.tryReadValidCache(tmpOutPath);
      if (validSize === null) {
        const outStat = await stat(tmpOutPath).catch(() => null);
        if (outStat && outStat.size > MAX_MOBILE_VIDEO_BYTES) {
          return {
            ok: false,
            reason: "too_large",
            message: `Transcoded output (${outStat.size} bytes) exceeds 48 MiB ceiling`,
          };
        }
        return {
          ok: false,
          reason: "failed",
          message: "Transcoded output failed MP4 ftyp magic or size verification",
        };
      }

      let releaseCacheReservation: (() => void) | undefined;
      try {
        if (this.casStore) {
          const cap = await this.casStore.ensureCacheCapacityForBytes(validSize);
          if (!cap.ok) {
            return {
              ok: false,
              reason: "too_large",
              message: cap.message,
            };
          }
          releaseCacheReservation = cap.release;
        }

        await mkdir(this.mediaCacheDir, { recursive: true, mode: 0o700 });
        await chmod(this.mediaCacheDir, 0o700).catch(() => undefined);

        try {
          await rename(tmpOutPath, cachePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EXDEV") {
            const stagingTarget = join(this.mediaCacheDir, `.tmp-${ulid()}.mp4`);
            try {
              await copyFile(tmpOutPath, stagingTarget);
              const fh = await open(stagingTarget, "r+");
              try {
                await fh.sync();
              } finally {
                await fh.close();
              }
              await rename(stagingTarget, cachePath);
            } catch (copyErr) {
              await unlink(stagingTarget).catch(() => undefined);
              throw copyErr;
            }
          } else {
            throw err;
          }
        }
        await chmod(cachePath, 0o600);
      } finally {
        releaseCacheReservation?.();
      }

      return {
        ok: true,
        cachePath,
        byteLength: validSize,
        cached: false,
      };
    } catch (err) {
      return {
        ok: false,
        reason: "failed",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (slotAcquired) {
        this.releaseSlot();
      }
      if (transcodeTmpDir) {
        await rm(transcodeTmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
      releaseStream?.();
    }
  }
}
