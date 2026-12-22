import { type FileHandle, mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isFilePreviewAction,
  isFilePreviewResult,
  MAX_DIRECT_FILE_PREVIEW_BYTES,
  type Thread,
  type Turn,
} from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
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
