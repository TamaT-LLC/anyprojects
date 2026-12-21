import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  MAX_ARTIFACTS_PER_SOURCE,
  MAX_IMAGE_PIXELS,
  MAX_MOBILE_VIDEO_BYTES,
  type MediaArtifact,
  type RepositoryVerificationSpec,
} from "@anyprojects/contracts";
import type { ShimmedProcess } from "@anyprojects/mcp-bridge";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentStore } from "../src/attachments.js";
import { EventSink, EventUpcasterRegistry } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { createIsolatedGitEnv, GitCheckpointService } from "../src/git/checkpoint.js";
import { runWorkspaceManifestVerification } from "../src/git/workspace-manifest.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  buildTranscodeFfmpegArgs,
  buildTranscoderSbplProfile,
  DiffBlobRegistry,
  detectVerifiedMediaMime,
  ingestVerifiedMediaToStaging,
  MediaCasStore,
  MediaTranscoder,
  resetFfmpegLookupCacheForTest,
  resolveFfmpegExecutable,
  resolveFfmpegExecutableAsync,
  traverseDirectoryNoSymlinks,
} from "../src/media/index.js";
import { createEmptyOrchestratorState, decide } from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { VerificationRunner } from "../src/verification/runner.js";
import {
  buildSanitizedSandboxEnv,
  extractArtifactGlobPrefixes,
  isOsSandboxAvailable,
  runCommandsInVerificationSandbox,
} from "../src/verification/sandbox.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// Minimal valid 1x1 PNG buffer
function makePngBytes(width = 1, height = 1): Buffer {
  const buf = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpegHeaderBytes(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof0 = Buffer.from([
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x11,
    0x00,
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]);
}

function makeWebpVp8lBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeAvifBytes(width: number, height: number): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftyp.write("avif", 8, "ascii");
  ftyp.writeUInt32BE(0, 12);
  ftyp.write("avif", 16, "ascii");
  ftyp.write("mif1", 20, "ascii");

  const ispe = Buffer.alloc(20);
  ispe.writeUInt32BE(20, 0);
  ispe.write("ispe", 4, "ascii");
  ispe.writeUInt32BE(0, 8);
  ispe.writeUInt32BE(width, 12);
  ispe.writeUInt32BE(height, 16);

  const ipco = Buffer.alloc(8 + ispe.length);
  ipco.writeUInt32BE(ipco.length, 0);
  ipco.write("ipco", 4, "ascii");
  ispe.copy(ipco, 8);

  const iprp = Buffer.alloc(8 + ipco.length);
  iprp.writeUInt32BE(iprp.length, 0);
  iprp.write("iprp", 4, "ascii");
  ipco.copy(iprp, 8);

  const meta = Buffer.alloc(12 + iprp.length);
  meta.writeUInt32BE(meta.length, 0);
  meta.write("meta", 4, "ascii");
  meta.writeUInt32BE(0, 8);
  iprp.copy(meta, 12);

  return Buffer.concat([ftyp, meta]);
}

function makeWebmHeaderBytes(docType: "webm" | "matroska" = "webm"): Buffer {
  const doc = Buffer.from(docType, "ascii");
  const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x80 | doc.length]);
  return Buffer.concat([header, doc, Buffer.from([0x00, 0x00, 0x00, 0x00])]);
}

function makeMp4Bytes(): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftyp.write("isom", 8, "ascii");
  ftyp.writeUInt32BE(512, 12);
  ftyp.write("isom", 16, "ascii");
  ftyp.write("mp42", 20, "ascii");
  return ftyp;
}

function makeGitRepo(prefix = "p9-git-"): string {
  const dir = makeTempDir(prefix);
  const env = createIsolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
  writeFileSync(join(dir, "README.md"), "base\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, env });
  return dir;
}

describe("Phase 9 CAS, Harvester, Transcoder, Diff Blobs, MCP attach_artifact, and Verification Harvesting", () => {
  it("発話添付でも AVIF の実寸法と画素上限を検証する", async () => {
    const dir = makeTempDir("attachment-avif-");
    const db = new MainDb(join(dir, "main.db"));
    try {
      const store = new AttachmentStore(dir, db);
      const save = (bytes: Buffer) =>
        store.save("p", "t", "photo.avif", "application/octet-stream", bytes);
      expect(await save(makeAvifBytes(100, 50))).toMatchObject({
        kind: "image",
        mimeType: "image/avif",
        width: 100,
        height: 50,
      });
      await expect(save(makeAvifBytes(9000, 9000))).rejects.toThrow("MAX_IMAGE_PIXELS");
      await expect(save(makeAvifBytes(100, 50).subarray(0, 20))).rejects.toThrow();
    } finally {
      db.close();
    }
  });
  it("magic-mime.ts sniffs allowed formats, rejects SVG & mismatches, and verified-open.ts rejects symlinks, hardlinks, and >64MP images", async () => {
    expect(detectVerifiedMediaMime(makePngBytes(), "shot.png")?.mimeType).toBe("image/png");
    expect(detectVerifiedMediaMime(makeJpegHeaderBytes(64, 32), "photo.jpg")?.mimeType).toBe(
      "image/jpeg",
    );
    expect(detectVerifiedMediaMime(makeWebpVp8lBytes(16, 16), "img.webp")?.mimeType).toBe(
      "image/webp",
    );
    expect(
      detectVerifiedMediaMime(Buffer.from("GIF89a\x01\x00\x01\x00"), "anim.gif")?.mimeType,
    ).toBe("image/gif");
    expect(detectVerifiedMediaMime(makeAvifBytes(100, 50), "img.avif")?.mimeType).toBe(
      "image/avif",
    );
    expect(detectVerifiedMediaMime(makeMp4Bytes(), "clip.mp4")?.mimeType).toBe("video/mp4");
    expect(detectVerifiedMediaMime(makeWebmHeaderBytes("webm"), "trace.webm")?.mimeType).toBe(
      "video/webm",
    );
    expect(detectVerifiedMediaMime(makeWebmHeaderBytes("matroska"), "trace.webm")).toBeNull();
    expect(
      detectVerifiedMediaMime(Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "), "snd.wav")?.mimeType,
    ).toBe("audio/wav");
    expect(
      detectVerifiedMediaMime(Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]), "snd.ogg")
        ?.mimeType,
    ).toBe("audio/ogg");
    expect(
      detectVerifiedMediaMime(
        Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0, 0, 0, 1]),
        "a.mp3",
      )?.mimeType,
    ).toBe("audio/mpeg");

    // Reject SVG and extension/magic mismatch
    expect(detectVerifiedMediaMime(Buffer.from("<svg xmlns='x'/>"), "icon.svg")).toBeNull();
    expect(detectVerifiedMediaMime(Buffer.from("<svg/>"), "fake.png")).toBeNull();
    expect(detectVerifiedMediaMime(makePngBytes(), "fake.jpg")).toBeNull();

    const root = makeTempDir("p9-open-root-");
    const stagingDir = join(root, ".staging");
    const workDir = join(root, "work");
    const outsideDir = join(root, "outside");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(workDir, "ok.png"), makePngBytes(120, 80));
    writeFileSync(join(workDir, "huge.png"), makePngBytes(9000, 9000)); // 81 MP > 64 MP
    writeFileSync(join(workDir, "huge.avif"), makeAvifBytes(9000, 9000));
    writeFileSync(join(workDir, "bad.svg"), "<svg></svg>");
    writeFileSync(join(workDir, "mismatch.png"), makeJpegHeaderBytes(10, 10));
    writeFileSync(join(outsideDir, "secret.png"), makePngBytes(10, 10));
    symlinkSync(join(outsideDir, "secret.png"), join(workDir, "sym.png"));
    symlinkSync(outsideDir, join(workDir, "symdir"));
    linkSync(join(outsideDir, "secret.png"), join(workDir, "hardlink.png"));

    const okRes = await ingestVerifiedMediaToStaging({
      rootDir: workDir,
      relativePath: "ok.png",
      stagingDir,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.width).toBe(120);
      expect(okRes.height).toBe(80);
      expect(statSync(okRes.stagingPath).mode & 0o777).toBe(0o600);
    }

    const hugePngRes = await ingestVerifiedMediaToStaging({
      rootDir: workDir,
      relativePath: "huge.png",
      stagingDir,
    });
    expect(hugePngRes).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });
    expect(MAX_IMAGE_PIXELS).toBe(64_000_000);

    const hugeAvifRes = await ingestVerifiedMediaToStaging({
      rootDir: workDir,
      relativePath: "huge.avif",
      stagingDir,
    });
    expect(hugeAvifRes).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });

    for (const badPath of ["bad.svg", "mismatch.png"]) {
      const res = await ingestVerifiedMediaToStaging({
        rootDir: workDir,
        relativePath: badPath,
        stagingDir,
      });
      expect(res.ok).toBe(false);
    }

    for (const escapedPath of [
      "sym.png",
      "symdir/secret.png",
      "hardlink.png",
      "../outside/secret.png",
    ]) {
      const res = await ingestVerifiedMediaToStaging({
        rootDir: workDir,
        relativePath: escapedPath,
        stagingDir,
      });
      expect(res.ok).toBe(false);
    }

    // Symlink-free traversal excludes symdir and respects maxDepth / maxEntries
    const traversed = await traverseDirectoryNoSymlinks(workDir, { maxDepth: 2, maxEntries: 50 });
    expect(traversed.files.some((f) => f.relativePath.includes("symdir"))).toBe(false);
    expect(traversed.files.some((f) => f.relativePath === "ok.png")).toBe(true);
  });

  it("cas-store.ts publishes atomically, enforces quota + disk floor with lease/stream protection, and sweeps orphans", async () => {
    const dir = makeTempDir("p9-cas-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db, new EventUpcasterRegistry());
    let state = createEmptyOrchestratorState();
    let seqId = 0;

    const commitCmd = (commandId: string, command: Parameters<typeof decide>[1], now: number) => {
      const res = decide(state, command, { now, commandId, nextId: () => `id-${++seqId}` });
      sink.commit({
        commandId,
        commandType: command.type,
        projectId: command.projectId,
        events: res.events,
        outboxEffects: res.outboxEffects,
        now,
      });
      state = res.nextState;
    };

    try {
      commitCmd(
        "c1",
        {
          type: "CreateProject",
          projectId: "p1",
          repoId: "r1",
          primaryThreadId: "coord1",
          name: "CAS Test",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
        1000,
      );
      commitCmd(
        "c2",
        {
          type: "CreateThread",
          projectId: "p1",
          repoId: "r1",
          threadId: "w1",
          role: "worker",
          origin: "spawned",
          title: "Worker",
          preferredEngine: "codex",
        },
        1100,
      );

      const evictedCalls: string[][] = [];
      // Tight quota: 600 bytes, minFreeDisk: 1000 bytes
      let fakeFreeDisk = 10_000;
      const cas = new MediaCasStore({
        dataDir: dir,
        mainDb: db,
        quotaBytes: 600,
        minFreeDiskBytes: 1000,
        statfsFn: async () => ({ bavail: fakeFreeDisk, bsize: 1 }),
        onEvictArtifacts: async (artifactIds, reason) => {
          evictedCalls.push([...artifactIds]);
          commitCmd(
            `evict-${++seqId}`,
            {
              type: "EvictMediaArtifacts",
              projectId: "p1",
              artifactIds,
              evictedAt: 5000,
              reason,
            },
            5000,
          );
        },
      });

      const workDir = join(dir, "wt");
      mkdirSync(workDir, { recursive: true });
      const webm1 = Buffer.concat([makeWebmHeaderBytes("webm"), Buffer.alloc(320, 0xaa)]);
      const webm2 = Buffer.concat([makeWebmHeaderBytes("webm"), Buffer.alloc(320, 0xbb)]);
      const png3 = Buffer.concat([makePngBytes(2, 2), Buffer.alloc(200, 0xcc)]);
      writeFileSync(join(workDir, "v1.webm"), webm1);
      writeFileSync(join(workDir, "v2.webm"), webm2);
      writeFileSync(join(workDir, "i3.png"), png3);

      // Ingest v1 (video) & v2 (video) -> v2 triggers quota eviction of v1 ONLY AFTER v1 lease is released!
      const res1 = await cas.ingestFromWorkspace({ rootDir: workDir, relativePath: "v1.webm" });
      expect(res1.ok).toBe(true);
      if (!res1.ok) throw new Error(res1.message);
      expect(cas.isLeased(res1.sha256)).toBe(true);
      expect(statSync(res1.casPath).mode & 0o777).toBe(0o600);

      const art1: MediaArtifact = {
        id: "art-v1",
        projectId: "p1",
        repoId: "r1",
        threadId: "w1",
        source: { kind: "turn", turnId: "t1" },
        kind: "video",
        relativePath: "v1.webm",
        mimeType: "video/webm",
        byteLength: res1.byteLength,
        sha256: res1.sha256,
        trustLevel: "trusted",
        availability: "available",
        createdAt: 1000,
      };
      commitCmd(
        "rec-1",
        { type: "RecordMediaArtifacts", projectId: "p1", threadId: "w1", artifacts: [art1] },
        1200,
      );
      res1.releaseLease();

      // Retain active stream on v1 -> must protect v1 from eviction!
      const releaseStream = cas.retainStream(res1.sha256);
      const blockedByStream = await cas.ingestFromWorkspace({
        rootDir: workDir,
        relativePath: "v2.webm",
      });
      expect(blockedByStream).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });
      expect(existsSync(res1.casPath)).toBe(true);
      releaseStream();

      // Now v1 is unleased and non-streaming -> v2 succeeds and evicts v1 via EvictMediaArtifacts BEFORE unlink!
      const res2 = await cas.ingestFromWorkspace({ rootDir: workDir, relativePath: "v2.webm" });
      expect(res2.ok).toBe(true);
      if (!res2.ok) throw new Error(res2.message);
      expect(evictedCalls).toEqual([["art-v1"]]);
      expect(db.getMediaArtifactById("art-v1")?.availability).toBe("evicted");
      expect(existsSync(res1.casPath)).toBe(false);
      expect(existsSync(res2.casPath)).toBe(true);
      res2.releaseLease();

      // Free disk check prevents publish when below MIN_MEDIA_FREE_DISK_BYTES and nothing can free enough
      fakeFreeDisk = 500;
      const diskFullRes = await cas.ingestFromWorkspace({
        rootDir: workDir,
        relativePath: "i3.png",
      });
      expect(diskFullRes).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });

      // Startup orphan sweep cleans staging & unreferenced blobs while preserving referenced blobs
      const orphanPath = join(cas.mediaRoot, "ab", "a".repeat(64));
      mkdirSync(join(cas.mediaRoot, "ab"), { recursive: true });
      writeFileSync(orphanPath, "orphan");
      const staleStaging = join(cas.stagingDir, "stale.tmp");
      writeFileSync(staleStaging, "stale");
      commitCmd(
        "rec-2",
        {
          type: "RecordMediaArtifacts",
          projectId: "p1",
          threadId: "w1",
          artifacts: [
            {
              ...art1,
              id: "art-v2",
              relativePath: "v2.webm",
              sha256: res2.sha256,
              byteLength: res2.byteLength,
              createdAt: 2000,
            },
          ],
        },
        2000,
      );
      const sweep = await cas.sweepStartupOrphans(new Set(db.listAllAvailableMediaSha256s()));
      expect(sweep.removedStagingFiles).toBe(1);
      expect(sweep.removedCasBlobs).toBe(1);
      expect(existsSync(orphanPath)).toBe(false);
      expect(existsSync(staleStaging)).toBe(false);
      expect(existsSync(res2.casPath)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("transcoder.ts returns transcode_unavailable when unsandboxed/missing ffmpeg, builds strict SBPL + fixed args, and enforces single-flight & max queue 2", async () => {
    const dir = makeTempDir("p9-transcode-");
    const cas = new MediaCasStore({ dataDir: dir });
    const sha = "a".repeat(64);
    const casPath = cas.getCasPath(sha);
    mkdirSync(join(cas.mediaRoot, "aa"), { recursive: true });
    writeFileSync(casPath, makeWebmHeaderBytes("webm"));

    const noSandbox = new MediaTranscoder({
      dataDir: dir,
      casStore: cas,
      osSandboxAvailableOverride: false,
      ffmpegPathOverride: "/usr/bin/ffmpeg",
    });
    expect(await noSandbox.transcodeWebmToMp4({ sha256: sha, inputPath: casPath })).toMatchObject({
      ok: false,
      reason: "transcode_unavailable",
    });

    const noFfmpeg = new MediaTranscoder({
      dataDir: dir,
      casStore: cas,
      osSandboxAvailableOverride: true,
      ffmpegPathOverride: null,
    });
    expect(await noFfmpeg.transcodeWebmToMp4({ sha256: sha, inputPath: casPath })).toMatchObject({
      ok: false,
      reason: "transcode_unavailable",
    });

    // Verify SBPL & fixed args
    const realDir = realpathSync(dir);
    const realCasPath = cas.getCasPath(sha).replace(dir, realDir);
    const sbpl = buildTranscoderSbplProfile({
      realDataDir: dir,
      realInputCasPath: casPath,
      realTranscodeTmpDir: "/tmp/t-out",
      realHomeDir: "/Users/test",
    });
    expect(sbpl).toContain("(deny network*)");
    expect(sbpl).toContain("(deny file-write*)");
    expect(sbpl).toContain(`(subpath "${realDir}")`);
    expect(sbpl).toContain(`(allow file-read* (literal "${realCasPath}"))`);
    expect(sbpl).toContain('(literal "/dev/null")');

    const fixedArgs = buildTranscodeFfmpegArgs(casPath, "/tmp/t-out/out.mp4");
    expect(fixedArgs).toContain("-nostdin");
    expect(fixedArgs).toContain("-protocol_whitelist");
    expect(fixedArgs).toContain("file,pipe");
    expect(fixedArgs).toContain("-f");
    expect(fixedArgs).toContain("matroska");
    expect(fixedArgs).toContain("-dn");
    expect(fixedArgs).toContain("-sn");
    expect(fixedArgs).toContain("-fs");
    expect(fixedArgs).toContain("48000000");

    // Test single-flight, Semaphore(1), and max queue 2 using mock spawner
    let spawnCount = 0;
    const gates: Array<() => void> = [];
    const transcoder = new MediaTranscoder({
      dataDir: dir,
      casStore: cas,
      osSandboxAvailableOverride: true,
      ffmpegPathOverride: "/opt/homebrew/bin/ffmpeg",
      spawnOverride: (opts) => {
        spawnCount += 1;
        const outFile = opts.args[opts.args.length - 1] ?? "";
        const child = new EventEmitter() as unknown as ShimmedProcess["child"];
        (child as unknown as { stdin: PassThrough }).stdin = new PassThrough();
        (child as unknown as { stdout: PassThrough }).stdout = new PassThrough();
        (child as unknown as { stderr: PassThrough }).stderr = new PassThrough();
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveExit) => {
            gates.push(() => {
              writeFileSync(outFile, makeMp4Bytes());
              resolveExit({ code: 0, signal: null });
            });
          },
        );
        return {
          child,
          pid: 1000 + spawnCount,
          pgid: 1000 + spawnCount,
          threadId: opts.threadId,
          startTime: "1970-01-01T00:00:00Z",
          lifeline: new PassThrough(),
          exited,
          getStartTime: async () => "1970-01-01T00:00:00Z",
          closeLifeline: () => undefined,
          stop: async () => ({ code: null, signal: "SIGTERM" as const }),
        };
      },
    });

    const shaB = "b".repeat(64);
    const shaC = "c".repeat(64);
    const shaD = "d".repeat(64);
    mkdirSync(join(cas.mediaRoot, "bb"), { recursive: true });
    mkdirSync(join(cas.mediaRoot, "cc"), { recursive: true });
    mkdirSync(join(cas.mediaRoot, "dd"), { recursive: true });
    writeFileSync(cas.getCasPath(shaB), makeWebmHeaderBytes("webm"));
    writeFileSync(cas.getCasPath(shaC), makeWebmHeaderBytes("webm"));
    writeFileSync(cas.getCasPath(shaD), makeWebmHeaderBytes("webm"));

    // 1 active + single-flight duplicate for sha -> spawns once
    const prepared: string[] = [];
    const writeVerifiedInput = async (destination: string) => {
      prepared.push(destination);
      writeFileSync(destination, makeWebmHeaderBytes("webm"));
    };
    const pA1 = transcoder.transcodeWebmToMp4({ sha256: sha, writeVerifiedInput });
    const pA2 = transcoder.transcodeWebmToMp4({ sha256: sha });
    // Queue slot 1 and 2 (let pA1/pB/pC settle into active + waitQueue before pD)
    const pB = transcoder.transcodeWebmToMp4({ sha256: shaB });
    const pC = transcoder.transcodeWebmToMp4({ sha256: shaC });
    for (let i = 0; i < 50 && gates.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 10));
    // Queue full (4th distinct sha) -> transfer_busy immediately!
    const pD = await transcoder.transcodeWebmToMp4({ sha256: shaD });
    expect(pD).toMatchObject({ ok: false, reason: "transfer_busy" });

    // Drain active + queued jobs
    for (let i = 0; i < 3; i += 1) {
      while (gates.length <= i) {
        await new Promise((r) => setTimeout(r, 10));
      }
      gates[i]?.();
    }
    const [rA1, rA2, rB, rC] = await Promise.all([pA1, pA2, pB, pC]);
    expect(spawnCount).toBe(3);
    expect(rA1.ok && rA2.ok && rB.ok && rC.ok).toBe(true);
    if (rA1.ok) {
      expect(rA1.byteLength).toBeLessThanOrEqual(MAX_MOBILE_VIDEO_BYTES);
      expect(existsSync(rA1.cachePath)).toBe(true);
    }

    // Subsequent call hits cache with 0 spawns
    const cachedHit = await transcoder.transcodeWebmToMp4({ sha256: sha, writeVerifiedInput });
    expect(prepared).toHaveLength(1);
    expect(prepared.some((path) => existsSync(path))).toBe(false);
    expect(cachedHit).toMatchObject({ ok: true, cached: true });
    expect(spawnCount).toBe(3);

    // Real sandbox-exec + ffmpeg smoke test if ffmpeg & sandbox-exec exist on host
    const realFfmpeg = resolveFfmpegExecutable();
    if (isOsSandboxAvailable() && realFfmpeg) {
      const realTmp = makeTempDir("p9-real-ffmpeg-");
      const realWebm = join(realTmp, "in.webm");
      const gen = spawnSync(
        realFfmpeg,
        ["-f", "lavfi", "-i", "color=c=blue:s=33x33:d=0.1", "-c:v", "libvpx", "-y", realWebm],
        { encoding: "utf8" },
      );
      if (gen.status === 0 && existsSync(realWebm)) {
        const realCas = new MediaCasStore({ dataDir: realTmp });
        const ing = await realCas.ingestFromWorkspace({
          rootDir: realTmp,
          relativePath: "in.webm",
        });
        expect(ing.ok).toBe(true);
        if (ing.ok) {
          const realTranscoder = new MediaTranscoder({
            dataDir: realTmp,
            casStore: realCas,
          });
          const txRes = await realTranscoder.transcodeWebmToMp4({
            sha256: ing.sha256,
            inputPath: ing.casPath,
          });
          ing.releaseLease();
          expect(txRes.ok).toBe(true);
          if (txRes.ok) {
            expect(txRes.byteLength).toBeGreaterThan(0);
            expect(txRes.byteLength).toBeLessThanOrEqual(MAX_MOBILE_VIDEO_BYTES);
          }
        }
      }
    }
  });

  it("git/worktree.ts populates snapshot-pinned oldBlobOid/newBlobOid and DiffBlobRegistry enforces LFS & MIME checks", async () => {
    const repoPath = makeGitRepo("p9-diff-");
    const env = createIsolatedGitEnv();
    writeFileSync(join(repoPath, "logo.png"), makePngBytes(16, 16));
    writeFileSync(
      join(repoPath, "lfs.png"),
      "version https://git-lfs.github.com/spec/v1\noid sha256:0000000000000000000000000000000000000000000000000000000000000000\nsize 123\n",
    );
    execFileSync("git", ["add", "-A"], { cwd: repoPath, env });
    execFileSync("git", ["commit", "-m", "add base binary"], { cwd: repoPath, env });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, env })
      .toString("utf8")
      .trim();

    // Create worker worktree & modify logo.png + add new.png
    const worktreesRoot = makeTempDir("p9-wt-root-");
    const gw = new GitWorktreeService();
    const wt = await gw.createWorktree({
      projectId: "proj1",
      repoId: "repo1",
      threadId: "worker-diff",
      slug: "worker-diff",
      repoPath,
      worktreesRoot,
      baseBranch: "main",
    });

    writeFileSync(join(wt.worktreePath, "logo.png"), makePngBytes(32, 32));
    writeFileSync(join(wt.worktreePath, "new.png"), makePngBytes(64, 64));

    const diff = await gw.extractDiff({
      repoPath,
      repoId: "repo1",
      threadId: "worker-diff",
      worktreePath: wt.worktreePath,
      baseCommit,
      headRef: wt.branchName ?? "HEAD",
    });

    const logoEntry = diff.files.find((f) => f.path === "logo.png");
    const newEntry = diff.files.find((f) => f.path === "new.png");
    expect(logoEntry?.binary).toBe(true);
    expect(logoEntry?.oldBlobOid).toMatch(/^[0-9a-f]{40}$/);
    expect(logoEntry?.newBlobOid).toMatch(/^[0-9a-f]{40}$/);
    expect(logoEntry?.oldBlobOid).not.toBe(logoEntry?.newBlobOid);
    expect(newEntry?.binary).toBe(true);
    expect(newEntry?.oldBlobOid).toBeNull();
    expect(newEntry?.newBlobOid).toMatch(/^[0-9a-f]{40}$/);

    // Snapshot-pinned check: mutating live worktree AFTER extractDiff does not alter pinned OIDs!
    writeFileSync(join(wt.worktreePath, "logo.png"), makePngBytes(99, 99));

    const registry = new DiffBlobRegistry({ dataDir: makeTempDir("p9-blob-cache-") });
    registry.registerFromDiff({
      threadId: "worker-diff",
      repoId: "repo1",
      repoPath,
      files: diff.files,
    });
    const cap = registry.resolveCapability({
      threadId: "worker-diff",
      repoId: "repo1",
      blobOid: logoEntry?.newBlobOid ?? "",
    });
    expect(cap).not.toBeNull();

    const mat = await registry.materializeBlob(repoPath, logoEntry?.newBlobOid ?? "", "logo.png");
    expect(mat.ok).toBe(true);
    if (mat.ok) {
      const release = mat.value.retain();
      const bytes = readFileSync(mat.value.filePath);
      expect(bytes.readUInt32BE(16)).toBe(32); // pinned 32x32, NOT live-mutated 99x99!
      release();
    }

    // LFS pointer blob is rejected
    const lfsOid = execFileSync("git", ["rev-parse", "HEAD:lfs.png"], { cwd: repoPath, env })
      .toString("utf8")
      .trim();
    const lfsInspect = await registry.inspectBlob(repoPath, lfsOid, "lfs.png");
    expect(lfsInspect).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_MEDIA_TYPE",
      isLfsPointer: true,
    });

    await registry.close();
  });

  it("uds-mcp-server.ts implements attach_artifact (rejects review worker, enforces limits, snapshots trustLevel, preserves finish) and inspect_worker summary", async () => {
    const dir = makeTempDir("p9-mcp-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db, new EventUpcasterRegistry());
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });
    const cas = new MediaCasStore({ dataDir: dir, mainDb: db });
    const mcp = new UdsMcpServer({
      sockPath: join(dir, "mcp.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree: new GitWorktreeService(),
      mediaCasStore: cas,
      dataDir: dir,
    });

    try {
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-mcp",
          repoId: "repo-mcp",
          primaryThreadId: "coord-mcp",
          name: "MCP Media",
          rootPath: dir,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-mcp",
          repoId: null,
          threadId: "worker-impl",
          role: "worker",
          origin: "spawned",
          title: "Impl Worker",
          preferredEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateThread",
          projectId: "proj-mcp",
          repoId: null,
          threadId: "worker-rev",
          role: "worker",
          origin: "spawned",
          title: "Review Worker",
          preferredEngine: "claude",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "SendPrompt",
          projectId: "proj-mcp",
          threadId: "worker-impl",
          turnId: "turn-untrusted",
          userMessageId: "um-1",
          text: "Untrusted external prompt",
          trustLevel: "untrusted",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId: "proj-mcp",
          threadId: "worker-impl",
          turnId: "turn-untrusted",
          engineSessionId: null,
        },
      });

      const workerDir = join(dir, "projects", "proj-mcp", "workers", "worker-impl");
      mkdirSync(join(workerDir, "out"), { recursive: true });
      writeFileSync(join(workerDir, "out", "chart.png"), makePngBytes(64, 48));
      writeFileSync(join(workerDir, "out", "bad.svg"), "<svg/>");

      const revToken = mcp.issueCapabilityToken({
        projectId: "proj-mcp",
        threadId: "worker-rev",
        role: "worker",
        workerIntentRole: "review",
      });
      const revList = await mcp.handleRequest({
        id: 1,
        token: revToken.token,
        method: "tools/list",
      });
      const revListResult = (revList.result ?? {}) as Record<string, unknown>;
      const revTools = ((revListResult["tools"] ?? []) as Array<{ name: string }>).map(
        (t) => t.name,
      );
      expect(revTools).not.toContain("attach_artifact");

      const revCall = await mcp.handleRequest({
        id: 2,
        token: revToken.token,
        method: "tools/call",
        params: { name: "attach_artifact", arguments: { path: "out/chart.png" } },
      });
      expect(revCall.error?.code).toBe(-32004);

      const implToken = mcp.issueCapabilityToken({
        projectId: "proj-mcp",
        threadId: "worker-impl",
        role: "worker",
        turnId: "turn-untrusted",
        trustLevel: "trusted", // Server must derive "untrusted" from state.turns!
      });

      const okRes = await mcp.handleRequest({
        id: 3,
        token: implToken.token,
        method: "tools/call",
        params: {
          name: "attach_artifact",
          arguments: { path: "out/chart.png", label: "Render output" },
        },
      });
      const payload = ((okRes.result as Record<string, unknown> | undefined)?.[
        "structuredContent"
      ] ?? {}) as Record<string, unknown>;
      expect(payload["ok"]).toBe(true);
      expect(payload["kind"]).toBe("image");
      expect(payload["trustLevel"]).toBe("untrusted");
      expect(payload["width"]).toBe(64);
      expect(payload["height"]).toBe(48);
      // Lease must be released in finally after enqueue completes
      expect(cas.isLeased(String(payload["sha256"]))).toBe(false);

      // SVG returns structured error without breaking finish
      const svgRes = await mcp.handleRequest({
        id: 4,
        token: implToken.token,
        method: "tools/call",
        params: { name: "attach_artifact", arguments: { path: "out/bad.svg" } },
      });
      const svgPayload = ((svgRes.result as Record<string, unknown> | undefined)?.[
        "structuredContent"
      ] ?? {}) as Record<string, unknown>;
      expect(svgPayload["ok"]).toBe(false);
      expect(svgPayload["errorCode"]).toBe("UNSUPPORTED_MEDIA_TYPE");

      // Enforce MAX_ARTIFACTS_PER_SOURCE (20) per turn
      for (let i = 1; i < MAX_ARTIFACTS_PER_SOURCE; i += 1) {
        writeFileSync(join(workerDir, "out", `extra-${i}.png`), makePngBytes(10 + i, 10));
        const r = await mcp.handleRequest({
          id: 10 + i,
          token: implToken.token,
          method: "tools/call",
          params: { name: "attach_artifact", arguments: { path: `out/extra-${i}.png` } },
        });
        expect(
          (
            (r.result as Record<string, unknown> | undefined)?.["structuredContent"] as
              | Record<string, unknown>
              | undefined
          )?.["ok"],
        ).toBe(true);
      }
      writeFileSync(join(workerDir, "out", "over-limit.png"), makePngBytes(99, 99));
      const limitRes = await mcp.handleRequest({
        id: 99,
        token: implToken.token,
        method: "tools/call",
        params: { name: "attach_artifact", arguments: { path: "out/over-limit.png" } },
      });
      expect(
        (limitRes.result as Record<string, unknown> | undefined)?.["structuredContent"],
      ).toMatchObject({
        ok: false,
        errorCode: "TOO_LARGE",
      });

      // Finish still succeeds cleanly
      const finishRes = await mcp.handleRequest({
        id: 100,
        token: implToken.token,
        method: "tools/call",
        params: { name: "finish", arguments: { status: "done", summary: "Completed with media" } },
      });
      expect(
        (
          (finishRes.result as Record<string, unknown> | undefined)?.["structuredContent"] as
            | Record<string, unknown>
            | undefined
        )?.["ok"],
      ).toBe(true);

      // Coordinator inspect_worker includes mediaArtifacts metadata summary
      const coordToken = mcp.issueCapabilityToken({
        projectId: "proj-mcp",
        threadId: "coord-mcp",
        role: "coordinator",
      });
      const inspectRes = await mcp.handleRequest({
        id: 101,
        token: coordToken.token,
        method: "tools/call",
        params: { name: "inspect_worker", arguments: { workerThreadId: "worker-impl" } },
      });
      const inspectPayload = ((inspectRes.result as Record<string, unknown> | undefined)?.[
        "structuredContent"
      ] ?? {}) as Record<string, unknown>;
      const summarized = inspectPayload["mediaArtifacts"] as Array<Record<string, unknown>>;
      expect(Array.isArray(summarized)).toBe(true);
      expect(summarized).toHaveLength(20);
      expect(summarized.some((m) => m["relativePath"] === "out/chart.png")).toBe(true);
    } finally {
      await mcp.close();
      db.close();
    }
  });

  it("verification harvesting propagates PLAYWRIGHT_BROWSERS_PATH, filters pre-existing unchanged files (INV-MED-002), harvests on pass/fail, skips on abort & red baseline", async () => {
    // 1. PLAYWRIGHT_BROWSERS_PATH propagation under isolated HOME
    const pwRoot = makeTempDir("p9-pw-");
    const fakeHome = join(pwRoot, "host-home");
    const defaultPwCache = join(fakeHome, "Library", "Caches", "ms-playwright");
    mkdirSync(defaultPwCache, { recursive: true });

    const sanitizedAuto = buildSanitizedSandboxEnv({
      homeDir: "/sandbox/.home",
      tmpDir: "/sandbox/.tmp",
      hostEnv: { PATH: "/usr/bin", HOME: fakeHome },
    });
    expect(sanitizedAuto.HOME).toBe("/sandbox/.home");
    expect(sanitizedAuto.PLAYWRIGHT_BROWSERS_PATH).toBe(defaultPwCache);

    const sanitizedExplicit = buildSanitizedSandboxEnv({
      homeDir: "/sandbox/.home",
      tmpDir: "/sandbox/.tmp",
      hostEnv: {
        PATH: "/usr/bin",
        HOME: fakeHome,
        PLAYWRIGHT_BROWSERS_PATH: "/custom/pw-cache",
      },
    });
    expect(sanitizedExplicit.PLAYWRIGHT_BROWSERS_PATH).toBe("/custom/pw-cache");

    // 2. Git VerificationRunner INV-MED-002 manifest diff + failed run harvest + abort skip
    const repoPath = makeGitRepo("p9-verif-");
    const env = createIsolatedGitEnv();
    mkdirSync(join(repoPath, "test-results"), { recursive: true });
    writeFileSync(join(repoPath, "test-results", "committed-unchanged.png"), makePngBytes(10, 10));
    writeFileSync(join(repoPath, "test-results", "committed-modified.png"), makePngBytes(12, 12));
    writeFileSync(join(repoPath, "app.test.js"), "console.log('test');\n");
    execFileSync("git", ["add", "-A"], { cwd: repoPath, env });
    execFileSync("git", ["commit", "-m", "commit preexisting media"], { cwd: repoPath, env });

    const cpSvc = new GitCheckpointService();
    // Create a branch checkpoint that adds a script creating new + modifying one + emitting svg warning
    writeFileSync(
      join(repoPath, "gen-media.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("test-results", { recursive: true });',
        `writeFileSync("test-results/new-fail.png", Buffer.from(${JSON.stringify(makePngBytes(40, 20).toString("hex"))}, "hex"));`,
        `writeFileSync("test-results/committed-modified.png", Buffer.from(${JSON.stringify(makePngBytes(55, 55).toString("hex"))}, "hex"));`,
        'writeFileSync("test-results/fake-svg.png", "<svg/>");',
        'process.exit(process.env.FORCE_FAIL === "1" ? 1 : 0);',
      ].join("\n"),
    );
    const cp = await cpSvc.createCheckpoint({
      repoId: "r-verif",
      worktreePath: repoPath,
      threadId: "t-verif",
      turnId: "turn-1",
    });
    expect(cp.refName).toBeTruthy();

    const dataDir = makeTempDir("p9-verif-data-");
    const verifyRoot = makeTempDir("p9-verif-root-");
    const cas = new MediaCasStore({ dataDir });
    const runner = new VerificationRunner({ checkpoints: cpSvc, casStore: cas });

    const spec: RepositoryVerificationSpec = {
      repoId: "r-verif",
      projectId: "p-verif",
      commands: [
        {
          id: "gen",
          label: "Generate media and fail",
          executable: process.execPath,
          args: ["gen-media.mjs"],
          networkMode: "none",
          envAllowlist: ["FORCE_FAIL"],
        },
      ],
      surfaceGlobs: [],
      testGlobs: ["**/*.test.*"],
      specHash: "spec-h1",
      updatedAt: 1000,
    };

    let harvested: readonly MediaArtifact[] = [];
    let warnings: readonly string[] = [];
    let releaseFn: (() => void) | undefined;

    // Run with failing command (exit 1) -> must STILL harvest newly created + modified media,
    // exclude committed-unchanged.png, and warn on ignored.svg without changing status/adoptable!
    const failedRun = await runner.run({
      runId: "run-fail-1",
      projectId: "p-verif",
      repoId: "r-verif",
      repoPath,
      threadId: "t-verif",
      checkpointRef: cp.refName,
      baseBranch: "main",
      spec,
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailableOverride: false,
      humanApproved: true,
      approvedSnapshot: {
        mergedTreeHash: cp.treeSha,
        specHash: spec.specHash,
        sandboxMode: "human_approved_unsandboxed",
        requestedScope: "full_adoptable",
      },
      hostEnv: { ...process.env, FORCE_FAIL: "1" },
      onMediaHarvested: (m, w, r) => {
        harvested = m;
        warnings = w;
        releaseFn = r;
      },
    });
    releaseFn?.();

    expect(failedRun.status).toBe("failed");
    expect(failedRun.adoptable).toBe(false);
    expect(harvested.map((a) => a.relativePath).sort()).toEqual([
      "test-results/committed-modified.png",
      "test-results/new-fail.png",
    ]);
    expect(warnings.some((w) => w.includes("fake-svg.png"))).toBe(true);
    expect(failedRun.harvestWarnings?.some((w) => w.includes("fake-svg.png"))).toBe(true);
    for (const art of harvested) {
      expect(existsSync(cas.getCasPath(art.sha256))).toBe(true);
    }

    // 3. Aborted run skips harvesting
    const abortCtrl = new AbortController();
    const abortedRes = runCommandsInVerificationSandbox({
      runId: "run-abort-1",
      threadId: "t-verif",
      materializeWorkspace: async (wsDir) => {
        mkdirSync(join(wsDir, "artifacts"), { recursive: true });
      },
      commands: [
        {
          id: "sleep",
          label: "Sleep",
          executable: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync("artifacts/shot.png", Buffer.from("${makePngBytes(5, 5).toString("hex")}", "hex")); setTimeout(() => {}, 10000);`,
          ],
          networkMode: "none",
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailable: false,
      sandboxMode: "human_approved_unsandboxed",
      signal: abortCtrl.signal,
      harvestMedia: {
        casStore: cas,
        projectId: "p-verif",
        repoId: "r-verif",
        source: { kind: "repository_verification", runId: "run-abort-1" },
        trustLevel: "trusted",
      },
    });
    setTimeout(() => abortCtrl.abort(), 150);
    await expect(abortedRes).rejects.toThrow();

    // 4. Red-green baseline disables harvestMedia on Red run
    const rgRepo = makeGitRepo("p9-rg-");
    writeFileSync(join(rgRepo, "app.mjs"), "export const fixed = false;\n");
    writeFileSync(join(rgRepo, "repro.test.mjs"), "process.exit(1);\n");
    execFileSync("git", ["add", "-A"], { cwd: rgRepo, env });
    execFileSync("git", ["commit", "-m", "base"], { cwd: rgRepo, env });
    // On checkpoint: fix app.mjs AND update repro.test.mjs so it emits red-only.png on base (fail) and green-only.png on fix (pass)
    writeFileSync(join(rgRepo, "app.mjs"), "export const fixed = true;\n");
    writeFileSync(
      join(rgRepo, "repro.test.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { fixed } from "./app.mjs";',
        'mkdirSync("artifacts", { recursive: true });',
        "if (!fixed) {",
        `  writeFileSync("artifacts/red-only.png", Buffer.from("${makePngBytes(11, 11).toString("hex")}", "hex"));`,
        "  process.exit(1);",
        "}",
        `writeFileSync("artifacts/green-only.png", Buffer.from("${makePngBytes(21, 21).toString("hex")}", "hex"));`,
        "process.exit(0);",
      ].join("\n"),
    );
    const rgCp = await cpSvc.createCheckpoint({
      repoId: "r-rg",
      worktreePath: rgRepo,
      threadId: "t-rg",
      turnId: "turn-rg",
    });
    const rgRunner = new VerificationRunner({ checkpoints: cpSvc, casStore: cas });
    let rgHarvested: readonly MediaArtifact[] = [];
    const rgSpec: RepositoryVerificationSpec = {
      repoId: "r-rg",
      projectId: "p-rg",
      commands: [
        {
          id: "repro",
          label: "Repro",
          executable: process.execPath,
          args: ["repro.test.mjs"],
          networkMode: "none",
        },
      ],
      surfaceGlobs: [],
      testGlobs: ["**/*.test.*"],
      specHash: "rg-spec",
      updatedAt: 1000,
    };
    const rgRun = await rgRunner.run({
      runId: "run-rg-1",
      projectId: "p-rg",
      repoId: "r-rg",
      repoPath: rgRepo,
      threadId: "t-rg",
      checkpointRef: rgCp.refName,
      baseBranch: "main",
      spec: rgSpec,
      proofMode: "red_green",
      reproCommandIds: ["repro"],
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailableOverride: false,
      humanApproved: true,
      approvedSnapshot: {
        mergedTreeHash: rgCp.treeSha,
        specHash: rgSpec.specHash,
        sandboxMode: "human_approved_unsandboxed",
        requestedScope: "full_adoptable",
      },
      onMediaHarvested: (m, _w, r) => {
        rgHarvested = m;
        r();
      },
    });
    expect(rgRun.status).toBe("passed");
    expect(rgRun.redGreenProof?.satisfied).toBe(true);
    expect(rgHarvested.map((a) => a.relativePath)).toEqual(["artifacts/green-only.png"]);

    // 5. Non-Git workspace-manifest verification harvests new media
    const wsDir = makeTempDir("p9-ws-");
    mkdirSync(join(wsDir, "artifacts"), { recursive: true });
    writeFileSync(join(wsDir, "artifacts", "pre.png"), makePngBytes(8, 8));
    writeFileSync(
      join(wsDir, "make-shot.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync("artifacts/after.png", Buffer.from("${makePngBytes(30, 30).toString("hex")}", "hex"));\n`,
    );
    let wsHarvested: readonly MediaArtifact[] = [];
    const { computeLiveWorkspaceManifest } = await import("../src/git/workspace-manifest.js");
    const wsManifest = await computeLiveWorkspaceManifest(wsDir);
    const wsRun = await runWorkspaceManifestVerification({
      runId: "ws-run-1",
      projectId: "p-ws",
      threadId: "t-ws",
      workspaceDir: wsDir,
      commands: [
        {
          id: "ws-cmd",
          label: "WS media",
          executable: process.execPath,
          args: ["make-shot.mjs"],
          networkMode: "none",
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailableOverride: false,
      approvedSnapshot: {
        manifestSha256: wsManifest.manifestSha256,
        sandboxMode: "human_approved_unsandboxed",
      },
      casStore: cas,
      onMediaHarvested: (m, _w, r) => {
        wsHarvested = m;
        r();
      },
    });
    expect(wsRun.status).toBe("passed");
    expect(wsHarvested.map((a) => a.relativePath)).toEqual(["artifacts/after.png"]);
  });

  it("enforces MediaCasStore pre-check, cache-first eviction, cache reservation lock, and DiffBlobRegistry byte cap + startup sweep", async () => {
    const dir = makeTempDir("p9-cas-reg-");
    const repoDir = makeTempDir("p9-cas-src-");
    const evictCalls: Array<readonly string[]> = [];
    let primaryCount = 1;

    const primaryArt: MediaArtifact = {
      id: "art-primary-1",
      projectId: "p1",
      repoId: "r1",
      threadId: "t1",
      source: { kind: "turn", turnId: "turn-1" },
      kind: "video",
      relativePath: "media/primary.mp4",
      mimeType: "video/mp4",
      byteLength: 1000,
      sha256: "a".repeat(64),
      width: null,
      height: null,
      durationMs: null,
      trustLevel: "trusted",
      availability: "available",
      createdAt: 1000,
    };

    const cas = new MediaCasStore({
      dataDir: dir,
      quotaBytes: 2500,
      minFreeDiskBytes: 0,
      countAvailableRefsBySha256: () => primaryCount,
      listEvictableMediaArtifacts: () => (primaryCount > 0 ? [primaryArt] : []),
      onEvictArtifacts: async (ids) => {
        evictCalls.push(ids);
        primaryCount = 0;
      },
    });

    // Seed primary CAS blob (1000 B) + derived media-cache file (1200 B) -> total 2200 B <= 2500 B
    const primaryData = makePngBytes(10, 10);
    const paddedPrimary = Buffer.concat([primaryData, Buffer.alloc(1000 - primaryData.length, 1)]);
    mkdirSync(join(cas.mediaRoot, "aa"), { recursive: true });
    writeFileSync(cas.getCasPath(primaryArt.sha256), paddedPrimary);
    mkdirSync(cas.mediaCacheDir, { recursive: true });
    const orphanCachePath = join(cas.mediaCacheDir, `${"b".repeat(64)}.h264.mp4`);
    writeFileSync(orphanCachePath, Buffer.alloc(1200, 2));

    // 1. Pre-check failure: requesting 3000 B (> quota 2500 B) fails WITHOUT evicting primary or cache!
    const wayTooBig = join(repoDir, "huge.png");
    writeFileSync(wayTooBig, Buffer.concat([makePngBytes(5, 5), Buffer.alloc(3000, 3)]));
    const precheckFail = await cas.ingestFromWorkspace({
      rootDir: repoDir,
      relativePath: "huge.png",
    });
    expect(precheckFail.ok).toBe(false);
    expect(evictCalls).toHaveLength(0);
    expect(existsSync(cas.getCasPath(primaryArt.sha256))).toBe(true);
    expect(existsSync(orphanCachePath)).toBe(true);

    // 2. Cache-first eviction: requesting 1200 B (1000 + 1200 + 1200 > 2500, 1000 + 1200 = 2200 <= 2500)
    // evicts regenerable media-cache BEFORE touching primary CAS artifacts!
    const mediumFile = join(repoDir, "med.png");
    writeFileSync(
      mediumFile,
      Buffer.concat([makePngBytes(5, 5), Buffer.alloc(1200 - makePngBytes(5, 5).length, 4)]),
    );
    const cacheFirstIng = await cas.ingestFromWorkspace({
      rootDir: repoDir,
      relativePath: "med.png",
    });
    expect(cacheFirstIng.ok).toBe(true);
    expect(evictCalls).toHaveLength(0);
    expect(existsSync(orphanCachePath)).toBe(false);
    expect(existsSync(cas.getCasPath(primaryArt.sha256))).toBe(true);
    if (cacheFirstIng.ok) {
      cacheFirstIng.releaseLease();
    }

    // 3. ensureCacheCapacityForBytes holds reservation until release() so concurrent ingest observes it
    const res = await cas.ensureCacheCapacityForBytes(200);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const tinyIngFile = join(repoDir, "tiny.png");
      writeFileSync(tinyIngFile, makePngBytes(4, 4));
      const concurrent = await cas.ingestFromWorkspace({
        rootDir: repoDir,
        relativePath: "tiny.png",
      });
      expect(concurrent.ok).toBe(true);
      res.release();
      if (concurrent.ok) {
        concurrent.releaseLease();
      }
    }

    // 4. DiffBlobRegistry maxCacheBytes & sweepStartupCache
    const blobRepo = makeTempDir("p9-diff-cap-");
    execFileSync("git", ["init", "-b", "main"], { cwd: blobRepo });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: blobRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: blobRepo });
    writeFileSync(
      join(blobRepo, "a.png"),
      Buffer.concat([makePngBytes(5, 5), Buffer.alloc(200, 7)]),
    );
    execFileSync("git", ["add", "."], { cwd: blobRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: blobRepo });
    const blobOid = execFileSync("git", ["rev-parse", "HEAD:a.png"], {
      cwd: blobRepo,
      encoding: "utf8",
    }).trim();

    const cappedRegistry = new DiffBlobRegistry({
      dataDir: dir,
      maxCacheBytes: 150,
    });
    cappedRegistry.registerFromDiff({
      threadId: "t-cap",
      repoId: "r-cap",
      repoPath: blobRepo,
      files: [
        {
          path: "a.png",
          status: "added",
          additions: 0,
          deletions: 0,
          binary: true,
          oldBlobOid: null,
          newBlobOid: blobOid,
          patch: "",
        },
      ],
    });
    const overCap = await cappedRegistry.materializeBlob(blobRepo, blobOid, "a.png");
    expect(overCap).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });

    const diffCacheDir = join(dir, "media-diff-cache");
    mkdirSync(diffCacheDir, { recursive: true });
    const leftover = join(diffCacheDir, "stale-crash.blob");
    writeFileSync(leftover, "crash");
    const swept = await cappedRegistry.sweepStartupCache();
    expect(swept).toBe(1);
    expect(existsSync(leftover)).toBe(false);
  });

  it("scopes pre-command artifact manifest by glob prefixes and blocks unseen paths on truncated pre-manifest (INV-MED-002)", async () => {
    expect(extractArtifactGlobPrefixes(["test-results/**/*.{png,mp4}", "artifacts/*.png"])).toEqual(
      ["artifacts", "test-results"],
    );
    expect(extractArtifactGlobPrefixes(["**/*.png", "artifacts/*.png"])).toEqual([""]);

    const dataDir = makeTempDir("p9-trunc-data-");
    const verifyRoot = makeTempDir("p9-trunc-verif-");
    const cas = new MediaCasStore({ dataDir });

    // Create >2,000 unrelated files in src/ so root traversal would truncate, plus a pre-existing
    // image in test-results/pre.png that prefix-scoped traversal still finds accurately!
    const largeRepo = makeTempDir("p9-large-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: largeRepo });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: largeRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: largeRepo });
    mkdirSync(join(largeRepo, "src"), { recursive: true });
    for (let i = 0; i < 2050; i += 1) {
      writeFileSync(join(largeRepo, "src", `f-${i}.txt`), "x");
    }
    mkdirSync(join(largeRepo, "test-results"), { recursive: true });
    writeFileSync(join(largeRepo, "test-results", "pre.png"), makePngBytes(12, 12));
    writeFileSync(
      join(largeRepo, "emit.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync("test-results/new.png", Buffer.from("${makePngBytes(20, 20).toString("hex")}", "hex"));\n`,
    );
    execFileSync("git", ["add", "."], { cwd: largeRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: largeRepo });
    const headTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: largeRepo,
      encoding: "utf8",
    }).trim();

    let largeHarvested: readonly MediaArtifact[] = [];
    const largeRes = await runCommandsInVerificationSandbox({
      runId: "run-large-1",
      threadId: "t-large",
      repoPath: largeRepo,
      mergedTreeHash: headTree,
      commands: [
        {
          id: "cmd-large",
          label: "Emit",
          executable: process.execPath,
          args: ["emit.mjs"],
          networkMode: "none",
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailable: false,
      sandboxMode: "human_approved_unsandboxed",
      harvestMedia: {
        casStore: cas,
        projectId: "p-large",
        repoId: "r-large",
        source: { kind: "repository_verification", runId: "run-large-1" },
        trustLevel: "trusted",
      },
    });
    largeRes.releaseMediaLeases?.();
    largeHarvested = largeRes.harvestedMedia ?? [];
    expect(largeHarvested.map((a) => a.relativePath)).toEqual(["test-results/new.png"]);

    // When a watched artifact prefix itself exceeds 2,000 entries and truncates pre-manifest,
    // unseen paths under that truncated prefix MUST NOT be certified as newly generated.
    const truncRepo = makeTempDir("p9-trunc-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: truncRepo });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: truncRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: truncRepo });
    mkdirSync(join(truncRepo, "test-results"), { recursive: true });
    for (let i = 0; i < 2010; i += 1) {
      writeFileSync(join(truncRepo, "test-results", `a-${String(i).padStart(4, "0")}.txt`), "x");
    }
    writeFileSync(
      join(truncRepo, "emit-z.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync("test-results/zzz-unverified.png", Buffer.from("${makePngBytes(21, 21).toString("hex")}", "hex"));\n`,
    );
    execFileSync("git", ["add", "."], { cwd: truncRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: truncRepo });
    const truncTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: truncRepo,
      encoding: "utf8",
    }).trim();

    const truncRes = await runCommandsInVerificationSandbox({
      runId: "run-trunc-1",
      threadId: "t-trunc",
      repoPath: truncRepo,
      mergedTreeHash: truncTree,
      commands: [
        {
          id: "cmd-trunc",
          label: "Emit",
          executable: process.execPath,
          args: ["emit-z.mjs"],
          networkMode: "none",
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailable: false,
      sandboxMode: "human_approved_unsandboxed",
      harvestMedia: {
        casStore: cas,
        projectId: "p-trunc",
        repoId: "r-trunc",
        source: { kind: "repository_verification", runId: "run-trunc-1" },
        trustLevel: "trusted",
      },
    });
    truncRes.releaseMediaLeases?.();
    expect(truncRes.harvestedMedia ?? []).toHaveLength(0);
    expect((truncRes.harvestWarnings ?? []).some((w) => w.includes("truncated"))).toBe(true);
  });

  it("denies full $HOME reads in transcoder SBPL and caches async ffmpeg resolution", async () => {
    const dir = makeTempDir("p9-sbpl-home-");
    const sbpl = buildTranscoderSbplProfile({
      realDataDir: dir,
      realInputCasPath: join(dir, "in.webm"),
      realTranscodeTmpDir: "/tmp/t-out",
      realHomeDir: "/Users/test",
      ffmpegPath: "/Users/test/.local/bin/ffmpeg",
    });
    expect(sbpl).toContain('(subpath "/Users/test")');
    expect(sbpl).toContain('(allow file-read* (literal "/Users/test/.local/bin/ffmpeg"))');
    expect(sbpl).not.toContain('(allow file-read* (subpath "/Users/test/.local"))');
    expect(sbpl).not.toContain('(allow file-read* (subpath "/Users/test"))');
    // Restricts user-local $HOME ffmpeg allow rules strictly to the binary (+ adjacent lib dir)
    // and applies dataDir deny AFTER $HOME ffmpeg allows so dataDir under ~/.local is never exposed.
    const sbplNested = buildTranscoderSbplProfile({
      realDataDir: "/Users/test/.local/share/anyprojects",
      realInputCasPath: "/Users/test/.local/share/anyprojects/cas/in.webm",
      realTranscodeTmpDir: "/tmp/t-out",
      realHomeDir: "/Users/test",
      ffmpegPath: "/Users/test/.local/bin/ffmpeg",
    });
    expect(sbplNested).toContain('(subpath "/Users/test")');
    expect(sbplNested).toContain('(allow file-read* (literal "/Users/test/.local/bin/ffmpeg"))');
    expect(sbplNested).not.toContain('(allow file-read* (subpath "/Users/test/.local"))');
    expect(
      sbplNested.indexOf('(allow file-read* (literal "/Users/test/.local/bin/ffmpeg"))'),
    ).toBeLessThan(
      sbplNested.indexOf(
        '(deny file-read* file-write* (subpath "/Users/test/.local/share/anyprojects"))',
      ),
    );
    expect(
      sbplNested.indexOf(
        '(deny file-read* file-write* (subpath "/Users/test/.local/share/anyprojects"))',
      ),
    ).toBeLessThan(
      sbplNested.indexOf(
        '(allow file-read* (literal "/Users/test/.local/share/anyprojects/cas/in.webm"))',
      ),
    );

    resetFfmpegLookupCacheForTest();
    const missEnv: NodeJS.ProcessEnv = {
      PATH: "/nonexistent-bin",
      ANYPROJECTS_SKIP_LOGIN_SHELL_PATH: "1",
    };
    const [a, b] = await Promise.all([
      resolveFfmpegExecutableAsync(missEnv),
      resolveFfmpegExecutableAsync(missEnv),
    ]);
    expect(a).toBeNull();
    expect(b).toBeNull();
  });

  it("Round 2: rejects multi-segment symlink ancestor prefixes, deduplicates concurrent transcodeWebmToMp4, and keeps DiffBlobRegistry byte accounting consistent", async () => {
    // 1. Multi-segment glob prefix under a symlinked ancestor must be skipped cleanly (#3)
    const dataDir = makeTempDir("p9-r2-data-");
    const verifyRoot = makeTempDir("p9-r2-verif-");
    const cas = new MediaCasStore({ dataDir });
    const outsideDir = makeTempDir("p9-r2-outside-");
    mkdirSync(join(outsideDir, "sub"), { recursive: true });
    writeFileSync(join(outsideDir, "sub", "secret.png"), makePngBytes(12, 12));

    const symRepo = makeTempDir("p9-r2-symrepo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: symRepo });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: symRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: symRepo });
    writeFileSync(
      join(symRepo, "noop.mjs"),
      `import { symlinkSync } from "node:fs";\nsymlinkSync(${JSON.stringify(outsideDir)}, "reports");\n`,
    );
    execFileSync("git", ["add", "."], { cwd: symRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: symRepo });
    const symTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: symRepo,
      encoding: "utf8",
    }).trim();

    const symRes = await runCommandsInVerificationSandbox({
      runId: "run-sym-ancestor",
      threadId: "t-sym-ancestor",
      repoPath: symRepo,
      mergedTreeHash: symTree,
      commands: [
        {
          id: "cmd-sym",
          label: "Noop",
          executable: process.execPath,
          args: ["noop.mjs"],
          networkMode: "none",
        },
      ],
      dataDir,
      verifyRoot,
      processScope: "test-scope",
      osSandboxAvailable: false,
      sandboxMode: "human_approved_unsandboxed",
      harvestMedia: {
        casStore: cas,
        projectId: "p-sym",
        repoId: "r-sym",
        artifactGlobs: ["reports/sub/**/*.png"],
        source: { kind: "repository_verification", runId: "run-sym-ancestor" },
        trustLevel: "trusted",
      },
    });
    symRes.releaseMediaLeases?.();
    expect(symRes.harvestedMedia ?? []).toHaveLength(0);
    expect((symRes.harvestWarnings ?? []).some((w) => w.includes("symbolic link"))).toBe(true);

    // 2. Concurrent transcodeWebmToMp4 calls share one single-flight async execution (#4)
    const trDir = makeTempDir("p9-r2-transcode-");
    const trCas = new MediaCasStore({ dataDir: trDir });
    const sampleWebm = makeWebmHeaderBytes("webm");
    const webmSha = execFileSync(
      process.execPath,
      [
        "-e",
        `const {createHash}=require("node:crypto");console.log(createHash("sha256").update(Buffer.from("${sampleWebm.toString("hex")}","hex")).digest("hex"))`,
      ],
      { encoding: "utf8" },
    ).trim();
    mkdirSync(join(trCas.mediaRoot, webmSha.slice(0, 2)), { recursive: true });
    writeFileSync(trCas.getCasPath(webmSha), sampleWebm);

    let spawnCalls = 0;
    const spawnGates: Array<() => void> = [];
    const tr = new MediaTranscoder({
      dataDir: trDir,
      casStore: trCas,
      osSandboxAvailableOverride: true,
      ffmpegPathOverride: "/opt/homebrew/bin/ffmpeg",
      spawnOverride: (opts) => {
        spawnCalls += 1;
        const outFile = opts.args[opts.args.length - 1] ?? "";
        const child = new EventEmitter() as unknown as ShimmedProcess["child"];
        (child as unknown as { stdin: PassThrough }).stdin = new PassThrough();
        (child as unknown as { stdout: PassThrough }).stdout = new PassThrough();
        (child as unknown as { stderr: PassThrough }).stderr = new PassThrough();
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveExit) => {
            spawnGates.push(() => {
              writeFileSync(outFile, makeMp4Bytes());
              resolveExit({ code: 0, signal: null });
            });
          },
        );
        return {
          child,
          pid: 2000 + spawnCalls,
          pgid: 2000 + spawnCalls,
          threadId: opts.threadId,
          startTime: "1970-01-01T00:00:00Z",
          lifeline: new PassThrough(),
          exited,
          getStartTime: async () => "1970-01-01T00:00:00Z",
          closeLifeline: () => undefined,
          stop: async () => ({ code: null, signal: "SIGTERM" as const }),
        };
      },
    });
    const [req1, req2] = [
      tr.transcodeWebmToMp4({ sha256: webmSha }),
      tr.transcodeWebmToMp4({ sha256: webmSha }),
    ];
    for (let i = 0; i < 10 && spawnGates.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(spawnCalls).toBe(1);
    spawnGates[0]?.();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(spawnCalls).toBe(1);

    // 3. DiffBlobRegistry reclaims stale byte accounting on deleted cache files & enforces cap (#5)
    const blobRepo = makeTempDir("p9-r2-blobrepo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: blobRepo });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: blobRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: blobRepo });
    const pngA = makePngBytes(15, 15);
    const pngB = makePngBytes(16, 16);
    writeFileSync(join(blobRepo, "a.png"), pngA);
    writeFileSync(join(blobRepo, "b.png"), pngB);
    execFileSync("git", ["add", "."], { cwd: blobRepo });
    execFileSync("git", ["commit", "-m", "blobs"], { cwd: blobRepo });
    const oidA = execFileSync("git", ["rev-parse", "HEAD:a.png"], {
      cwd: blobRepo,
      encoding: "utf8",
    }).trim();
    const oidB = execFileSync("git", ["rev-parse", "HEAD:b.png"], {
      cwd: blobRepo,
      encoding: "utf8",
    }).trim();

    const cacheCap = pngA.byteLength + pngB.byteLength + 10;
    const reg = new DiffBlobRegistry({
      dataDir: makeTempDir("p9-r2-reg-"),
      maxCacheBytes: cacheCap,
    });
    const m1 = await reg.materializeBlob(blobRepo, oidA, "a.png");
    expect(m1.ok).toBe(true);
    if (!m1.ok) throw new Error("Expected m1 to succeed");
    // Unlink cached file outside registry, then re-materialize a + materialize b:
    // if stale bytes weren't subtracted, a + a + b would exceed cacheCap!
    rmSync(m1.value.filePath, { force: true });
    const m1Reload = await reg.materializeBlob(blobRepo, oidA, "a.png");
    expect(m1Reload.ok).toBe(true);
    const m2 = await reg.materializeBlob(blobRepo, oidB, "b.png");
    expect(m2.ok).toBe(true);
    await reg.close();
  });

  it("Round 3 (#1 & #3): serves cached MP4 when transcoder queue/sandbox is blocked and avoids double-subtracting evicted DiffBlobRegistry bytes across stat race", async () => {
    // 1. MediaTranscoder serves valid cached MP4 even when queue is full OR OS sandbox is unavailable (#1)
    const dir = makeTempDir("p9-r3-tr-");
    const cas = new MediaCasStore({ dataDir: dir });
    const cachedSha = "e".repeat(64);
    const cacheDir = join(dir, "media-cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, `${cachedSha}.h264.mp4`), makeMp4Bytes());

    // Even with osSandboxAvailableOverride: false AND 3 distinct queued/active uncached jobs:
    const noSandboxCached = new MediaTranscoder({
      dataDir: dir,
      casStore: cas,
      osSandboxAvailableOverride: false,
      ffmpegPathOverride: "/opt/homebrew/bin/ffmpeg",
    });
    const cacheHitNoSandbox = await noSandboxCached.transcodeWebmToMp4({ sha256: cachedSha });
    expect(cacheHitNoSandbox).toMatchObject({ ok: true, cached: true });

    const queueGates: Array<() => void> = [];
    const saturatedTr = new MediaTranscoder({
      dataDir: dir,
      casStore: cas,
      osSandboxAvailableOverride: true,
      ffmpegPathOverride: "/opt/homebrew/bin/ffmpeg",
      spawnOverride: (opts) => {
        const outFile = opts.args[opts.args.length - 1] ?? "";
        const child = new EventEmitter() as unknown as ShimmedProcess["child"];
        (child as unknown as { stdin: PassThrough }).stdin = new PassThrough();
        (child as unknown as { stdout: PassThrough }).stdout = new PassThrough();
        (child as unknown as { stderr: PassThrough }).stderr = new PassThrough();
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveExit) => {
            queueGates.push(() => {
              writeFileSync(outFile, makeMp4Bytes());
              resolveExit({ code: 0, signal: null });
            });
          },
        );
        return {
          child,
          pid: 3000,
          pgid: 3000,
          threadId: opts.threadId,
          startTime: "1970-01-01T00:00:00Z",
          lifeline: new PassThrough(),
          exited,
          getStartTime: async () => "1970-01-01T00:00:00Z",
          closeLifeline: () => undefined,
          stop: async () => ({ code: null, signal: "SIGTERM" as const }),
        };
      },
    });
    const qShas = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
    for (const qSha of qShas) {
      mkdirSync(join(cas.mediaRoot, qSha.slice(0, 2)), { recursive: true });
      writeFileSync(cas.getCasPath(qSha), makeWebmHeaderBytes("webm"));
    }
    const qPromises = qShas.map((qSha) => saturatedTr.transcodeWebmToMp4({ sha256: qSha }));
    for (let i = 0; i < 10 && queueGates.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Queue is now full (1 active + 2 queued = 3), yet cachedSha STILL hits cache immediately!
    const cacheHitWhileBusy = await saturatedTr.transcodeWebmToMp4({ sha256: cachedSha });
    expect(cacheHitWhileBusy).toMatchObject({ ok: true, cached: true });
    // Unblock and drain queued transcodes cleanly
    while (qPromises.some(() => true)) {
      if (queueGates.length > 0) {
        queueGates.shift()?.();
      }
      await new Promise((r) => setTimeout(r, 5));
      if (queueGates.length === 0) {
        const doneAll = await Promise.race([
          Promise.all(qPromises).then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), 10)),
        ]);
        if (doneAll) break;
      }
    }
    await Promise.all(qPromises);

    // 2. DiffBlobRegistry concurrent stat() + eviction race does not double-subtract or return unlinked path (#3)
    const blobRepo = makeTempDir("p9-r3-blobrepo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: blobRepo });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: blobRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: blobRepo });
    const blobA = Buffer.concat([makePngBytes(17, 17), Buffer.alloc(33, 1)]); // 100 bytes
    const blobB = Buffer.concat([makePngBytes(18, 18), Buffer.alloc(33, 2)]); // 100 bytes
    const blobC = makePngBytes(19, 19); // 67 bytes
    writeFileSync(join(blobRepo, "a.png"), blobA);
    writeFileSync(join(blobRepo, "b.png"), blobB);
    writeFileSync(join(blobRepo, "c.png"), blobC);
    execFileSync("git", ["add", "."], { cwd: blobRepo });
    execFileSync("git", ["commit", "-m", "blobs"], { cwd: blobRepo });
    const oidA = execFileSync("git", ["rev-parse", "HEAD:a.png"], {
      cwd: blobRepo,
      encoding: "utf8",
    }).trim();
    const oidB = execFileSync("git", ["rev-parse", "HEAD:b.png"], {
      cwd: blobRepo,
      encoding: "utf8",
    }).trim();
    const oidC = execFileSync("git", ["rev-parse", "HEAD:c.png"], {
      cwd: blobRepo,
      encoding: "utf8",
    }).trim();

    let pauseNextStat = false;
    const statResolvers: Array<(res: { isFile(): boolean; size: number } | null) => void> = [];
    const raceReg = new DiffBlobRegistry({
      dataDir: makeTempDir("p9-r3-reg-"),
      maxCacheBytes: 150, // fits 1 x 100B entry (a.png OR b.png), NOT both, and 100B + 67B = 167 > 150
      statFile: (p) => {
        if (pauseNextStat && statResolvers.length === 0) {
          pauseNextStat = false;
          return new Promise((resolveStat) => {
            statResolvers.push(resolveStat);
          });
        }
        return statSync(p, { throwIfNoEntry: false })
          ? Promise.resolve(statSync(p))
          : Promise.resolve(null);
      },
    });
    const rA = await raceReg.materializeBlob(blobRepo, oidA, "a.png");
    expect(rA.ok).toBe(true);

    // Pause oidA cache-hit inside statFile, then materialize & retain oidB (100B) -> evicts oidA!
    pauseNextStat = true;
    const staleHitPromise = raceReg.materializeBlob(blobRepo, oidA, "a.png");
    for (let i = 0; i < 10 && statResolvers.length === 0; i += 1) {
      await Promise.resolve();
    }
    const rB = await raceReg.materializeBlob(blobRepo, oidB, "b.png");
    expect(rB.ok).toBe(true);
    if (!rB.ok) throw new Error("Expected oidB to succeed");
    const releaseB = rB.value.retain(); // pin 100B in oidB

    // Resolve paused oidA stat with null (as evicted/unlinked): stillCurrent === false MUST skip double-subtraction
    statResolvers[0]?.(null);
    const staleHitRes = await staleHitPromise;
    expect(staleHitRes).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });

    // totalCacheBytes MUST still equal 100B (oidB); loading 67B oidC (100 + 67 = 167 > 150) must return TOO_LARGE
    const rC = await raceReg.materializeBlob(blobRepo, oidC, "c.png");
    expect(rC).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });
    releaseB();
    await raceReg.close();
  });

  it("rolls back uncommitted CAS blob immediately on attach_artifact enqueue failure without touching referenced blobs", async () => {
    const dir = makeTempDir("p9-cas-rollback-");
    const db = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(db, new EventUpcasterRegistry());
    const queue = new CommandQueue({ mainDb: db, eventSink: sink });

    let refCountOverride: number | null = null;
    const cas = new MediaCasStore({
      dataDir: dir,
      mainDb: db,
      countAvailableRefsBySha256: (sha) => refCountOverride ?? db.countAvailableRefsBySha256(sha),
    });

    await queue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId: "proj-rb",
        repoId: "repo-rb",
        primaryThreadId: "coord-rb",
        name: "Rollback",
        rootPath: dir,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });
    await queue.enqueue({
      source: "external",
      command: {
        type: "CreateThread",
        projectId: "proj-rb",
        repoId: null,
        threadId: "worker-rb",
        role: "worker",
        origin: "spawned",
        title: "Worker RB",
        preferredEngine: "codex",
      },
    });
    await queue.enqueue({
      source: "external",
      command: {
        type: "SendPrompt",
        projectId: "proj-rb",
        threadId: "worker-rb",
        turnId: "turn-rb",
        userMessageId: "um-rb",
        text: "Prompt",
        trustLevel: "trusted",
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "DispatchTurn",
        projectId: "proj-rb",
        threadId: "worker-rb",
        turnId: "turn-rb",
        engineSessionId: null,
      },
    });

    const workerDir = join(dir, "projects", "proj-rb", "workers", "worker-rb");
    mkdirSync(join(workerDir, "out"), { recursive: true });
    const pngNew = makePngBytes(23, 23);
    const pngExisting = makePngBytes(24, 24);
    writeFileSync(join(workerDir, "out", "new.png"), pngNew);
    writeFileSync(join(workerDir, "out", "existing.png"), pngExisting);

    // Direct helper check: unreferenced blob is unlinked; DB-referenced blob is preserved
    const unrefIngest = await cas.ingestFromWorkspace({
      rootDir: workerDir,
      relativePath: "out/new.png",
    });
    expect(unrefIngest.ok).toBe(true);
    if (!unrefIngest.ok) throw new Error("Expected unrefIngest");
    expect(existsSync(unrefIngest.casPath)).toBe(true);
    await cas.releaseAndRollbackUncommitted(unrefIngest.sha256, unrefIngest.releaseLease);
    expect(existsSync(unrefIngest.casPath)).toBe(false);

    const refIngest = await cas.ingestFromWorkspace({
      rootDir: workerDir,
      relativePath: "out/existing.png",
    });
    expect(refIngest.ok).toBe(true);
    if (!refIngest.ok) throw new Error("Expected refIngest");
    refCountOverride = 1;
    await cas.releaseAndRollbackUncommitted(refIngest.sha256, refIngest.releaseLease);
    expect(existsSync(refIngest.casPath)).toBe(true);
    refCountOverride = null;

    // Full UdsMcpServer attach_artifact enqueue failure must roll back unreferenced CAS blob immediately
    const origEnqueue = queue.enqueue.bind(queue);
    queue.enqueue = (async (input: Parameters<CommandQueue["enqueue"]>[0]) => {
      if (input.command.type === "RecordMediaArtifacts") {
        throw new Error("thread archived concurrently");
      }
      return origEnqueue(input);
    }) as CommandQueue["enqueue"];

    const mcp = new UdsMcpServer({
      sockPath: join(dir, "mcp.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree: new GitWorktreeService(),
      mediaCasStore: cas,
      dataDir: dir,
    });
    try {
      const implToken = mcp.issueCapabilityToken({
        projectId: "proj-rb",
        threadId: "worker-rb",
        role: "worker",
        turnId: "turn-rb",
        trustLevel: "trusted",
      });
      const failRes = await mcp.handleRequest({
        id: 1,
        token: implToken.token,
        method: "tools/call",
        params: { name: "attach_artifact", arguments: { path: "out/new.png" } },
      });
      expect(
        (failRes.result as Record<string, unknown> | undefined)?.["structuredContent"],
      ).toMatchObject({ ok: false, errorCode: "INTERNAL" });
      expect(existsSync(unrefIngest.casPath)).toBe(false);
    } finally {
      await mcp.close().catch(() => undefined);
      db.close();
    }
  });
});
