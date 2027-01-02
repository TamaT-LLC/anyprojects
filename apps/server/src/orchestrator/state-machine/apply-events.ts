import type { DomainEvent, OutboxEffect } from "@anyprojects/contracts";
import {
  applyAutonomousLoopPaused,
  applyAutonomousLoopResumed,
  applyCoordinatorViolationRecorded,
  applyInboxBatchDelivered,
  applyInboxBatchRequeued,
  applyInboxItemEnqueued,
  applyReminderCancelled,
  applyReminderScheduled,
  applyReminderTriggered,
  applySubscriptionChange,
  applySubscriptionDeleted,
  applySubscriptionTriggered,
} from "./apply-events-inbox.js";
import {
  applyHtmlArtifactPresented,
  applyMediaArtifactsEvicted,
  applyMediaArtifactsRecorded,
  applyMessageCompleted,
  applyMessageInterrupted,
  applyMessageModelResolved,
  applyMessageStarted,
  applyToolCallCompleted,
  applyToolCallStarted,
  applyToolCallUpdated,
} from "./apply-events-messages-and-tools.js";
import {
  applyElicitationCancelled,
  applyElicitationDelivered,
  applyElicitationDeliveryFailed,
  applyElicitationExpired,
  applyElicitationRequested,
  applyElicitationResolved,
  applyPermissionCancelled,
  applyPermissionExpired,
  applyPermissionRequested,
  applyPermissionResolved,
  applyPrivilegedCommand,
} from "./apply-events-permissions.js";
import {
  applyChatMoved,
  applyLibraryItemChanged,
  applyMainChatMigrated,
  applyProjectCreated,
  applyProjectSettingsUpdated,
  applyRepositoryChange,
} from "./apply-events-projects.js";
import {
  applyArenaChange,
  applyBtwSpawned,
  applyEngineCircuitUpdated,
  applyFailover,
  applyRoutingOutcomeRecorded,
  applyWorkerRouted,
} from "./apply-events-routing.js";
import {
  applyThreadCreated,
  applyThreadEngineSwitched,
  applyThreadPermissionModeUpdated,
  applyThreadStatusChanged,
  applyTurnAttention,
  applyTurnCompleted,
  applyTurnDispatched,
  applyTurnFailed,
  applyTurnInterrupted,
  applyTurnRequested,
  applyTurnStreaming,
} from "./apply-events-threads-and-turns.js";
import {
  applyDecisionInvalidated,
  applyDecisionResolved,
  applyDecisionUpserted,
  applyExecutionPlan,
  applyExecutionPlanApproved,
  applyExecutionPlanNodeUpdated,
  applyIntegrationTrainUpdated,
  applyManualCheckpointCaptured,
  applyRepairTurnScheduled,
  applyRepositoryBaseAdvanced,
  applyRepositoryVerificationSpecUpdated,
  applyReviewVerdictRecorded,
  applyVerificationApprovalRequested,
  applyVerificationInterrupted,
  applyVerificationRun,
  applyVerificationStarted,
  applyWorkspaceVerificationRecorded,
} from "./apply-events-verification.js";
import {
  applyConflictsUpdated,
  applyContextCuration,
  applyCoordinatorPromptIntakeUpserted,
  applyPullRequest,
  applySharedContextDocUpdated,
  applySharedContextEntryAppended,
  applySharedContextProposalUpserted,
  applyTaskUpserted,
  applyWorkerCheckpointRecorded,
  applyWorkerFinished,
  applyWorkRequestUpserted,
  applyWorktreeCreated,
  applyWorktreeRemoved,
} from "./apply-events-work.js";
import { EventDraft } from "./event-draft.js";
import { retainedCheckpointRef, retainedCheckpointRefs } from "./state-index.js";
import type { DecisionResult, OrchestratorState } from "./types.js";

/**
 * Pure batch state reducer applying a sequence of DomainEvents to an immutable OrchestratorState
 * using single-clone-per-slice copy-on-write and O(1) incremental index maintenance.
 */
export function applyEventsToState(
  state: OrchestratorState,
  events: readonly DomainEvent[],
): OrchestratorState {
  if (events.length === 0) {
    return state;
  }
  const draft = new EventDraft(state);
  let pruneCheckpoints = false;
  let paths: Record<string, OrchestratorState["checkpointPathsByRef"][string]> | undefined;
  for (const event of events) {
    if (
      event.eventType === "ProjectClosed" ||
      event.eventType === "ProjectGroupAssigned" ||
      (event.eventType === "LibraryItemChanged" &&
        event.payload.target.kind === "project" &&
        event.payload.library.status !== "active")
    ) {
      const entry = draft.groupLedger?.[event.projectId];
      if (entry?.closeGroupId) {
        const { closeGroupId, ...rest } = entry;
        draft.groupLedger = { ...draft.groupLedger, [event.projectId]: rest };
      }
    }
    switch (event.eventType) {
      case "RepoGroupCreated":
      case "RepoGroupUpdated": {
        const { group, repositories } = event.payload;
        draft.repoGroups = { ...draft.repoGroups, [group.id]: group };
        const next = { ...draft.repoGroupRepositories };
        for (const r of Object.values(next))
          if (r.repoGroupId === group.id && !repositories.some((x) => x.id === r.id)) {
            delete next[r.id];
            for (const p of Object.values(draft.repositories))
              if (p.groupRepoId === r.id)
                draft.mutRepositories()[p.id] = { ...p, groupRepoId: null };
            for (const p of Object.values(draft.detachedRepositories))
              if (p.groupRepoId === r.id)
                draft.mutDetachedRepositories()[p.id] = { ...p, groupRepoId: null };
          }
        for (const r of repositories) next[r.id] = r;
        draft.repoGroupRepositories = next;
        draft.changed = true;
        break;
      }
      case "GroupProjectCloseProposed": {
        const { projectId, repoGroupId } = event.payload;
        draft.groupLedger = {
          ...draft.groupLedger,
          [projectId]: { ...draft.groupLedger?.[projectId], closeGroupId: repoGroupId },
        };
        draft.changed = true;
        break;
      }
      case "RepoGroupDispatchAccepted": {
        const { receipt } = event.payload;
        draft.groupDispatchReceipts = {
          ...draft.groupDispatchReceipts,
          [receipt.dispatchId]: receipt,
        };
        draft.changed = true;
        break;
      }
      case "RepoGroupContextUpdated": {
        const { doc, entries } = event.payload;
        draft.repoGroupContextDocs = {
          ...draft.repoGroupContextDocs,
          [`${doc.repoGroupId}:${doc.docName}`]: doc,
        };
        if (entries.length)
          draft.repoGroupContextEntries = {
            ...draft.repoGroupContextEntries,
            ...Object.fromEntries(entries.map((e) => [e.id, e])),
          };
        draft.changed = true;
        break;
      }
      case "ProjectIntakeSettled":
      case "ProjectIntakeReleased":
      case "ProjectIntakeReservationCancelled": {
        const key = JSON.stringify([event.projectId, event.payload.dispatchId]);
        const item = draft.projectIntakeReceipts[key];
        if (!item || item.id !== event.payload.intakeId) throw new Error("UNKNOWN_INTAKE");
        if (event.eventType === "ProjectIntakeSettled") {
          if (item.settledOutcome) break;
          const { settledOutcome, settledAt } = event.payload;
          draft.projectIntakeReceipts = {
            ...draft.projectIntakeReceipts,
            [key]: { ...item, settledOutcome, settledAt },
          };
        } else {
          if (item.holdStatus !== "held") break;
          draft.projectIntakeReceipts = {
            ...draft.projectIntakeReceipts,
            [key]: {
              ...item,
              holdStatus: event.eventType === "ProjectIntakeReleased" ? "released" : "cancelled",
            },
          };
        }
        draft.changed = true;
        break;
      }
      case "ProjectIntakeEnqueued": {
        const { bodyText, ...intake } = event.payload.intake;
        const key = JSON.stringify([intake.projectId, intake.dispatchId]);
        draft.projectIntakeReceipts = { ...draft.projectIntakeReceipts, [key]: intake };
        draft.idx?.intakeKeysByProject.add(intake.projectId, key);
        draft.changed = true;
        break;
      }
      case "ProjectGroupAssigned": {
        const { project, repositories } = event.payload;
        draft.mutProjects()[project.id] = project;
        for (const r of repositories) draft.mutRepositories()[r.id] = r;
        for (const r of Object.values(draft.detachedRepositories))
          if (r.projectId === project.id && r.groupRepoId)
            draft.mutDetachedRepositories()[r.id] = { ...r, groupRepoId: null };
        break;
      }
      case "ProjectClosed":
        pruneCheckpoints = true;
        draft.mutProjects()[event.projectId] = event.payload.project;
        break;
      case "ProjectCreated":
        applyProjectCreated(draft, event);
        break;
      case "RepositoryAttached":
      case "RepositoryDetached":
      case "FolderSharedWriteChanged":
      case "PrimaryRepositoryChanged":
        applyRepositoryChange(draft, event);
        break;
      case "LibraryItemChanged":
        pruneCheckpoints ||= event.payload.library.status !== "active";
        if (event.payload.target.kind === "project" && event.payload.operation === "rename")
          draft.groupLedger = {
            ...draft.groupLedger,
            [event.projectId]: {
              ...draft.groupLedger?.[event.projectId],
              confirmedTitle: event.payload.name,
            },
          };
        applyLibraryItemChanged(draft, event);
        break;
      case "ChatLeft":
        // 旧購読先のカーソルを進める。所属の確定は同一コミットの ChatMoved で行う。
        break;
      case "ChatMoved":
        applyChatMoved(draft, event);
        break;
      case "MainChatMigrated":
        applyMainChatMigrated(draft, event);
        break;
      case "ThreadCreated":
        applyThreadCreated(draft, event);
        break;
      case "ThreadNextPromptChanged":
      case "ThreadStartupChanged": {
        const thread = draft.threads[event.payload.threadId];
        if (thread)
          draft.mutThreads()[thread.id] = {
            ...thread,
            ...(event.eventType === "ThreadNextPromptChanged"
              ? { queuedPrompt: event.payload.queuedPrompt }
              : { startup: event.payload.startup }),
            revision: thread.revision + 1,
            updatedAt: event.createdAt,
          };
        break;
      }
      case "ThreadPermissionModeUpdated":
        applyThreadPermissionModeUpdated(draft, event);
        break;
      case "ThreadEngineSwitched":
        applyThreadEngineSwitched(draft, event);
        break;
      case "ThreadStatusChanged":
        pruneCheckpoints ||= event.payload.status === "archived";
        applyThreadStatusChanged(draft, event);
        break;
      case "TurnRequested": {
        const previous = draft.autonomousTurnsSinceUserByProject[event.projectId] ?? 0;
        applyTurnRequested(draft, event);
        if (event.payload.intakeDelivery) draft.mutAutonomousTurns()[event.projectId] = previous;
        break;
      }
      case "TurnDispatched":
        applyTurnDispatched(draft, event);
        break;
      case "TurnStreaming":
        applyTurnStreaming(draft, event);
        break;
      case "TurnUsageRecorded":
      case "TurnDispositionDeclared":
      case "BackgroundTurnFeedbackRecorded":
        applyTurnAttention(draft, event);
        break;
      case "TurnCompleted":
      case "TurnFailed": {
        const { threadId, endCheckpointRef } = event.payload;
        const previous = draft.threads[threadId]?.latestCheckpointRef;
        if (endCheckpointRef && previous && (paths ?? state.checkpointPathsByRef)[previous])
          pruneCheckpoints = true;
        if (event.eventType === "TurnFailed") {
          applyTurnFailed(draft, event);
          break;
        }
        applyTurnCompleted(draft, event);
        if (
          event.payload.checkpointPaths &&
          endCheckpointRef &&
          retainedCheckpointRef(draft, draft.threads[threadId]) === endCheckpointRef
        ) {
          paths ??= { ...state.checkpointPathsByRef };
          paths[endCheckpointRef] = {
            paths: event.payload.checkpointPaths,
            ...(event.payload.checkpointDiffUnreadable ? { unreadable: true } : {}),
          };
        }
        break;
      }
      case "TurnInterrupted":
        applyTurnInterrupted(draft, event);
        break;
      case "MessageStarted":
        applyMessageStarted(draft, event);
        break;
      case "MessageModelResolved":
        applyMessageModelResolved(draft, event);
        break;
      case "MessageCompleted": {
        applyMessageCompleted(draft, event);
        const item = draft.messages[event.payload.messageId];
        if (item?.role === "assistant" && draft.threads[item.threadId]?.role === "coordinator")
          draft.idx?.assistantRepliesByTurn.add(item.turnId, item.id);
        break;
      }
      case "MessageInterrupted":
        applyMessageInterrupted(draft, event);
        break;
      case "HtmlArtifactPresented":
        applyHtmlArtifactPresented(draft, event);
        break;
      case "ToolCallStarted":
        applyToolCallStarted(draft, event);
        break;
      case "ToolCallUpdated":
        applyToolCallUpdated(draft, event);
        break;
      case "ToolCallCompleted":
        applyToolCallCompleted(draft, event);
        break;
      case "PrivilegedCommandRequested":
      case "PrivilegedCommandResolved":
      case "PrivilegedCommandStarted":
      case "PrivilegedCommandFinished":
      case "PrivilegedCommandCancelled":
      case "PrivilegedCommandExpired":
      case "PrivilegedCommandInterrupted":
        applyPrivilegedCommand(draft, event);
        break;
      case "PermissionRequested":
        applyPermissionRequested(draft, event);
        break;
      case "PermissionResolved":
        applyPermissionResolved(draft, event);
        break;
      case "PermissionCancelled":
        applyPermissionCancelled(draft, event);
        break;
      case "PermissionExpired":
        applyPermissionExpired(draft, event);
        break;
      case "ElicitationRequested":
        applyElicitationRequested(draft, event);
        break;
      case "ElicitationResolved":
        applyElicitationResolved(draft, event);
        break;
      case "ElicitationDelivered":
        applyElicitationDelivered(draft, event);
        break;
      case "ElicitationDeliveryFailed":
        applyElicitationDeliveryFailed(draft, event);
        break;
      case "ElicitationCancelled":
        applyElicitationCancelled(draft, event);
        break;
      case "ElicitationExpired":
        applyElicitationExpired(draft, event);
        break;
      case "WorktreeCreated":
        applyWorktreeCreated(draft, event);
        break;
      case "WorktreeRemoved":
        applyWorktreeRemoved(draft, event);
        break;
      case "ConflictsUpdated":
        applyConflictsUpdated(draft, event);
        break;
      case "WorkRequestUpserted":
        applyWorkRequestUpserted(draft, event);
        break;
      case "CoordinatorPromptIntakeUpserted":
        applyCoordinatorPromptIntakeUpserted(draft, event);
        break;
      case "PullRequestMerged":
      case "PullRequestCreated": {
        applyPullRequest(draft, event);
        if (event.eventType === "PullRequestMerged" && event.payload.landing) {
          const { key, headOid } = event.payload.landing;
          draft.landedCheckpoints = { ...draft.landedCheckpoints, [key]: headOid };
        }
        break;
      }
      case "TaskUpserted":
        applyTaskUpserted(draft, event);
        break;
      case "WorkerFinished":
        applyWorkerFinished(draft, event);
        break;
      case "WorkerCheckpointRecorded":
        applyWorkerCheckpointRecorded(draft, event);
        break;
      case "SharedContextCurationProposalUpserted":
      case "SharedContextCurated":
      case "SharedContextCurationReverted":
        applyContextCuration(draft, event);
        break;
      case "SharedContextDocUpdated":
        applySharedContextDocUpdated(draft, event);
        break;
      case "SharedContextEntryAppended":
        applySharedContextEntryAppended(draft, event);
        break;
      case "SharedContextProposalUpserted":
        applySharedContextProposalUpserted(draft, event);
        break;
      case "InboxItemEnqueued":
        applyInboxItemEnqueued(draft, event);
        break;
      case "InboxBatchDelivered":
        applyInboxBatchDelivered(draft, event);
        if (event.payload.itemIds.some((id) => draft.inboxItems[id]?.kind === "user_message")) {
          const ids = new Set(event.payload.itemIds);
          const receipts = { ...draft.projectIntakeReceipts };
          for (const [key, item] of Object.entries(receipts))
            if (ids.has(item.id))
              receipts[key] = { ...item, deliveredTurnId: event.payload.turnId };
          draft.projectIntakeReceipts = receipts;
        }
        break;
      case "InboxBatchRequeued":
        applyInboxBatchRequeued(draft, event);
        break;
      case "AutonomousLoopPaused":
        applyAutonomousLoopPaused(draft, event);
        break;
      case "AutonomousLoopResumed":
        applyAutonomousLoopResumed(draft, event);
        break;
      case "CoordinatorViolationRecorded":
        applyCoordinatorViolationRecorded(draft, event);
        break;
      case "ProjectSettingsUpdated":
        applyProjectSettingsUpdated(draft, event);
        break;
      case "SubscriptionCreated":
      case "SubscriptionUpdated":
        applySubscriptionChange(draft, event);
        break;
      case "SubscriptionDeleted":
        applySubscriptionDeleted(draft, event);
        break;
      case "SubscriptionTriggered":
        applySubscriptionTriggered(draft, event);
        break;
      case "WorkerRouted":
        applyWorkerRouted(draft, event);
        break;
      case "BtwSpawned":
        applyBtwSpawned(draft, event);
        break;
      case "ArenaStarted":
      case "ArenaUpdated":
      case "ArenaWinnerAdopted":
      case "ArenaDiscarded":
        applyArenaChange(draft, event);
        break;
      case "ReminderScheduled":
        applyReminderScheduled(draft, event);
        break;
      case "ReminderCancelled":
        applyReminderCancelled(draft, event);
        break;
      case "ReminderTriggered":
        applyReminderTriggered(draft, event);
        break;
      case "EngineCircuitUpdated":
        applyEngineCircuitUpdated(draft, event);
        break;
      case "FailoverSuggested":
      case "FailoverResolved":
        applyFailover(draft, event);
        break;
      case "RepositoryVerificationSpecUpdated":
        applyRepositoryVerificationSpecUpdated(draft, event);
        break;
      case "RepositoryBaseAdvanced":
        applyRepositoryBaseAdvanced(draft, event);
        if (event.payload.landedCheckpoints?.length) {
          const landed = { ...draft.landedCheckpoints };
          for (const key of event.payload.landedCheckpoints)
            landed[key] = event.payload.currentBaseSha;
          draft.landedCheckpoints = landed;
        }
        break;
      case "ManualCheckpointCaptured":
        pruneCheckpoints = true;
        applyManualCheckpointCaptured(draft, event);
        break;
      case "VerificationQueued":
      case "VerificationRecorded":
        applyVerificationRun(draft, event);
        break;
      case "VerificationStarted":
        applyVerificationStarted(draft, event);
        break;
      case "VerificationApprovalRequested":
        applyVerificationApprovalRequested(draft, event);
        break;
      case "VerificationInterrupted":
        applyVerificationInterrupted(draft, event);
        break;
      case "ReviewVerdictRecorded":
        applyReviewVerdictRecorded(draft, event);
        break;
      case "RepairTurnScheduled":
        applyRepairTurnScheduled(draft, event);
        break;
      case "RepairLoopHalted":
        break;
      case "DecisionUpserted":
        applyDecisionUpserted(draft, event);
        break;
      case "DecisionResolved":
        applyDecisionResolved(draft, event);
        break;
      case "DecisionInvalidated":
        applyDecisionInvalidated(draft, event);
        break;
      case "ExecutionPlanSubmitted":
      case "ExecutionPlanPatched":
        applyExecutionPlan(draft, event);
        break;
      case "ExecutionPlanApproved":
        applyExecutionPlanApproved(draft, event);
        break;
      case "ExecutionPlanNodeUpdated":
        applyExecutionPlanNodeUpdated(draft, event);
        break;
      case "RoutingOutcomeRecorded":
        applyRoutingOutcomeRecorded(draft, event);
        break;
      case "IntegrationTrainUpdated":
        applyIntegrationTrainUpdated(draft, event);
        break;
      case "WorkspaceVerificationRecorded":
        applyWorkspaceVerificationRecorded(draft, event);
        break;
      case "MediaArtifactsRecorded":
        applyMediaArtifactsRecorded(draft, event);
        break;
      case "MediaArtifactsEvicted":
        applyMediaArtifactsEvicted(draft, event);
        break;
      default: {
        const exhaustive: never = event;
        throw new Error(`Unhandled domain event in applyEventsToState: ${String(exhaustive)}`);
      }
    }
  }
  // バッチ完了時に全利用者を確認し、親と複数の子が共有する参照を途中で捨てない。
  if (pruneCheckpoints) {
    let active: Set<string> | undefined;
    for (const ref in paths ?? state.checkpointPathsByRef) {
      active ??= retainedCheckpointRefs(draft);
      if (!active.has(ref)) {
        paths ??= { ...state.checkpointPathsByRef };
        delete paths[ref];
      }
    }
  }
  if (paths) draft.checkpointPathsByRef = paths;
  return draft.finish();
}

/**
 * Pure state reducer applying a single DomainEvent to an immutable OrchestratorState.
 */
export function applyEventToState(state: OrchestratorState, event: DomainEvent): OrchestratorState {
  return applyEventsToState(state, [event]);
}

export function finalizeDecision(
  state: OrchestratorState,
  events: readonly DomainEvent[],
  outboxEffects: readonly OutboxEffect[],
): DecisionResult {
  return { events, outboxEffects, nextState: applyEventsToState(state, events) };
}
