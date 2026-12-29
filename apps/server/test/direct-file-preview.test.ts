import { existsSync } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  isFilePreviewAction,
  isFilePreviewResult,
  MAX_DIRECT_FILE_PREVIEW_BYTES,
  type Thread,
  type Turn,
} from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
import { AttachmentStore } from "../src/attachments.js";
import { MainDb } from "../src/db/main-db.js";
import { detectVerifiedMediaMime } from "../src/media/magic-mime.js";
import { readDirectFilePreview, readProjectFile } from "../src/ws/direct-file-preview.js";

it("プロジェクト境界、機密ファイル、UTF-8、行ウィンドウ、過去リンクを検証する", async () => {
  const data = await mkdtemp(join(tmpdir(), "direct-preview-"));
  try {
    const root = join(data, "repo");
    const folder = join(data, "folder");
    const managed = join(data, "worktrees", "p");
    await mkdir(join(managed, "coordinator-ro-r"), { recursive: true });
    await mkdir(join(root, ".github", "workflows"), { recursive: true });
    await mkdir(folder);
    const repo = {
      id: "r",
      projectId: "p",
      rootPath: root,
      isPrimary: true,
      defaultBaseBranch: "main",
    };
    const state = {
      repositories: {
        r: repo,
        f: { ...repo, id: "f", kind: "folder" as const, rootPath: folder, isPrimary: false },
      },
      threads: {},
      turns: {},
      worktrees: {},
    };
    const read = (path: string, line = 1) =>
      readDirectFilePreview(state, { kind: "open", projectId: "p", path, line }, data);
    for (const name of [
      "local-token.ts",
      ...(process.platform === "win32" ? [] : ["aux.ts", "2026-12-22T09:00:00.log", "end."]),
      ".github/workflows/release.yml",
      ".env.example",
      "package.json",
      "spec.tla",
      "spec.lean",
    ]) {
      const path = join(root, name);
      await writeFile(path, "");
      expect(await read(path)).toMatchObject({ kind: "direct", file: { text: "", totalLines: 1 } });
    }
    for (const slot of ["coordinator-ro-r", "deleted-worker"]) {
      expect(await read(join(managed, slot, "local-token.ts"))).toMatchObject({
        kind: "direct",
        file: { relativePath: "local-token.ts" },
      });
    }
    await writeFile(join(folder, "local-token.ts"), "別のファイル");
    expect(await read(join(managed, "deleted-worker", "local-token.ts"))).toMatchObject({
      kind: "unavailable",
    });
    for (const name of [
      ".git/config",
      ".env",
      ".env.local",
      ".ssh/config",
      ".aws/config",
      ".gnupg/test",
      "cert.pem",
      "auth.p8",
      "id_ed25519.pub",
      "local-ws.token",
      "secrets/control.key",
      "my-credentials.json",
      "secret.json",
      "store.sqlite-wal",
      "file.key",
      ".npmrc",
    ]) {
      expect(await read(join(root, name))).toEqual({ kind: "unavailable", reason: "protected" });
    }
    const protectedFile = join(root, "secrets", "credential.txt");
    await mkdir(join(root, "secrets"));
    await writeFile(protectedFile, "private");
    expect(
      await readDirectFilePreview(
        state,
        { kind: "open", projectId: "p", path: protectedFile },
        root,
      ),
    ).toEqual({ kind: "unavailable", reason: "protected" });
    for (const slot of ["deleted-worker", "coordinator-ro-r"]) {
      const lookup = vi.fn();
      const result = await readDirectFilePreview(
        state,
        { kind: "open", projectId: "p", path: join(managed, slot, "absent.mp4") },
        data,
        { findAvailableProjectMedia: lookup },
      );
      expect(result).toEqual({ kind: "unavailable", reason: "not_found" });
      expect(lookup).not.toHaveBeenCalled();
    }
    const png = join(root, "pixel.png");
    await writeFile(png, Buffer.from("89504e470d0a1a0a0000000d494844520000000100000002", "hex"));
    const media = await read(png);
    expect(media).toMatchObject({
      kind: "media",
      artifact: { repoId: "r", width: 1, height: 2, mimeType: "image/png" },
      target: { kind: "project_file", projectId: "p", path: png },
    });
    if (media.kind !== "media") throw new Error("画像がありません");
    expect(isFilePreviewResult(media)).toBe(true);
    expect(isFilePreviewResult({ ...media, target: { ...media.target, preferMp4: 1 } })).toBe(
      false,
    );
    expect(
      isFilePreviewResult({ ...media, artifact: { ...media.artifact, trustLevel: "unknown" } }),
    ).toBe(false);
    await writeFile(join(root, "sound.wav"), Buffer.from("RIFF0000WAVE"));
    expect(await read(join(root, "sound.wav"))).toMatchObject({
      kind: "media",
      artifact: { kind: "audio" },
    });
    await writeFile(join(root, "file.svg"), "<svg/>");
    expect(await read(join(root, "file.svg"))).toMatchObject({ kind: "direct" });
    expect(await read(join(root, "missing.mp4"))).toEqual({
      kind: "unavailable",
      reason: "not_found",
    });
    const outside = join(data, "outside");
    await writeFile(outside, "private");
    if (process.platform !== "win32") await symlink(outside, join(root, "link"));
    await symlink(data, join(root, "escape"), "junction");
    for (const path of [
      outside,
      "//server/share/file",
      "\\\\?\\UNC\\host\\share",
      join(root, ".env::$DATA"),
      join(root, ".env."),
      join(root, "NUL.txt"),
      `${root}/../outside`,
      join(root, "link"),
      join(root, "escape", "outside"),
      `${root}//package.json`,
      `${root}/bad\\name`,
      `${root}/bad\nname`,
    ]) {
      expect(await read(path)).toMatchObject({ kind: "unavailable" });
    }
    const path = join(root, "large.ts");
    for (const bytes of [
      Buffer.from([65, 0]),
      Buffer.from([0xff]),
      Buffer.alloc(2 * 1024 * 1024 + 1, 65),
    ]) {
      await writeFile(path, bytes);
      expect(await read(path)).toEqual({ kind: "unavailable", reason: "binary_or_large" });
    }
    const lines = Array.from({ length: 10000 }, (_, i) => `テスト行番号${i + 1}`);
    await writeFile(path, lines.join("\r\n"));
    const result = await read(path, 6500);
    expect(isFilePreviewResult(result)).toBe(true);
    if (result.kind !== "direct") throw new Error("読み取り失敗");
    expect(result.file).toMatchObject({ startLine: 6400, totalLines: 10000, truncated: true });
    expect(result.file.text.split(/\r?\n/)[100]).toBe(lines[6499]);
    expect(Buffer.byteLength(result.file.text)).toBeLessThanOrEqual(MAX_DIRECT_FILE_PREVIEW_BYTES);
    await writeFile(path, "日".repeat(40000));
    expect(await read(path)).toMatchObject({
      kind: "direct",
      file: { text: "日".repeat(32768), truncated: true },
    });
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});

it("open の行番号と unavailable の理由を検査する", () => {
  const action = { kind: "open", projectId: "p", path: "/repo/file" };
  expect(isFilePreviewAction({ ...action, line: 1, endLine: 5 })).toBe(true);
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
    expect(isFilePreviewAction({ ...action, line: value })).toBe(false);
    expect(isFilePreviewAction({ ...action, endLine: value })).toBe(false);
  }
  expect(isFilePreviewResult({ kind: "unavailable", reason: "invalid" })).toBe(false);
});

it("キャッシュ済みの動画はヘッダーと要求範囲だけを読み、配信中の変更を拒否する", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "preview-range-"));
  const path = join(rootPath, "clip.mp4");
  const bytes = Buffer.alloc(512 * 1024, 42);
  Buffer.from("000000106674797069736f6d00000000", "hex").copy(bytes);
  const state = {
    repositories: {
      r: { id: "r", projectId: "p", rootPath, isPrimary: true, defaultBaseBranch: "main" },
    },
    threads: {},
    turns: {},
    worktrees: {},
  };
  const action = { kind: "open", projectId: "p", path } as const;
  try {
    await writeFile(path, bytes);
    const initial = await readDirectFilePreview(state, action);
    if (initial.kind !== "media") throw new Error("動画がありません");
    const probe = await open(path);
    const prototype: FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const reads = vi.spyOn(prototype, "read");
    try {
      const result = await readProjectFile(state, action, undefined, "delivery");
      if (result.kind !== "media" || !result.file) throw new Error("動画がありません");
      const file = result.file;
      try {
        expect(result.artifact.sha256).toBe(initial.artifact.sha256);
        expect(await file.readRange(120000, 64)).toEqual(bytes.subarray(120000, 120064));
        expect(reads).toHaveBeenCalledTimes(2);
        expect(reads).toHaveBeenNthCalledWith(1, expect.any(Buffer), 0, 65536, 0);
        expect(reads).toHaveBeenNthCalledWith(2, expect.any(Buffer), 0, 64, 120000);
        bytes[120000] = 9;
        await writeFile(path, bytes);
        await expect(file.readRange(120000, 64)).rejects.toThrow("changed");
      } finally {
        await file.close();
      }
      await expect(file.readRange(0, 1)).rejects.toThrow();
    } finally {
      reads.mockRestore();
    }
    const next = await readDirectFilePreview(state, action);
    if (next.kind !== "media") throw new Error("動画がありません");
    expect(next.artifact.sha256).not.toBe(initial.artifact.sha256);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});

it("非 Git フォルダではアーカイブ・ゴミ箱を含む書き込み Worker の未信頼履歴を引き継ぐ", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "preview-folder-trust-"));
  try {
    const path = join(rootPath, "clip.mp4");
    await writeFile(path, Buffer.from("000000106674797069736f6d00000000", "hex"));
    const folder = {
      id: "f",
      projectId: "p",
      kind: "folder" as const,
      rootPath,
      isPrimary: false,
      defaultBaseBranch: "",
    };
    const worker: Thread = {
      id: "writer",
      projectId: "p",
      repoId: "f",
      role: "worker",
      origin: "spawned",
      title: "writer",
      status: "completed",
      arenaGroupId: null,
      parentThreadId: null,
      forkFromSeq: null,
      preferredEngine: "codex",
      preferredModel: null,
      preferredEffort: null,
      remindAt: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
    };
    const turn: Turn = {
      id: "first",
      threadId: worker.id,
      engineSessionId: null,
      triggerKind: "subscription",
      trustLevel: "untrusted",
      status: "completed",
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      startedAt: 1,
      endedAt: 2,
    };
    const trusted: Turn = { ...turn, id: "last", trustLevel: "trusted", startedAt: 3, endedAt: 4 };
    const read = async (thread?: Thread, history: Turn[] = []) => {
      const result = await readDirectFilePreview(
        {
          repositories: { f: folder },
          worktrees: {},
          threads: thread ? { [thread.id]: thread } : {},
          turns: Object.fromEntries(history.map((t) => [t.id, t])),
        },
        { kind: "open", projectId: "p", path },
      );
      if (result.kind !== "media") throw new Error("動画がありません");
      return result.artifact.trustLevel;
    };
    expect(await read()).toBe("trusted");
    expect(await read(worker, [trusted])).toBe("trusted");
    expect(await read({ ...worker, readOnly: true }, [turn])).toBe("trusted");
    expect(await read({ ...worker, repoId: "other" }, [turn])).toBe("trusted");
    expect(await read({ ...worker, projectId: "other" }, [turn])).toBe("trusted");
    for (const status of ["active", "archived", "trashed"] as const) {
      expect(
        await read({ ...worker, library: { status, version: 1, changedAt: 5 } }, [turn, trusted]),
      ).toBe("untrusted");
    }
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});

it("拡張音声フォーマットのマジックバイト検証と非 Git ワークスペース・@chats のプレビュー境界を検証する", async () => {
  // Magic-byte verification for studio & web audio formats
  const flacHeader = Buffer.from("fLaC\x00\x00\x00\x22");
  const opusHeader = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
  // MPEG-4 ADTS sync: 0xFF 0xF1 (ID=0, layer=00, protection=1), profile+44.1kHz(idx=4)+ch, frameLen=16
  const adtsHeader = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x00, 0xfc]);
  const adifHeader = Buffer.from("ADIF\x00\x00\x00\x00");
  const aiffHeader = Buffer.from("FORM\x00\x00\x00\x10AIFF");
  const aifcHeader = Buffer.from("FORM\x00\x00\x00\x10AIFC");
  const rf64WavHeader = Buffer.from("RF64\xff\xff\xff\xffWAVEfmt ", "latin1");
  const webmAudioHeader = Buffer.from([
    0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
  ]);
  const mp2Header = Buffer.from([0xff, 0xfd, 0x90, 0x00]); // MPEG-1 Layer II sync

  expect(detectVerifiedMediaMime(flacHeader, "stem.flac")?.mimeType).toBe("audio/flac");
  expect(detectVerifiedMediaMime(opusHeader, "voice.opus")?.mimeType).toBe("audio/ogg");
  expect(detectVerifiedMediaMime(adtsHeader, "track.aac")?.mimeType).toBe("audio/aac");
  expect(detectVerifiedMediaMime(adifHeader, "track.aac")?.mimeType).toBe("audio/aac");
  expect(detectVerifiedMediaMime(aiffHeader, "master.aiff")?.mimeType).toBe("audio/aiff");
  expect(detectVerifiedMediaMime(aifcHeader, "master.aifc")?.mimeType).toBe("audio/aiff");
  expect(detectVerifiedMediaMime(rf64WavHeader, "long.wav")?.mimeType).toBe("audio/wav");
  expect(detectVerifiedMediaMime(webmAudioHeader, "clip.weba")?.mimeType).toBe("audio/webm");
  expect(detectVerifiedMediaMime(webmAudioHeader, "clip.webm")?.mimeType).toBe("video/webm");
  expect(detectVerifiedMediaMime(mp2Header, "broadcast.mp3")?.mimeType).toBe("audio/mpeg");
  // Extension mismatch & invalid ADTS frame length / sample rate rejected
  expect(detectVerifiedMediaMime(flacHeader, "fake.wav")).toBeNull();
  expect(
    detectVerifiedMediaMime(Buffer.from([0xff, 0xf1, 0x3c, 0x80, 0x02, 0x00, 0xfc]), "bad.aac"),
  ).toBeNull();
  expect(
    detectVerifiedMediaMime(Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x60, 0xfc]), "short.aac"),
  ).toBeNull();

  // Workspace & @chats resolution with untrusted propagation and fail-closed checks
  const data = await mkdtemp(join(tmpdir(), "preview-workspaces-"));
  try {
    const wsActive = join(data, "workspaces", "p1", "w-active");
    const wsUntrusted = join(data, "workspaces", "p1", "w-untrusted");
    const wsHidden = join(data, "workspaces", "p1", "w-hidden");
    const wsOther = join(data, "workspaces", "p1", "w-other");
    const chatWs = join(data, "chats", "chat-1", "workspace");
    await mkdir(wsActive, { recursive: true });
    await mkdir(wsUntrusted, { recursive: true });
    await mkdir(wsHidden, { recursive: true });
    await mkdir(wsOther, { recursive: true });
    await mkdir(chatWs, { recursive: true });

    await writeFile(join(wsActive, "mix.flac"), flacHeader);
    await writeFile(join(wsUntrusted, "mix.flac"), flacHeader);
    await writeFile(join(wsHidden, "mix.flac"), flacHeader);
    await writeFile(join(wsOther, "mix.flac"), flacHeader);
    await writeFile(join(chatWs, "voice.opus"), opusHeader);

    const baseThread = (id: string, overrides: Partial<Thread> = {}): Thread => ({
      id,
      projectId: "p1",
      repoId: null,
      role: "worker",
      origin: "arena",
      title: id,
      status: "completed",
      arenaGroupId: null,
      parentThreadId: null,
      forkFromSeq: null,
      preferredEngine: "codex",
      preferredModel: null,
      preferredEffort: null,
      remindAt: null,
      finishSummary: null,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    });

    const untrustedTurn: Turn = {
      id: "t-untrusted",
      threadId: "w-untrusted",
      engineSessionId: null,
      triggerKind: "subscription",
      trustLevel: "untrusted",
      status: "completed",
      preambleBlobSha256: null,
      startCheckpointRef: null,
      endCheckpointRef: null,
      errorKind: null,
      errorDetail: null,
      startedAt: 1,
      endedAt: 2,
    };

    const state = {
      repositories: {},
      worktrees: {},
      threads: {
        "w-active": baseThread("w-active"),
        "w-untrusted": baseThread("w-untrusted"),
        "w-hidden": baseThread("w-hidden", {
          library: { status: "archived", version: 1, changedAt: 5 },
        }),
        "w-other": baseThread("w-other", { projectId: "p2" }),
        "chat-1": baseThread("chat-1", {
          projectId: CHAT_SCOPE,
          role: "chat",
          origin: "primary",
        }),
      },
      turns: { "t-untrusted": untrustedTurn },
    };

    const activeRes = await readDirectFilePreview(
      state,
      { kind: "open", projectId: "p1", path: join(wsActive, "mix.flac") },
      data,
    );
    expect(activeRes).toMatchObject({
      kind: "media",
      artifact: {
        kind: "audio",
        mimeType: "audio/flac",
        threadId: "w-active",
        trustLevel: "trusted",
        relativePath: "mix.flac",
      },
    });
    expect(isFilePreviewResult(activeRes)).toBe(true);

    const untrustedRes = await readDirectFilePreview(
      state,
      { kind: "open", projectId: "p1", path: join(wsUntrusted, "mix.flac") },
      data,
    );
    expect(untrustedRes).toMatchObject({
      kind: "media",
      artifact: {
        kind: "audio",
        mimeType: "audio/flac",
        threadId: "w-untrusted",
        trustLevel: "untrusted",
      },
    });

    // Fail-closed for hidden, other-project, and non-existent workspace slots
    for (const slot of ["w-hidden", "w-other", "w-missing"]) {
      expect(
        await readDirectFilePreview(
          state,
          { kind: "open", projectId: "p1", path: join(data, "workspaces", "p1", slot, "mix.flac") },
          data,
        ),
      ).toEqual({ kind: "unavailable", reason: "not_found" });
    }

    // @chats workspace resolution
    const chatRes = await readDirectFilePreview(
      state,
      { kind: "open", projectId: CHAT_SCOPE, path: join(chatWs, "voice.opus") },
      data,
    );
    expect(chatRes).toMatchObject({
      kind: "media",
      artifact: {
        kind: "audio",
        mimeType: "audio/ogg",
        projectId: CHAT_SCOPE,
        threadId: "chat-1",
        trustLevel: "trusted",
      },
    });
    expect(isFilePreviewResult(chatRes)).toBe(true);
    expect(
      await readDirectFilePreview(
        state,
        { kind: "open", projectId: "p1", path: join(chatWs, "voice.opus") },
        data,
      ),
    ).toEqual({ kind: "unavailable", reason: "not_found" });

    // Reading a missing managed workspace must never create directories on disk
    const uncreatedDir = join(data, "workspaces", "p1", "w-uncreated");
    const stateWithUncreated = {
      ...state,
      threads: { ...state.threads, "w-uncreated": baseThread("w-uncreated") },
    };
    expect(
      await readDirectFilePreview(
        stateWithUncreated,
        { kind: "open", projectId: "p1", path: join(uncreatedDir, "mix.flac") },
        data,
      ),
    ).toEqual({ kind: "unavailable", reason: "not_found" });
    expect(existsSync(uncreatedDir)).toBe(false);

    // Intermediate symlinks under managed workspace roots must be rejected in BOTH preview and delivery
    const outside = join(data, "outside-escape");
    await mkdir(join(outside, "workspace"), { recursive: true });
    await mkdir(join(outside, "w-sym"), { recursive: true });
    await mkdir(join(outside, "w-proj"), { recursive: true });
    await writeFile(join(outside, "workspace", "leak.flac"), flacHeader);
    await writeFile(join(outside, "w-sym", "leak.flac"), flacHeader);
    await writeFile(join(outside, "w-proj", "leak.flac"), flacHeader);

    const symChatSlot = join(data, "chats", "chat-sym");
    await symlink(outside, symChatSlot, "junction");
    const symWsProj = join(data, "workspaces", "p-sym");
    await symlink(outside, symWsProj, "junction");
    const symWorkersParent = join(data, "projects", "p1");
    await mkdir(symWorkersParent, { recursive: true });
    await symlink(outside, join(symWorkersParent, "workers"), "junction");

    const symState = {
      ...state,
      threads: {
        ...state.threads,
        "chat-sym": baseThread("chat-sym", {
          projectId: CHAT_SCOPE,
          role: "chat",
          origin: "primary",
        }),
        "w-sym": baseThread("w-sym", { projectId: "p-sym" }),
        "w-proj": baseThread("w-proj", { projectId: "p1" }),
      },
    };
    const escapeCases = [
      { projectId: CHAT_SCOPE, path: join(symChatSlot, "workspace", "leak.flac") },
      { projectId: "p-sym", path: join(symWsProj, "w-sym", "leak.flac") },
      { projectId: "p1", path: join(symWorkersParent, "workers", "w-proj", "leak.flac") },
    ] as const;
    for (const target of escapeCases) {
      const action = { kind: "open" as const, projectId: target.projectId, path: target.path };
      expect(await readDirectFilePreview(symState, action, data)).toEqual({
        kind: "unavailable",
        reason: "forbidden",
      });
      expect(await readProjectFile(symState, action, data, "delivery")).toEqual({
        kind: "unavailable",
        reason: "forbidden",
      });
    }
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});

it("AttachmentStore.save はマジックバイトと拡張子で音声・動画を検証し、空 MIME の正規化と誤申告の降格を行う", async () => {
  const dir = await mkdtemp(join(tmpdir(), "att-media-verify-"));
  const db = new MainDb(join(dir, "main.db"));
  const store = new AttachmentStore(dir, db);
  try {
    const flacBytes = Buffer.from("fLaC\x00\x00\x00\x22payload");
    const mp4Bytes = Buffer.from("000000106674797069736f6d00000000", "hex");

    // Empty / generic MIME with valid FLAC bytes + .flac filename -> verified audio/flac
    const verifiedEmpty = await store.save(CHAT_SCOPE, "t1", "stem.flac", "", flacBytes);
    expect(verifiedEmpty.mimeType).toBe("audio/flac");
    expect(verifiedEmpty.verifiedMediaKind).toBe("audio");
    expect(store.read(verifiedEmpty).equals(flacBytes)).toBe(true);

    // Long (>60-char) studio audio filename preserves .flac extension and remains verified
    const longStudioName =
      "2026-12-29_SongTitle_Master_24bit_48kHz_Final_Vocal_Bus_Dry_Mix_Take03.flac";
    const verifiedLong = await store.save(CHAT_SCOPE, "t1", longStudioName, "", flacBytes);
    expect(verifiedLong.name.endsWith(".flac")).toBe(true);
    expect(verifiedLong.name.length).toBeLessThanOrEqual(60);
    expect(verifiedLong.mimeType).toBe("audio/flac");
    expect(verifiedLong.verifiedMediaKind).toBe("audio");

    const verifiedOctet = await store.save(
      CHAT_SCOPE,
      "t1",
      "clip.mp4",
      "application/octet-stream",
      mp4Bytes,
    );
    expect(verifiedOctet.mimeType).toBe("video/mp4");
    expect(verifiedOctet.verifiedMediaKind).toBe("video");

    // Spoofed audio/flac with non-audio bytes -> downgraded to application/octet-stream, no verifiedMediaKind
    const spoofed = await store.save(
      CHAT_SCOPE,
      "t1",
      "fake.flac",
      "audio/flac",
      Buffer.from("<html>not audio</html>"),
    );
    expect(spoofed.mimeType).toBe("application/octet-stream");
    expect(spoofed.verifiedMediaKind).toBeUndefined();

    // Valid FLAC bytes with mismatched .txt extension claiming audio/flac -> rejected as playable media
    const mismatchedExt = await store.save(CHAT_SCOPE, "t1", "notes.txt", "audio/flac", flacBytes);
    expect(mismatchedExt.mimeType).toBe("application/octet-stream");
    expect(mismatchedExt.verifiedMediaKind).toBeUndefined();
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
