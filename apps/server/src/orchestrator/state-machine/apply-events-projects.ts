import { CHAT_SCOPE, type DomainEvent, isHidden, type Thread } from "@anyprojects/contracts";
import type { EventDraft } from "./event-draft.js";
import { createEmptySharedContextState, pruneSpawnDedupKeys } from "./state-helpers.js";
export function applyProjectCreated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ProjectCreated" }>,
): void {
  const { project, repository, primaryThread } = event.payload;
  const prevThread = draft.threads[primaryThread.id];
  draft.mutProjects()[project.id] = project;
  if (repository) {
    draft.mutRepositories()[repository.id] = repository;
  }
  draft.mutThreads()[primaryThread.id] = primaryThread;
  draft.mutNextOrdinal()[primaryThread.id] = draft.nextOrdinalByThread[primaryThread.id] ?? 0;
  draft.mutSharedContext()[project.id] =
    draft.sharedContextByProject[project.id] ?? createEmptySharedContextState();
  draft.mutAutonomousTurns()[project.id] = draft.autonomousTurnsSinceUserByProject[project.id] ?? 0;
  draft.mutAutonomousPaused()[project.id] = draft.autonomousPausedByProject[project.id] ?? false;
  if (draft.idx) {
    if (repository) {
      draft.idx.repoIdsByProject.add(repository.projectId, repository.id);
      if (repository.isPrimary) {
        draft.idx.setPrimaryRepoIfAbsent(repository.projectId, repository.id);
      }
    }
    if (prevThread) {
      draft.removeThreadFromRoleIndexes(prevThread);
      if (prevThread.projectId !== primaryThread.projectId) {
        draft.idx.threadIdsByProject.delete(prevThread.projectId, primaryThread.id);
      }
    }
    draft.idx.threadIdsByProject.add(primaryThread.projectId, primaryThread.id);
    draft.addThreadToRoleIndexes(primaryThread);
    if (prevThread?.role === "coordinator" || primaryThread.role === "coordinator") {
      draft.syncPrimaryCoordinator(primaryThread.projectId);
      if (prevThread && prevThread.projectId !== primaryThread.projectId) {
        draft.syncPrimaryCoordinator(prevThread.projectId);
      }
    }
  }
}

export function applyRepositoryChange(
  draft: EventDraft,
  event: Extract<
    DomainEvent,
    {
      eventType:
        | "RepositoryAttached"
        | "RepositoryDetached"
        | "FolderSharedWriteChanged"
        | "PrimaryRepositoryChanged";
    }
  >,
): void {
  const { repository, primaryRepoId, resetCoordinatorIds } = event.payload;
  const nextRepos = draft.mutRepositories();
  if (event.eventType === "RepositoryDetached") {
    delete nextRepos[repository.id];
    draft.mutDetachedRepositories()[repository.id] = { ...repository, isPrimary: false };
    if (draft.idx) {
      draft.idx.repoIdsByProject.delete(repository.projectId, repository.id);
      draft.idx.detachedRepoIdsByProject.add(repository.projectId, repository.id);
    }
  } else {
    const prevDetached = draft.detachedRepositories[repository.id];
    if (prevDetached) {
      delete draft.mutDetachedRepositories()[repository.id];
      if (draft.idx) {
        draft.idx.detachedRepoIdsByProject.delete(prevDetached.projectId, repository.id);
      }
    }
    nextRepos[repository.id] = repository;
    if (draft.idx) {
      draft.idx.repoIdsByProject.add(repository.projectId, repository.id);
    }
  }
  if (draft.idx) {
    const projectRepoIds = draft.idx.getRepoIdsForProject(event.projectId);
    if (projectRepoIds) {
      for (const repoId of projectRepoIds) {
        const repo = nextRepos[repoId];
        if (repo && repo.isPrimary !== (repo.id === primaryRepoId)) {
          nextRepos[repo.id] = { ...repo, isPrimary: repo.id === primaryRepoId };
        }
      }
    }
    const nextPrimaryId =
      primaryRepoId && nextRepos[primaryRepoId]?.projectId === event.projectId
        ? primaryRepoId
        : null;
    draft.idx.setPrimaryRepo(event.projectId, nextPrimaryId);
  } else {
    for (const repoId in nextRepos) {
      const repo = nextRepos[repoId];
      if (
        repo &&
        repo.projectId === event.projectId &&
        repo.isPrimary !== (repo.id === primaryRepoId)
      ) {
        nextRepos[repo.id] = { ...repo, isPrimary: repo.id === primaryRepoId };
      }
    }
  }
  for (const id of resetCoordinatorIds) {
    const thread = draft.threads[id];
    if (thread) {
      draft.mutThreads()[id] = {
        ...thread,
        latestCheckpointRef: null,
        revision: thread.revision + 1,
        updatedAt: event.createdAt,
      };
    }
    if (id in draft.worktrees) {
      delete draft.mutWorktrees()[id];
    }
  }
}

export function applyLibraryItemChanged(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "LibraryItemChanged" }>,
): void {
  const { target, library, name } = event.payload;
  const hidden = isHidden(event.payload);
  if (target.kind === "project") {
    const project = draft.projects[event.projectId];
    if (!project) {
      return;
    }
    draft.mutProjects()[project.id] = { ...project, name, library, updatedAt: event.createdAt };
    if (hidden) {
      draft.pruneHistoryForProject(project.id);
      const prefix = `${project.id}::`;
      const nextDedup = pruneSpawnDedupKeys(draft.spawnDedupKeys, (key) => key.startsWith(prefix));
      if (nextDedup !== draft.spawnDedupKeys) {
        draft.spawnDedupKeys = nextDedup;
        draft.changed = true;
      }
    }
    return;
  }
  if (target.kind === "arena") {
    const arena = draft.arenas[target.arenaGroupId];
    if (arena)
      draft.mutArenas()[arena.id] = { ...arena, title: name, library, updatedAt: event.createdAt };
    return;
  }
  const thread = draft.threads[target.threadId];
  if (!thread) {
    return;
  }
  draft.mutThreads()[thread.id] = {
    ...thread,
    title: name,
    library,
    revision: thread.revision + 1,
    updatedAt: event.createdAt,
  };
  if (hidden) {
    draft.pruneHistoryForThread(thread.id);
    if (target.kind === "worker") {
      const nextDedup = pruneSpawnDedupKeys(
        draft.spawnDedupKeys,
        (_key, entry) => entry.workerThreadId === thread.id,
      );
      if (nextDedup !== draft.spawnDedupKeys) {
        draft.spawnDedupKeys = nextDedup;
        draft.changed = true;
      }
    }
  }
}

export function applyChatMoved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ChatMoved" }>,
): void {
  const { threadId, chatContextStart } = event.payload;
  const thread = draft.threads[threadId];
  if (!thread) {
    return;
  }
  draft.mutThreads()[threadId] = {
    ...thread,
    projectId: event.projectId,
    chatContextStart,
    revision: thread.revision + 1,
    updatedAt: event.createdAt,
  };
  if (draft.idx && thread.projectId !== event.projectId) {
    draft.idx.threadIdsByProject.delete(thread.projectId, threadId);
    draft.idx.threadIdsByProject.add(event.projectId, threadId);
    if (thread.role === "worker" && thread.status === "running") {
      draft.idx.runningStatusWorkersByProject.delete(thread.projectId, threadId);
      draft.idx.runningStatusWorkersByProject.add(event.projectId, threadId);
    } else if (thread.role === "coordinator") {
      draft.idx.coordinatorThreadIdsByProject.delete(thread.projectId, threadId);
      draft.idx.coordinatorThreadIdsByProject.add(event.projectId, threadId);
      draft.syncPrimaryCoordinator(thread.projectId);
      draft.syncPrimaryCoordinator(event.projectId);
    }
  }
  const movedMediaProjectId = event.projectId === CHAT_SCOPE ? null : event.projectId;
  for (const artifactId in draft.mediaArtifacts) {
    const artifact = draft.mediaArtifacts[artifactId];
    if (artifact && artifact.threadId === threadId && artifact.projectId !== movedMediaProjectId) {
      draft.mutMediaArtifacts()[artifactId] = { ...artifact, projectId: movedMediaProjectId };
    }
  }
}

export function applyMainChatMigrated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "MainChatMigrated" }>,
): void {
  const { threadId, coordinator, title } = event.payload;
  const old = draft.threads[threadId];
  if (!old) {
    return;
  }
  const wt = draft.worktrees[threadId];
  if (wt) {
    const nextWt = draft.mutWorktrees();
    nextWt[coordinator.id] = { ...wt, threadId: coordinator.id };
    delete nextWt[threadId];
  }
  let movedPendingInbox = false;
  for (const itemId in draft.inboxItems) {
    const item = draft.inboxItems[itemId];
    if (item && item.threadId === threadId) {
      draft.mutInboxItems()[itemId] = { ...item, threadId: coordinator.id };
      if (draft.idx && item.status === "pending") {
        draft.idx.pendingInboxByThread.delete(threadId, itemId);
        draft.idx.pendingInboxByThread.add(coordinator.id, itemId);
        movedPendingInbox = true;
      }
    }
  }
  if (draft.idx && movedPendingInbox) {
    draft.idx.pendingInboxByThread.canonicalizeKey(coordinator.id, draft.inboxItems);
  }
  for (const childId in draft.threads) {
    const child = draft.threads[childId];
    if (!child || child.parentThreadId !== threadId || child.role !== "worker") {
      continue;
    }
    draft.mutThreads()[child.id] =
      child.origin === "fork"
        ? { ...child, forkFromSeq: child.forkFromSeq ?? event.payload.historyThroughSeq }
        : { ...child, parentThreadId: coordinator.id };
  }
  for (const chipId in draft.btwChips) {
    const chip = draft.btwChips[chipId];
    if (chip && chip.threadId === threadId) {
      draft.mutBtwChips()[chipId] = { ...chip, threadId: coordinator.id };
    }
  }
  const prevCoordThread = draft.threads[coordinator.id];
  const nextThreads = draft.mutThreads();
  nextThreads[coordinator.id] = coordinator;
  const migratedOld: Thread = {
    ...old,
    role: "chat",
    repoId: null,
    chatContextStart: 0,
    title,
    latestCheckpointRef: null,
    latestCheckpointSummary: null,
    finishSummary: null,
    finishNextSteps: null,
    conflictThreadIds: [],
    revision: old.revision + 1,
  };
  nextThreads[threadId] = migratedOld;
  draft.mutNextOrdinal()[coordinator.id] = event.payload.nextChipOrdinal;
  if (draft.idx) {
    draft.removeThreadFromRoleIndexes(old);
    if (prevCoordThread && prevCoordThread.id !== threadId) {
      draft.removeThreadFromRoleIndexes(prevCoordThread);
      if (prevCoordThread.projectId !== coordinator.projectId) {
        draft.idx.threadIdsByProject.delete(prevCoordThread.projectId, prevCoordThread.id);
      }
    }
    if (coordinator.id !== threadId) {
      draft.idx.threadIdsByProject.add(coordinator.projectId, coordinator.id);
      draft.addThreadToRoleIndexes(coordinator);
    }
    draft.addThreadToRoleIndexes(migratedOld);
    draft.syncPrimaryCoordinator(old.projectId);
    if (coordinator.projectId !== old.projectId) {
      draft.syncPrimaryCoordinator(coordinator.projectId);
    }
    if (
      prevCoordThread &&
      prevCoordThread.projectId !== old.projectId &&
      prevCoordThread.projectId !== coordinator.projectId
    ) {
      draft.syncPrimaryCoordinator(prevCoordThread.projectId);
    }
  }
}

export function applyProjectSettingsUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ProjectSettingsUpdated" }>,
): void {
  const { project } = event.payload;
  draft.mutProjects()[project.id] = project;
}
