import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isFilePreviewAction,
  isFilePreviewResult,
  MAX_DIRECT_FILE_PREVIEW_BYTES,
} from "@anyprojects/contracts";
import { expect, it } from "vitest";
import { readDirectFilePreview } from "../src/ws/direct-file-preview.js";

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
      worktrees: {},
    };
    const read = (path: string, line = 1) =>
      readDirectFilePreview(state, { kind: "open", projectId: "p", path, line }, data);
    for (const name of [
      "local-token.ts",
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
      "my-credentials.json",
      "secret.json",
      "store.sqlite-wal",
      "file.key",
      ".npmrc",
    ]) {
      expect(await read(join(root, name))).toEqual({ kind: "unavailable", reason: "protected" });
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
    await symlink(outside, join(root, "link"));
    await symlink(data, join(root, "escape"));
    for (const path of [
      outside,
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
