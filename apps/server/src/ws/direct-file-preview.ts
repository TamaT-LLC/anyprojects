import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type FilePreviewAction,
  type FilePreviewResult,
  isHidden,
  MAX_DIRECT_FILE_PREVIEW_BYTES,
  type MediaArtifact,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";
import { isCurrentLocalFolder } from "../git/worktree.js";
import { detectVerifiedMediaMime, extractImageDimensionsFromBuffer } from "../media/magic-mime.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";

type OpenAction = Extract<FilePreviewAction, { kind: "open" }>;
type PreviewState = Pick<OrchestratorState, "repositories" | "threads" | "worktrees">;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const forbidden = { kind: "unavailable", reason: "forbidden" } as const;
const unsupported = { kind: "unavailable", reason: "binary_or_large" } as const;
const missing = { kind: "unavailable", reason: "not_found" } as const;

function protectedSegment(segment: string) {
  const name = segment.toLowerCase();
  return (
    [".git", ".ssh", ".aws", ".gnupg", ".npmrc", ".netrc", ".pypirc"].includes(name) ||
    (/^\.env(?:\.|$)/.test(name) && !/^\.env\.(example|sample|template)$/.test(name)) ||
    /\.(pem|key|p8|p12|pfx|jks|keystore|token|db|sqlite.*)$/.test(name) ||
    /^id_(rsa|ed25519|ecdsa)/.test(name) ||
    /(credentials|service-account|secret).*\.json$/.test(name)
  );
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function resolveTarget(
  state: PreviewState,
  { projectId, path }: OpenAction,
  dataDir: string | undefined,
) {
  const repos = Object.values(state.repositories).filter((repo) => repo.projectId === projectId);
  const managed = dataDir && `${join(dataDir, "worktrees", projectId)}/`;
  const trees = Object.values(state.worktrees).filter(
    (tree) => state.repositories[tree.repoId]?.projectId === projectId,
  );
  if (managed && path.startsWith(managed)) {
    const [slot, ...parts] = path.slice(managed.length).split("/");
    if (!slot || !parts.length) return null;
    const relativePath = parts.join("/");
    const coordinator = slot.startsWith("coordinator-ro-");
    const tree = trees.find((t) => t.worktreePath === managed + slot);
    if (coordinator || !(await exists(path))) {
      const owner = state.threads[slot];
      const repoId = coordinator
        ? slot.slice("coordinator-ro-".length)
        : (tree?.repoId ?? (owner?.projectId === projectId ? owner.repoId : undefined));
      const matches = new Set<string>();
      for (const repo of repos) {
        if (repoId ? repo.id === repoId : await exists(join(repo.rootPath, relativePath)))
          matches.add(repo.rootPath);
      }
      const [root] = matches;
      return matches.size === 1 && root ? { root, relativePath } : null;
    }
    if (!tree) return null;
  }
  const roots = [
    ...trees
      .filter((tree) => {
        const thread = state.threads[tree.threadId];
        return thread?.projectId === projectId && !isHidden(thread);
      })
      .map((tree) => tree.worktreePath),
    ...repos.map((repo) => repo.rootPath),
  ];
  const root = roots
    .map((r) => r.replace(/\/+$/, ""))
    .sort((a, b) => b.length - a.length)
    .find((r) => r && path.startsWith(`${r}/`));
  return root ? { root, relativePath: path.slice(root.length + 1) } : null;
}

function lineWindow(text: string, line = 1) {
  // 改行だけの大きなファイルでも全行の文字列配列を作らない。
  let totalLines = 1;
  let target = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\n") continue;
    totalLines++;
    if (totalLines <= line) target = i + 1;
  }
  const limit = MAX_DIRECT_FILE_PREVIEW_BYTES;
  if (Buffer.byteLength(text) <= limit) return { text, totalLines, startLine: 1, truncated: false };
  let startLine = Math.min(line, totalLines);
  let start = target;
  const next = text.indexOf("\n", target);
  let end = next < 0 ? text.length : next;
  let bytes = Buffer.byteLength(text.slice(start, end));
  if (bytes > limit) {
    const buffer = Buffer.from(text.slice(start, end));
    let cut = limit;
    while (((buffer[cut] ?? 0) & 0xc0) === 0x80) cut--;
    return { text: buffer.toString("utf8", 0, cut), startLine, totalLines, truncated: true };
  }
  for (let i = 0; i < 100 && start > 0; i++) {
    const prev = start === 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1;
    const previousBytes = Buffer.byteLength(text.slice(prev, start));
    if (bytes + previousBytes > limit / 2) break;
    bytes += previousBytes;
    start = prev;
    startLine--;
  }
  while (end < text.length) {
    const newline = text.indexOf("\n", end + 1);
    const until = newline < 0 ? text.length : newline;
    bytes += Buffer.byteLength(text.slice(end, until));
    if (bytes > limit) break;
    end = until;
  }
  return { text: text.slice(start, end), startLine, totalLines, truncated: true };
}

export async function readDirectFilePreview(
  state: PreviewState,
  action: OpenAction,
  dataDir?: string,
  db?: Pick<MainDb, "findAvailableProjectMedia">,
): Promise<FilePreviewResult> {
  const result = await readProjectFile(state, action, dataDir, "preview");
  if (result.kind === "media")
    return {
      kind: "media",
      artifact: result.artifact,
      target: { kind: "project_file", projectId: action.projectId, path: action.path },
    };
  if (result.kind === "unavailable" && result.reason === "outside_project") {
    const artifact = db?.findAvailableProjectMedia(action.projectId, basename(action.path));
    if (artifact)
      return { kind: "media", artifact, target: { kind: "artifact", artifactId: artifact.id } };
  }
  return result;
}

// 配信時も同じ検査を行い、検証済みのバイト列だけを渡す。パスからの再オープンは禁止。
export async function readProjectFile(
  state: PreviewState,
  action: OpenAction,
  dataDir: string | undefined,
  purpose: "preview" | "delivery",
): Promise<
  | Extract<FilePreviewResult, { kind: "direct" | "unavailable" }>
  | { kind: "media"; artifact: MediaArtifact; bytes: Buffer | null }
> {
  const { path } = action;
  const parts = path.slice(1).split("/");
  if (
    !path.startsWith("/") ||
    path.length > 4096 ||
    /[\\\p{Cc}\p{Cs}]/u.test(path) ||
    parts.some((p) => !p || p === "." || p === "..")
  )
    return forbidden;
  if (parts.some(protectedSegment)) return { kind: "unavailable", reason: "protected" };
  try {
    const match = await resolveTarget(state, action, dataDir);
    if (!match) return { kind: "unavailable", reason: "outside_project" };
    const { root, relativePath } = match;
    const folder = Object.values(state.repositories).find(
      (repo) =>
        repo.projectId === action.projectId && repo.kind === "folder" && repo.rootPath === root,
    );
    if (folder?.checkoutIdentity && !isCurrentLocalFolder(folder)) return forbidden;
    if ((await lstat(root)).isSymbolicLink()) return forbidden;
    const rootReal = await realpath(root);
    const candidate = join(rootReal, relativePath);
    const before = await lstat(candidate);
    if (!before.isFile() || before.nlink !== 1 || (await realpath(candidate)) !== candidate)
      return forbidden;
    const fh = await open(
      candidate,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const actual = await realpath(candidate);
      if (
        !actual.startsWith(`${rootReal}/`) ||
        actual !== candidate ||
        actual.split("/").some(protectedSegment)
      )
        return forbidden;
      const stat = await fh.stat();
      const check = await lstat(actual);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.dev !== check.dev ||
        stat.ino !== check.ino
      )
        return forbidden;
      const header = Buffer.alloc(Math.min(stat.size, 64 * 1024));
      const { bytesRead } = await fh.read(header, 0, header.length, 0);
      const media = detectVerifiedMediaMime(header.subarray(0, bytesRead), relativePath);
      if (stat.size > (media?.maxBytes ?? MAX_FILE_BYTES)) return unsupported;
      // 動画・音声のメタデータ取得時は全体をメモリに保持しない。
      const keepBytes = purpose === "delivery" || !media || media.kind === "image";
      const bytes = keepBytes ? Buffer.alloc(stat.size + 1) : null;
      bytes?.set(header.subarray(0, bytesRead));
      const hash = media ? createHash("sha256").update(header.subarray(0, bytesRead)) : null;
      let offset = bytesRead;
      while (offset <= stat.size) {
        const buffer = bytes ?? header;
        const start = bytes ? offset : 0;
        const length = Math.min(buffer.length - start, stat.size + 1 - offset);
        const read = await fh.read(buffer, start, length, offset);
        if (!read.bytesRead) break;
        hash?.update(buffer.subarray(start, start + read.bytesRead));
        offset += read.bytesRead;
      }
      if (offset !== stat.size) return unsupported;
      const content = bytes?.subarray(0, offset) ?? null;
      if (media && hash) {
        const dimensions =
          media.kind === "image" && content
            ? await extractImageDimensionsFromBuffer(content, media.mimeType)
            : null;
        if (dimensions && !dimensions.ok) return unsupported;
        const tree = Object.values(state.worktrees).find(
          (t) =>
            t.worktreePath === root && state.repositories[t.repoId]?.projectId === action.projectId,
        );
        const repoId =
          tree?.repoId ??
          Object.values(state.repositories).find(
            (r) => r.projectId === action.projectId && r.rootPath.replace(/\/+$/, "") === root,
          )?.id ??
          null;
        const id =
          "file-" +
          createHash("sha256")
            .update(JSON.stringify([action.projectId, path]))
            .digest("hex");
        return {
          kind: "media",
          bytes: content,
          artifact: {
            id,
            projectId: action.projectId,
            repoId,
            threadId: tree?.threadId ?? id,
            source: { kind: "turn", turnId: id },
            kind: media.kind,
            relativePath,
            label: basename(relativePath),
            mimeType: media.mimeType,
            byteLength: stat.size,
            sha256: hash.digest("hex"),
            ...dimensions?.dimensions,
            trustLevel: "trusted",
            availability: "available",
            createdAt: stat.mtimeMs,
          },
        };
      }
      if (!content || content.includes(0)) return unsupported;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(content);
      } catch {
        return unsupported;
      }
      return {
        kind: "direct",
        file: { path, relativePath, modifiedAt: stat.mtimeMs, ...lineWindow(text, action.line) },
      };
    } finally {
      await fh.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? missing : forbidden;
  }
}
