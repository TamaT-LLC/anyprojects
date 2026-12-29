import {
  type DomainEvent,
  projectContextCuration,
  type SharedContextDoc,
} from "@anyprojects/contracts";
import { getRepoVerificationSpec } from "../evidence.js";
import type { EventDraft } from "./event-draft.js";
import { createEmptySharedContextState } from "./state-helpers.js";
export function applyWorktreeCreated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorktreeCreated" }>,
): void {
  const { worktree } = event.payload;
  const existing = draft.worktrees[worktree.threadId];
  if (existing && existing.repoId !== worktree.repoId) {
    const candidatePrimary = draft.repositories[worktree.repoId]?.isPrimary ? 1 : 0;
    const existingPrimary = draft.repositories[existing.repoId]?.isPrimary ? 1 : 0;
    const preferCandidate =
      candidatePrimary !== existingPrimary
        ? candidatePrimary > existingPrimary
        : worktree.repoId < existing.repoId;
    if (!preferCandidate) {
      return;
    }
  }
  draft.mutWorktrees()[worktree.threadId] = worktree;
}

export function applyWorktreeRemoved(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorktreeRemoved" }>,
): void {
  const { threadId } = event.payload;
  if (!(threadId in draft.worktrees)) {
    return;
  }
  delete draft.mutWorktrees()[threadId];
}

export function applyConflictsUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "ConflictsUpdated" }>,
): void {
  const { threadId, conflicts: nextThreadConflicts } = event.payload;
  const existingThread = draft.threads[threadId];
  if (existingThread) {
    const conflictThreadIds = [...new Set(nextThreadConflicts.map((c) => c.conflictingThreadId))];
    draft.mutThreads()[threadId] = {
      ...existingThread,
      conflictThreadIds,
      conflictDetails: nextThreadConflicts,
      revision: existingThread.revision + 1,
      updatedAt: event.createdAt,
    };
  }
  draft.mutConflicts()[threadId] = nextThreadConflicts;
}

export function applyWorkRequestUpserted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorkRequestUpserted" }>,
): void {
  const { workRequest } = event.payload;
  draft.workRequests = { ...draft.workRequests, [workRequest.id]: workRequest };
  draft.changed = true;
}

export function applyCoordinatorPromptIntakeUpserted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "CoordinatorPromptIntakeUpserted" }>,
): void {
  const { intake } = event.payload;
  draft.promptIntakes = { ...draft.promptIntakes, [intake.userMessageId]: intake };
  draft.changed = true;
}

export function applyPullRequest(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "PullRequestMerged" | "PullRequestCreated" }>,
): void {
  const { pr } = event.payload;
  const existingList = draft.prs[pr.threadId] ?? [];
  const filtered = existingList.filter((item) => item.prUrl !== pr.prUrl);
  filtered.push(pr);
  draft.mutPrs()[pr.threadId] = filtered;
}

export function applyTaskUpserted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "TaskUpserted" }>,
): void {
  const { task } = event.payload;
  const prevTask = draft.tasks[task.id];
  draft.mutTasks()[task.id] = task;
  if (draft.idx) {
    if (
      prevTask &&
      prevTask.assignedThreadId !== null &&
      prevTask.assignedThreadId !== task.assignedThreadId
    ) {
      draft.idx.taskIdsByAssignedThread.delete(prevTask.assignedThreadId, task.id);
    }
    if (task.assignedThreadId !== null) {
      draft.idx.taskIdsByAssignedThread.add(task.assignedThreadId, task.id);
    }
  }
}

export function applyWorkerFinished(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorkerFinished" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  const shouldTrackPendingVerification =
    event.payload.status === "done" &&
    event.payload.turnId !== null &&
    getRepoVerificationSpec({ verificationSpecs: draft.verificationSpecs }, existing.repoId) !==
      undefined;
  draft.mutThreads()[existing.id] = {
    ...existing,
    finishSummary: event.payload.summary,
    finishNextSteps: event.payload.nextSteps,
    ...(shouldTrackPendingVerification ? { pendingVerificationTurnId: event.payload.turnId } : {}),
    revision: event.payload.revision,
    updatedAt: event.createdAt,
  };
}

export function applyWorkerCheckpointRecorded(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "WorkerCheckpointRecorded" }>,
): void {
  const existing = draft.threads[event.payload.threadId];
  if (!existing) {
    return;
  }
  draft.mutThreads()[existing.id] = {
    ...existing,
    latestCheckpointSummary: event.payload.summary,
    finishNextSteps: event.payload.nextSteps,
    revision: event.payload.revision,
    updatedAt: event.createdAt,
  };
}

export function applyContextCuration(
  draft: EventDraft,
  event: Extract<
    DomainEvent,
    {
      eventType:
        | "SharedContextCurationProposalUpserted"
        | "SharedContextCurated"
        | "SharedContextCurationReverted";
    }
  >,
): void {
  const prev = draft.sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
  draft.mutSharedContext()[event.projectId] = projectContextCuration(
    prev,
    event.payload.proposal,
    event.eventType === "SharedContextCurationProposalUpserted" ? undefined : event.payload,
  );
}

export function applySharedContextDocUpdated(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "SharedContextDocUpdated" }>,
): void {
  const { doc, overallVersion } = event.payload;
  const prev = draft.sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
  draft.mutSharedContext()[event.projectId] = {
    ...prev,
    docs: {
      ...prev.docs,
      [doc.docName]: doc,
    },
    lastRewriteVersion: overallVersion,
    overallVersion,
  };
}

export function applySharedContextEntryAppended(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "SharedContextEntryAppended" }>,
): void {
  const { entry, docVersion, overallVersion } = event.payload;
  const prev = draft.sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
  const existingDoc = prev.docs[entry.docName];
  const nextDoc: SharedContextDoc = {
    projectId: event.projectId,
    docName: entry.docName,
    version: docVersion,
    sections: existingDoc?.sections ?? [],
    updatedAt: event.createdAt,
  };
  draft.mutSharedContext()[event.projectId] = {
    ...prev,
    docs: {
      ...prev.docs,
      [entry.docName]: nextDoc,
    },
    entries: [...prev.entries, entry],
    overallVersion,
  };
}

export function applySharedContextProposalUpserted(
  draft: EventDraft,
  event: Extract<DomainEvent, { eventType: "SharedContextProposalUpserted" }>,
): void {
  const { proposal } = event.payload;
  const prev = draft.sharedContextByProject[event.projectId] ?? createEmptySharedContextState();
  const existingIdx = prev.proposals.findIndex((p) => p.id === proposal.id);
  const nextProposals =
    existingIdx >= 0
      ? prev.proposals.map((p, i) => (i === existingIdx ? proposal : p))
      : [...prev.proposals, proposal];
  draft.mutSharedContext()[event.projectId] = {
    ...prev,
    proposals: nextProposals,
  };
}
