import { computeLiveWorkspaceManifest } from "../../git/workspace-manifest.js";
import { isCurrentLocalFolder } from "../../git/worktree.js";
import { CHAT_SCOPE, isHidden } from "./contracts.js";
import { existsSync } from "./filesystem.js";
import type { SessionRuntime } from "./runtime.js";
import { ensureWorkspace } from "./workspace.js";

export async function refreshLiveWorkspaceManifest(
  runtime: SessionRuntime,
  threadId: string,
  workspaceDir: string,
): Promise<string | null> {
  try {
    const live = await computeLiveWorkspaceManifest(workspaceDir, runtime.dataDir);
    runtime.events.updateLiveManifestSha256(threadId, live.manifestSha256);
    return live.manifestSha256;
  } catch {
    runtime.events.updateLiveManifestSha256(threadId, "");
    return null;
  }
}

export async function refreshNonGitManifestsForProject(
  runtime: SessionRuntime,
  projectId: string,
): Promise<void> {
  if (runtime.shuttingDown) {
    return;
  }
  const state = runtime.commandQueue.getState();
  const seenThreadIds = new Set<string>();
  for (const run of Object.values(state.workspaceVerificationRuns)) {
    if (projectId && run.projectId !== projectId) {
      continue;
    }
    if (seenThreadIds.has(run.threadId)) {
      continue;
    }
    seenThreadIds.add(run.threadId);
    const thread = state.threads[run.threadId];
    if (
      !thread ||
      thread.status === "archived" ||
      isHidden(thread) ||
      (thread.projectId !== CHAT_SCOPE && isHidden(state.projects[thread.projectId]))
    ) {
      runtime.liveManifestSha256ByThread.delete(run.threadId);
      continue;
    }
    const folder = thread.repoId ? state.repositories[thread.repoId] : undefined;
    if (thread.repoId !== null && folder?.kind !== "folder") {
      continue;
    }
    if (folder && !isCurrentLocalFolder(folder)) {
      runtime.events.updateLiveManifestSha256(thread.id, "");
      continue;
    }
    const worktree = runtime.mainDb.getThreadWorktree(thread.id);
    const workspaceDir =
      folder?.rootPath ?? worktree?.worktreePath ?? runtime.sessions.get(thread.id)?.cwd;
    if (workspaceDir && existsSync(workspaceDir)) {
      await refreshLiveWorkspaceManifest(runtime, thread.id, workspaceDir);
    } else {
      const ensured = await ensureWorkspace(runtime.dataDir, thread).catch(() => null);
      if (ensured && existsSync(ensured)) {
        await refreshLiveWorkspaceManifest(runtime, thread.id, ensured);
      }
    }
  }
}
