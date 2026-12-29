import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import {
  CHAT_SCOPE,
  type FilePreviewAction,
  type FilePreviewResult,
  isHidden,
  isUnsafeWindowsPath,
  MAX_DIRECT_FILE_PREVIEW_BYTES,
  type MediaArtifact,
  normalizeDrivePath,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";
import { isCurrentLocalFolder } from "../git/worktree.js";
import { detectVerifiedMediaMime, extractImageDimensionsFromBuffer } from "../media/magic-mime.js";
import {
  checkWindowsParents,
  insideRoot,
  previewOpenFlags,
  protectedSegment,
  samePreviewFile,
} from "../media/preview-path.js";
import { resolveThreadTrustLevel } from "../orchestrator/evidence.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import { isWithinDirectory } from "../security/secret-paths.js";

type OpenAction = Extract<FilePreviewAction, { kind: "open" }>;
type PreviewState = Pick<OrchestratorState, "repositories" | "threads" | "worktrees" | "turns">;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const forbidden = { kind: "unavailable", reason: "forbidden" } as const;
const unsupported = { kind: "unavailable", reason: "binary_or_large" } as const;
const missing = { kind: "unavailable", reason: "not_found" } as const;

// 非 Git フォルダには書き込み元の Worktree がない。INV-EVD-004 に従い、
// アーカイブ・ゴミ箱移動後も全書き込み元の履歴を一度の走査で確認する。
function hasUntrustedFolderWriter(state: PreviewState, projectId: string, repoId: string) {
  for (const id in state.turns) {
    const turn = state.turns[id];
    if (!turn || turn.trustLevel === "trusted") continue;
    const thread = state.threads[turn.threadId];
    if (thread?.projectId === projectId && thread.repoId === repoId && !thread.readOnly)
      return true;
  }
  return false;
}

function rootName(path: string) {
  return normalizeDrivePath(path).replace(/\/+$/, "");
}

async function exists(path: string) {
  if (isUnsafeWindowsPath(path)) return false;
  try {
    await checkWindowsParents(path);
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function isSafeManagedSegment(segment: string): boolean {
  return Boolean(
    segment &&
      segment !== "." &&
      segment !== ".." &&
      !segment.includes("/") &&
      !segment.includes("\\"),
  );
}

/**
 * Verifies every directory segment from `realpath(dataDir)` through `segments` is a real
 * non-symlink directory and that the canonical path matches the expected path without creating
 * any directories. Rejects any intermediate symlink fail-closed (`forbidden`).
 */
async function verifyManagedWorkspaceRoot(
  dataDir: string,
  segments: readonly string[],
): Promise<
  | { readonly ok: true; readonly rootReal: string }
  | { readonly ok: false; readonly result: typeof missing | typeof forbidden }
> {
  if (!segments.length || !segments.every(isSafeManagedSegment)) {
    return { ok: false, result: forbidden };
  }
  const dataReal = await realpath(dataDir);
  let current = dataReal;
  for (const segment of segments) {
    current = join(current, segment);
    const st = await lstat(current);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, result: forbidden };
    }
  }
  const rootReal = await realpath(current);
  const expectedRoot = join(dataReal, ...segments);
  if (relative(expectedRoot, rootReal) !== "") {
    return { ok: false, result: forbidden };
  }
  return { ok: true, rootReal };
}

async function resolveTarget(
  state: PreviewState,
  { projectId, path }: OpenAction,
  dataDir: string | undefined,
) {
  const repos = Object.values(state.repositories).filter(
    (repo) => repo.projectId === projectId && !isUnsafeWindowsPath(repo.rootPath),
  );
  const managed = dataDir && `${normalizeDrivePath(join(dataDir, "worktrees", projectId))}/`;
  const trees = Object.values(state.worktrees).filter(
    (tree) => state.repositories[tree.repoId]?.projectId === projectId,
  );
  if (managed && path.startsWith(managed)) {
    const [slot, ...parts] = path.slice(managed.length).split("/");
    if (!slot || !parts.length) return missing;
    const relativePath = parts.join("/");
    const coordinator = slot.startsWith("coordinator-ro-");
    const tree = trees.find((t) => rootName(t.worktreePath) === managed + slot);
    if (coordinator || !(await exists(path))) {
      const owner = Object.hasOwn(state.threads, slot) ? state.threads[slot] : undefined;
      const repoId = coordinator
        ? slot.slice("coordinator-ro-".length)
        : (tree?.repoId ?? (owner?.projectId === projectId ? owner.repoId : undefined));
      const matches = new Set<string>();
      for (const repo of repos) {
        if (repoId ? repo.id === repoId : await exists(join(repo.rootPath, relativePath)))
          matches.add(repo.rootPath);
      }
      const [root] = matches;
      if (matches.size !== 1 || !root) return missing;
      const threadId =
        tree?.threadId ??
        (owner?.projectId === projectId && owner.role === "worker" ? slot : undefined);
      return { root: rootName(root), relativePath, threadId };
    }
    if (!tree || isHidden(state.threads[tree.threadId])) return missing;
  }
  const workspaces = dataDir && `${normalizeDrivePath(join(dataDir, "workspaces", projectId))}/`;
  if (workspaces && path.startsWith(workspaces)) {
    const [slot, ...parts] = path.slice(workspaces.length).split("/");
    if (!slot || !parts.length) return missing;
    const owner = Object.hasOwn(state.threads, slot) ? state.threads[slot] : undefined;
    if (!owner || owner.projectId !== projectId || isHidden(owner)) return missing;
    return {
      root: rootName(join(dataDir, "workspaces", projectId, slot)),
      relativePath: parts.join("/"),
      threadId: slot,
      managedSegments: ["workspaces", projectId, slot] as readonly string[],
    };
  }
  const chats = dataDir && `${normalizeDrivePath(join(dataDir, "chats"))}/`;
  if (chats && path.startsWith(chats)) {
    const [slot, sub, ...parts] = path.slice(chats.length).split("/");
    if (!slot || sub !== "workspace" || !parts.length) return missing;
    const owner = Object.hasOwn(state.threads, slot) ? state.threads[slot] : undefined;
    if (owner?.role !== "chat" || owner.projectId !== projectId || isHidden(owner)) return missing;
    return {
      root: rootName(join(dataDir, "chats", slot, "workspace")),
      relativePath: parts.join("/"),
      threadId: slot,
      managedSegments: ["chats", slot, "workspace"] as readonly string[],
    };
  }
  const projectWorkspaces =
    dataDir &&
    projectId !== CHAT_SCOPE &&
    `${normalizeDrivePath(join(dataDir, "projects", projectId))}/`;
  if (projectWorkspaces && path.startsWith(projectWorkspaces)) {
    const [bucket, ...rest] = path.slice(projectWorkspaces.length).split("/");
    if (bucket === "workspace" && rest.length > 0) {
      const coordinator = Object.values(state.threads).find(
        (t) => t.projectId === projectId && t.role === "coordinator" && !isHidden(t),
      );
      if (!coordinator) return missing;
      return {
        root: rootName(join(dataDir, "projects", projectId, "workspace")),
        relativePath: rest.join("/"),
        threadId: coordinator.id,
        managedSegments: ["projects", projectId, "workspace"] as readonly string[],
      };
    }
    if (bucket === "workers") {
      const [slot, ...parts] = rest;
      if (!slot || !parts.length) return missing;
      const owner = Object.hasOwn(state.threads, slot) ? state.threads[slot] : undefined;
      if (!owner || owner.projectId !== projectId || isHidden(owner)) return missing;
      return {
        root: rootName(join(dataDir, "projects", projectId, "workers", slot)),
        relativePath: parts.join("/"),
        threadId: slot,
        managedSegments: ["projects", projectId, "workers", slot] as readonly string[],
      };
    }
    return missing;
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
    .map(rootName)
    .sort((a, b) => b.length - a.length)
    .find((r) => r && path.startsWith(`${r}/`));
  if (!root)
    return trees.some((t) => path.startsWith(`${rootName(t.worktreePath)}/`)) ? missing : null;
  return {
    root,
    relativePath: path.slice(root.length + 1),
    threadId: trees.find((t) => rootName(t.worktreePath) === root)?.threadId,
  };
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
  if (
    result.kind === "unavailable" &&
    result.reason === "outside_project" &&
    action.projectId !== CHAT_SCOPE
  ) {
    const artifact = db?.findAvailableProjectMedia(action.projectId, basename(action.path));
    if (artifact)
      return { kind: "media", artifact, target: { kind: "artifact", artifactId: artifact.id } };
  }
  return result;
}

type MediaMetadata = Pick<MediaArtifact, "sha256" | "mimeType" | "width" | "height">;
// キャッシュにはバイト列・ハンドル・スレッドの信頼度を保存しない。
const metadataCache = new Map<string, MediaMetadata>();
const MAX_METADATA_ENTRIES = 256;

function fingerprint(path: string, stat: BigIntStats) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        path,
        ...[stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].map(String),
      ]),
    )
    .digest("hex");
}

export interface ProjectMediaFile {
  readonly version: string;
  readonly readRange: (offset: number, length: number) => Promise<Buffer>;
  readonly assertCurrent: () => Promise<void>;
  readonly close: () => Promise<void>;
}

// 読み取り途中で変更された範囲はクライアントに渡さない。
function projectMediaFile(fh: FileHandle, stat: BigIntStats, version: string): ProjectMediaFile {
  const assertCurrent = async () => {
    const current = await fh.stat({ bigint: true });
    if (
      !current.isFile() ||
      current.nlink !== 1n ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.ctimeNs !== stat.ctimeNs ||
      current.mtimeNs !== stat.mtimeNs
    )
      throw new Error("Project media changed");
  };
  return {
    version,
    assertCurrent,
    close: () => fh.close(),
    async readRange(offset, length) {
      if (offset < 0 || length < 0 || offset + length > Number(stat.size))
        throw new RangeError("Invalid media range");
      const result = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const part = await fh.read(result, read, length - read, offset + read);
        if (!part.bytesRead) {
          await assertCurrent();
          throw new Error("Unexpected end of project media");
        }
        read += part.bytesRead;
      }
      await assertCurrent();
      return result;
    },
  };
}

async function mediaMetadata(
  fh: FileHandle,
  file: ProjectMediaFile,
  header: Buffer,
  size: number,
  mimeType: string,
) {
  const cached = metadataCache.get(file.version);
  if (cached?.mimeType === mimeType) {
    await file.assertCurrent();
    metadataCache.delete(file.version);
    metadataCache.set(file.version, cached);
    return cached;
  }
  const hash = createHash("sha256").update(header);
  const image = mimeType.startsWith("image/") ? Buffer.alloc(size) : null;
  image?.set(header);
  const scratch = image ?? Buffer.alloc(64 * 1024);
  let offset = header.length;
  while (offset < size) {
    const start = image ? offset : 0;
    const { bytesRead } = await fh.read(
      scratch,
      start,
      Math.min(size - offset, scratch.length - start),
      offset,
    );
    if (!bytesRead) return null;
    hash.update(scratch.subarray(start, start + bytesRead));
    offset += bytesRead;
  }
  const dimensions = image ? await extractImageDimensionsFromBuffer(image, mimeType) : null;
  if (dimensions && !dimensions.ok) return null;
  await file.assertCurrent();
  const metadata = { sha256: hash.digest("hex"), mimeType, ...dimensions?.dimensions };
  if (metadataCache.size >= MAX_METADATA_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest !== undefined) metadataCache.delete(oldest);
  }
  metadataCache.set(file.version, metadata);
  return metadata;
}

export async function readProjectFile(
  state: PreviewState,
  action: OpenAction,
  dataDir: string | undefined,
  purpose: "preview" | "delivery",
  expectedVersion?: string,
): Promise<
  | Extract<FilePreviewResult, { kind: "direct" | "unavailable" }>
  | { kind: "media"; artifact: MediaArtifact; file: ProjectMediaFile | null }
> {
  const path = normalizeDrivePath(action.path);
  const windows = process.platform === "win32";
  const parts = path.slice(windows ? 3 : 1).split("/");
  if (
    isUnsafeWindowsPath(path) ||
    (windows ? !/^[A-Z]:\//.test(path) : !path.startsWith("/")) ||
    path.length > 4096 ||
    /[\\\p{Cc}\p{Cs}]/u.test(path) ||
    parts.some((p) => !p || p === "." || p === "..")
  )
    return forbidden;
  if (parts.some(protectedSegment)) return { kind: "unavailable", reason: "protected" };
  try {
    if (dataDir && isUnsafeWindowsPath(dataDir)) return forbidden;
    const match = await resolveTarget(state, { ...action, path }, dataDir);
    if (!match) return { kind: "unavailable", reason: "outside_project" };
    if ("kind" in match) return match;
    const { root, relativePath, threadId } = match;
    const managedSegments = "managedSegments" in match ? match.managedSegments : undefined;
    const folder = Object.values(state.repositories).find(
      (repo) =>
        repo.projectId === action.projectId &&
        repo.kind === "folder" &&
        rootName(repo.rootPath) === root,
    );
    await checkWindowsParents(root);
    if (folder?.checkoutIdentity && !isCurrentLocalFolder(folder)) return forbidden;
    if (isUnsafeWindowsPath(root)) return forbidden;
    let rootReal: string;
    if (managedSegments) {
      if (!dataDir) return forbidden;
      const verified = await verifyManagedWorkspaceRoot(dataDir, managedSegments);
      if (!verified.ok) return verified.result;
      rootReal = verified.rootReal;
    } else {
      if ((await lstat(root)).isSymbolicLink()) return forbidden;
      rootReal = await realpath(root);
    }
    const candidate = join(rootReal, relativePath);
    if (dataDir && isWithinDirectory(candidate, join(await realpath(dataDir), "secrets")))
      return { kind: "unavailable", reason: "protected" };
    await checkWindowsParents(candidate, rootReal);
    const before = await lstat(candidate, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      relative(candidate, await realpath(candidate)) !== ""
    )
      return forbidden;
    const fh = await open(candidate, previewOpenFlags);
    let handedOff = false;
    try {
      if (managedSegments) {
        if (!dataDir) return forbidden;
        const verifiedAfter = await verifyManagedWorkspaceRoot(dataDir, managedSegments);
        if (!verifiedAfter.ok || relative(verifiedAfter.rootReal, rootReal) !== "")
          return forbidden;
      }
      const actual = await realpath(candidate);
      if (
        !insideRoot(rootReal, actual) ||
        relative(candidate, actual) !== "" ||
        isUnsafeWindowsPath(actual) ||
        normalizeDrivePath(actual).split("/").some(protectedSegment)
      )
        return forbidden;
      const stat = await fh.stat({ bigint: true });
      const check = await lstat(candidate, { bigint: true });
      if (
        stat.nlink !== 1n ||
        check.nlink !== 1n ||
        !samePreviewFile(stat, before) ||
        !samePreviewFile(stat, check)
      )
        return forbidden;
      const size = Number(stat.size);
      const version = fingerprint(actual, stat);
      if (expectedVersion !== undefined && version !== expectedVersion) return forbidden;
      const header = Buffer.alloc(Math.min(size, 64 * 1024));
      const { bytesRead } = await fh.read(header, 0, header.length, 0);
      const media = detectVerifiedMediaMime(header.subarray(0, bytesRead), relativePath);
      if (size > (media?.maxBytes ?? MAX_FILE_BYTES)) return unsupported;
      if (media) {
        const file = projectMediaFile(fh, stat, version);
        const metadata = await mediaMetadata(
          fh,
          file,
          header.subarray(0, bytesRead),
          size,
          media.mimeType,
        );
        if (!metadata) return unsupported;
        const tree = Object.values(state.worktrees).find(
          (t) => rootName(t.worktreePath) === root && t.threadId === threadId,
        );
        const repoId =
          tree?.repoId ??
          Object.values(state.repositories).find(
            (r) => r.projectId === action.projectId && rootName(r.rootPath) === root,
          )?.id ??
          null;
        const id =
          "file-" +
          createHash("sha256")
            .update(JSON.stringify([action.projectId, path]))
            .digest("hex");
        const artifact: MediaArtifact = {
          id,
          projectId: action.projectId,
          repoId,
          threadId: threadId ?? id,
          source: { kind: "turn", turnId: id },
          kind: media.kind,
          relativePath,
          label: basename(relativePath),
          ...metadata,
          byteLength: size,
          trustLevel:
            folder && hasUntrustedFolderWriter(state, action.projectId, folder.id)
              ? "untrusted"
              : threadId
                ? resolveThreadTrustLevel(state, threadId)
                : "trusted",
          availability: "available",
          createdAt: Number(stat.mtimeNs) / 1e6,
        };
        handedOff = purpose === "delivery";
        return { kind: "media", artifact, file: handedOff ? file : null };
      }
      if (purpose === "delivery") return unsupported;
      const content = Buffer.alloc(size);
      content.set(header.subarray(0, bytesRead));
      let offset = bytesRead;
      while (offset < size) {
        const read = await fh.read(content, offset, size - offset, offset);
        if (!read.bytesRead) return unsupported;
        offset += read.bytesRead;
      }
      if (content.includes(0) || (await fh.stat()).size !== size) return unsupported;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(content);
      } catch {
        return unsupported;
      }
      return {
        kind: "direct",
        file: {
          path,
          relativePath,
          modifiedAt: Number(stat.mtimeNs) / 1e6,
          ...lineWindow(text, action.line),
        },
      };
    } finally {
      if (!handedOff) await fh.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? missing : forbidden;
  }
}
