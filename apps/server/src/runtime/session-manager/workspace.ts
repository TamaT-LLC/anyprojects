import { createIsolatedGitEnv } from "../../git/checkpoint.js";
import { execGit } from "../../git/git-command.js";
import { assertSafeSegment, isCurrentLocalFolder } from "../../git/worktree.js";
import type { ProjectRepository, Thread } from "./contracts.js";
import { accessSync, constants, join, lstat, mkdir, realpath, resolve, rm } from "./filesystem.js";

export class LocalFolderUnavailableError extends Error {}

export function assertLocalFolder(folder: ProjectRepository) {
  if (!isCurrentLocalFolder(folder))
    throw new LocalFolderUnavailableError("Local folder is unavailable or has been replaced");
  try {
    accessSync(folder.rootPath, constants.R_OK | constants.X_OK);
  } catch {
    throw new LocalFolderUnavailableError("Local folder is inaccessible");
  }
}

/** Git なしの作業場所はデーモンの起動ディレクトリや他の Worker と共有しない。 */
export async function ensureWorkspace(
  dataDir: string,
  thread: Pick<Thread, "id" | "role" | "projectId"> & Partial<Pick<Thread, "origin" | "repoId">>,
) {
  const parts =
    thread.role === "worker" && thread.origin === "arena" && thread.repoId === null
      ? ["workspaces", thread.projectId, thread.id]
      : thread.role === "chat"
        ? ["chats", thread.id, "workspace"]
        : [
            "projects",
            thread.projectId,
            ...(thread.role === "coordinator" ? ["workspace"] : ["workers", thread.id]),
          ];
  const segmentPaths: string[] = [];
  let path = resolve(dataDir);
  for (const part of parts) {
    assertSafeSegment("workspace", part);
    path = join(path, part);
    segmentPaths.push(path);
  }
  // Warm fast path: verify every segment via parallel lstat() without redundant mkdir(EEXIST) syscalls
  try {
    const stats = await Promise.all(segmentPaths.map((segmentPath) => lstat(segmentPath)));
    for (const stat of stats) {
      if (!stat.isDirectory()) {
        throw new Error("Workspace must be a local directory, not a symbolic link");
      }
    }
    return path;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Workspace must be a local directory, not a symbolic link"
    ) {
      throw error;
    }
  }
  // Cold path (first turn or missing intermediate directory): create each segment sequentially and reject symlinks
  for (const segmentPath of segmentPaths) {
    try {
      await mkdir(segmentPath, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!(await lstat(segmentPath)).isDirectory())
      throw new Error("Workspace must be a local directory, not a symbolic link");
  }
  return path;
}

/** 登録されたリポジトリやローカルフォルダのパスは削除対象に使わない。 */
export async function removeManagedWorkspaces(
  dataDir: string,
  thread: Pick<Thread, "id" | "role" | "projectId">,
  isIdle: () => boolean,
): Promise<void> {
  if (thread.role === "coordinator") return;
  assertSafeSegment("threadId", thread.id);
  if (thread.role === "worker") assertSafeSegment("projectId", thread.projectId);
  const root = await realpath(dataDir);
  const paths =
    thread.role === "chat"
      ? [["chats", thread.id, "workspace"]]
      : [
          ["projects", thread.projectId, "workers", thread.id],
          ["workspaces", thread.projectId, thread.id],
        ];
  const results = await Promise.allSettled(
    paths.map(async (parts) => {
      try {
        let target = root;
        for (const part of parts) {
          target = join(target, part);
          if (!(await lstat(target)).isDirectory())
            throw new Error("Workspace must be a local directory, not a symbolic link");
        }
        const parent = join(root, ...parts.slice(0, -1));
        if ((await realpath(parent)) !== parent || (await realpath(target)) !== target)
          throw new Error("Unsafe workspace cleanup path");
        if (!isIdle()) throw new Error("Workspace still active");
        await rm(target, { recursive: true, force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

export async function runReadOnlyGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execGit(args, {
      cwd,
      env: createIsolatedGitEnv(),
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = stdout.trimEnd();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}
