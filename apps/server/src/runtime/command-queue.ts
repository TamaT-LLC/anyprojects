import { dirname } from "node:path";
import type {
  ArenaGroup,
  ClientCommandPayload,
  Command,
  CoordinatorInboxItem,
  CreateProjectCommand,
  DomainEvent,
  Elicitation,
  OutboxEffect,
  ProjectionOp,
  ProjectRepository,
  TaskItem,
  Thread,
  Turn,
} from "@anyprojects/contracts";
import { CHAT_SCOPE, isHidden, isPermissionMode } from "@anyprojects/contracts";
import { ulid } from "ulid";
import { AttachmentStore } from "../attachments.js";
import { migrateChatThreads } from "../db/chat-migration.js";
import type { EventSink, EventSinkCommitResult } from "../db/event-sink.js";
import type { MainDb } from "../db/main-db.js";
import { normalizeBranchName } from "../git/worktree.js";
import {
  decide,
  hasThreadStartedExecution,
  isTurnActive,
  OrchestratorError,
  type OrchestratorState,
  selectGitRepository,
  selectRepository,
  threadRepository,
} from "../orchestrator/state-machine.js";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export type CommandSource = "external" | "runtime" | "recovery" | "shutdown";

export interface EnqueueCommandInput {
  readonly commandId?: string;
  readonly command: Command;
  readonly source: CommandSource;
  readonly beforeCommitHook?: (
    nextState: OrchestratorState,
    events: readonly DomainEvent[],
  ) => void;
}

export interface ExecutedCommandResult {
  readonly commandId: string;
  readonly command: Command;
  readonly source: CommandSource;
  readonly duplicate: boolean;
  readonly prevSeq: number;
  readonly seq: number;
  readonly events: readonly DomainEvent[];
  readonly outboxEffects: readonly OutboxEffect[];
  readonly ops: readonly ProjectionOp[];
  readonly previousThreads?: OrchestratorState["threads"];
  readonly state: OrchestratorState;
}

export type CommandCommittedListener = (result: ExecutedCommandResult) => void;

export class CommandQueueError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CommandQueueError";
    this.code = code;
  }
}

export type InflightMessagesProvider = (
  turnId: string,
) => readonly { readonly messageId: string; readonly text: string }[];

export type CheckpointAtSeqResolver = (
  projectId: string,
  threadId: string,
  maxSeq: number,
  repoId?: string,
) => string | null;

type ReservableCommandType = "FinalizeArenaAdoption" | "DiscardArena";

function getReservedCommandTargetKey(command: Command): string | null {
  switch (command.type) {
    case "FinalizeArenaAdoption": {
      const strategy =
        command.strategy ??
        (typeof command.prUrl === "string" && command.prUrl.length > 0 ? "pr" : "merge");
      return `${command.projectId}:${command.arenaGroupId}:${command.winnerThreadId}:${strategy}`;
    }
    case "DiscardArena":
      return `${command.projectId}:${command.arenaGroupId}`;
    case "CommitElicitationResolution":
      return `${command.projectId}:${command.elicitationId}:${command.action}`;
    default:
      return null;
  }
}

function doesReceiptMatchReservedCommand(
  command: Command,
  receipt: { readonly commandType: string; readonly targetKey: string | null },
  state: OrchestratorState,
): boolean {
  const expectedTargetKey = getReservedCommandTargetKey(command);
  if (command.type === "FinalizeArenaAdoption") {
    const arena = state.arenas[command.arenaGroupId];
    return (
      receipt.commandType === "FinalizeArenaAdoption" &&
      receipt.targetKey === expectedTargetKey &&
      arena !== undefined &&
      arena.projectId === command.projectId &&
      arena.status === "adopted" &&
      arena.winnerThreadId === command.winnerThreadId
    );
  }
  if (command.type === "DiscardArena") {
    const arena = state.arenas[command.arenaGroupId];
    return (
      receipt.commandType === "DiscardArena" &&
      receipt.targetKey === expectedTargetKey &&
      arena !== undefined &&
      arena.projectId === command.projectId &&
      arena.status === "discarded"
    );
  }
  if (command.type === "CommitElicitationResolution") {
    return (
      receipt.commandType === "CommitElicitationResolution" &&
      receipt.targetKey === expectedTargetKey
    );
  }
  if (
    receipt.commandType === "FinalizeArenaAdoption" ||
    receipt.commandType === "DiscardArena" ||
    receipt.commandType === "CommitElicitationResolution"
  ) {
    return false;
  }
  return receipt.commandType === command.type;
}

export interface CommandQueueOptions {
  readonly mainDb: MainDb;
  readonly eventSink: EventSink;
  readonly now?: () => number;
  readonly nextId?: () => string;
  readonly getInflightMessagesForTurn?: InflightMessagesProvider;
}

/** 比較先だけを接続確認し、元の履歴は同じリポジトリで比較するときだけ引き継ぐ。 */
export function resolveArenaTarget(
  state: OrchestratorState,
  payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
) {
  const source = state.threads[payload.sourceThreadId];
  if (!source || source.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Source thread ${payload.sourceThreadId} not found in project ${payload.projectId}`,
    );
  }
  if (source.role === "chat")
    throw new OrchestratorError(
      "INVALID_STATE",
      "Open a comparison from the coordinator or a worker",
    );
  const repo = selectGitRepository(
    state,
    payload.projectId,
    payload.repoId === undefined ? source.repoId : payload.repoId,
  );
  if (!repo)
    throw new OrchestratorError("INVALID_STATE", "Connect a repository to compare Git changes");
  const sameRepo = source.repoId === undefined ? repo.isPrimary : source.repoId === repo.id;
  if (payload.fromSeq !== undefined && !sameRepo) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "Historical comparisons must use the source repository",
    );
  }
  const worktree = state.worktrees[source.id];
  const sourceCommit = sameRepo
    ? (source.latestCheckpointRef ?? (worktree?.repoId === repo.id ? worktree.baseCommit : ""))
    : "";
  return { repo, sourceCommit };
}

function isTurnNewer(candidate: Turn, current: Turn): boolean {
  if (
    candidate.ordinal !== undefined &&
    current.ordinal !== undefined &&
    candidate.ordinal !== current.ordinal
  ) {
    return candidate.ordinal > current.ordinal;
  }
  if (candidate.ordinal !== undefined && current.ordinal === undefined) {
    return true;
  }
  if (candidate.ordinal === undefined && current.ordinal !== undefined) {
    return false;
  }
  if (candidate.startedAt !== current.startedAt) {
    return candidate.startedAt > current.startedAt;
  }
  return candidate.id.localeCompare(current.id) > 0;
}

/**
 * Normalizes a UI/RPC ClientCommandPayload into a canonical server Command.
 */
export function normalizeClientCommand(
  payload: ClientCommandPayload,
  state: OrchestratorState,
  nextId: () => string,
  getInflightMessagesForTurn?: InflightMessagesProvider,
  resolveCheckpointAtSeq?: CheckpointAtSeqResolver,
  options?: {
    readonly skipHistoricalValidation?: boolean;
    readonly checkoutIdentity?: string | undefined;
    readonly additionalRepositories?: NonNullable<CreateProjectCommand["additionalRepositories"]>;
    readonly findActiveTurnForThread?: (threadId: string) => Turn | undefined;
  },
): Command {
  switch (payload?.type) {
    case "StartChat": {
      const projectId = payload.projectId ?? CHAT_SCOPE;
      return {
        type: "StartChat",
        projectId,
        threadId: payload.threadId,
        userMessageId: payload.userMessageId,
        turnId: payload.turnId ?? nextId(),
        engine: payload.engine ?? state.projects[projectId]?.defaultCoordinatorEngine ?? "claude",
        ...(payload.attachments ? { attachments: payload.attachments } : {}),
        text: payload.text,
        ...(payload.model ? { model: payload.model } : {}),
        ...(payload.effort ? { effort: payload.effort } : {}),
      };
    }
    case "MoveChat":
    case "TrashPastArenas":
    case "TrashArchivedWorkers":
    case "ManageLibraryItem":
      return payload;
    case "CreateProject": {
      return {
        type: "CreateProject",
        ...(options?.additionalRepositories?.length
          ? { additionalRepositories: options.additionalRepositories }
          : {}),
        projectId: payload.projectId ?? nextId(),
        ...(payload.rootPath?.trim()
          ? {
              repoId: payload.repoId ?? nextId(),
              rootPath: payload.rootPath,
              ...(options?.checkoutIdentity ? { checkoutIdentity: options.checkoutIdentity } : {}),
            }
          : {}),
        primaryThreadId: payload.primaryThreadId ?? nextId(),
        name: payload.name,
        defaultBaseBranch: payload.defaultBaseBranch?.trim() || "main",
        defaultCoordinatorEngine: payload.defaultCoordinatorEngine ?? "claude",
        defaultWorkerEngine: payload.defaultWorkerEngine ?? "codex",
      };
    }

    case "AttachRepository":
      return {
        type: "AttachRepository",
        kind: payload.kind ?? "git",
        projectId: payload.projectId,
        repoId: payload.repoId ?? nextId(),
        rootPath: payload.rootPath,
        ...(options?.checkoutIdentity ? { checkoutIdentity: options.checkoutIdentity } : {}),
        defaultBaseBranch:
          payload.kind === "reference" ? "" : payload.defaultBaseBranch?.trim() || "main",
      };
    case "DetachRepository":
    case "SetPrimaryRepository":
      return { type: payload.type, projectId: payload.projectId, repoId: payload.repoId };
    case "CreateThread": {
      if (payload.role === "coordinator") {
        throw new OrchestratorError(
          "INVALID_STATE",
          payload.repoId === undefined
            ? "Each project already has a Coordinator"
            : "Coordinator threads always use the primary repository",
        );
      }
      if (payload.role !== undefined && payload.role !== "worker") {
        throw new OrchestratorError("INVALID_STATE", "Use StartChat to create a conversation");
      }
      const project = state.projects[payload.projectId];
      const defaultEngine = project?.defaultWorkerEngine ?? "claude";
      return {
        type: "CreateThread",
        ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
        projectId: payload.projectId,
        threadId: payload.threadId ?? nextId(),
        role: payload.role ?? "worker",
        origin: payload.origin ?? "spawned",
        title: payload.title,
        preferredEngine: payload.preferredEngine ?? defaultEngine,
        ...(payload.model !== undefined ? { preferredModel: payload.model } : {}),
        ...(payload.effort !== undefined ? { preferredEffort: payload.effort } : {}),
        ...(payload.createWorktree !== undefined ? { createWorktree: payload.createWorktree } : {}),
        ...(payload.baseBranch !== undefined ? { baseBranch: payload.baseBranch } : {}),
      };
    }

    case "SendPrompt": {
      return {
        type: "SendPrompt",
        projectId: payload.projectId,
        threadId: payload.threadId,
        turnId: payload.turnId ?? nextId(),
        userMessageId: payload.userMessageId,
        ...(payload.attachments ? { attachments: payload.attachments } : {}),
        text: payload.text,
      };
    }

    case "ResolvePermission": {
      return {
        type: "ResolvePermission",
        projectId: payload.projectId,
        permissionId: payload.permissionId,
        decision: payload.decision,
      };
    }

    case "CancelTurn": {
      let turnId = payload.turnId;
      if (!turnId) {
        const activeTurn = options?.findActiveTurnForThread
          ? options.findActiveTurnForThread(payload.threadId)
          : Object.values(state.turns).find(
              (t) => t.threadId === payload.threadId && isTurnActive(t.status),
            );
        if (!activeTurn) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `No active turn found on thread ${payload.threadId} to cancel`,
          );
        }
        turnId = activeTurn.id;
      }
      const inflightMessages = getInflightMessagesForTurn?.(turnId);
      return {
        type: "CancelTurn",
        projectId: payload.projectId,
        threadId: payload.threadId,
        turnId,
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
        ...(inflightMessages && inflightMessages.length > 0 ? { inflightMessages } : {}),
      };
    }

    case "SwitchEngine": {
      return {
        type: "SwitchEngine",
        projectId: payload.projectId,
        threadId: payload.threadId,
        engine: payload.engine,
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
      };
    }

    case "CreatePullRequest": {
      throw new OrchestratorError(
        "INVALID_STATE",
        "CreatePullRequest must be dispatched through the async PR handler",
      );
    }

    case "UpdateGoalDocument": {
      return {
        type: "UpdateGoalDocument",
        projectId: payload.projectId,
        sections: payload.sections,
        ...(payload.expectedVersion !== undefined
          ? { expectedVersion: payload.expectedVersion }
          : {}),
      };
    }

    case "AppendContextEntry": {
      return {
        type: "AppendContextEntry",
        projectId: payload.projectId,
        entryId: payload.entryId ?? nextId(),
        docName: payload.docName,
        authorRole: "user",
        sourceThreadId: payload.sourceThreadId ?? null,
        title: payload.title,
        body: payload.body,
      };
    }

    case "ReplaceContextSection": {
      return {
        type: "ReplaceContextSection",
        projectId: payload.projectId,
        docName: payload.docName,
        sectionId: payload.sectionId,
        heading: payload.heading,
        body: payload.body,
        expectedVersion: payload.expectedVersion,
        actorRole: "user",
      };
    }

    case "ReviewContextCuration":
    case "RevertContextCuration":
      return payload;
    case "ReviewContextProposal": {
      return {
        type: "ReviewContextProposal",
        projectId: payload.projectId,
        proposalId: payload.proposalId,
        decision: payload.decision,
        reviewerRole: "user",
      };
    }

    case "UpdateTaskStatus": {
      return {
        type: "UpdateTaskStatus",
        projectId: payload.projectId,
        taskId: payload.taskId,
        status: payload.status,
      };
    }

    case "ResumeAutonomousLoop": {
      return {
        type: "ResumeAutonomousLoop",
        projectId: payload.projectId,
        ...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
      };
    }

    case "BtwRequested": {
      const fromThread = payload.fromThreadId ? state.threads[payload.fromThreadId] : undefined;
      const fromCommit =
        fromThread?.latestCheckpointRef ??
        (payload.fromThreadId ? state.worktrees[payload.fromThreadId]?.baseCommit : undefined) ??
        undefined;
      return {
        type: "BtwRequested",
        ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
        projectId: payload.projectId,
        coordinatorThreadId: payload.coordinatorThreadId,
        workerThreadId: nextId(),
        chipId: nextId(),
        initialTurnId: nextId(),
        initialUserMessageId: nextId(),
        taskId: nextId(),
        inboxItemId: nextId(),
        text: payload.text,
        ...(payload.mentions !== undefined ? { mentions: payload.mentions } : {}),
        ...(payload.engine !== undefined ? { engine: payload.engine } : {}),
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
        ...(payload.fromThreadId !== undefined ? { fromThreadId: payload.fromThreadId } : {}),
        ...(fromCommit ? { fromCommit } : {}),
        ...(payload.readOnly !== undefined ? { readOnly: payload.readOnly } : {}),
        ...(payload.selectedWorkerThreadId !== undefined
          ? { selectedWorkerThreadId: payload.selectedWorkerThreadId }
          : {}),
      };
    }

    case "ForkThread": {
      const sourceThread = state.threads[payload.sourceThreadId];
      const sourceRepoId = options?.skipHistoricalValidation
        ? undefined
        : selectRepository(state, payload.projectId, sourceThread?.repoId)?.id;
      const checkpointAtSeq =
        payload.fromSeq !== undefined
          ? !sourceRepoId || options?.skipHistoricalValidation
            ? undefined
            : (resolveCheckpointAtSeq?.(
                payload.projectId,
                payload.sourceThreadId,
                payload.fromSeq,
                sourceRepoId,
              ) ?? undefined)
          : (sourceThread?.latestCheckpointRef ?? undefined);
      return {
        type: "ForkThread",
        projectId: payload.projectId,
        sourceThreadId: payload.sourceThreadId,
        newThreadId: nextId(),
        taskId: nextId(),
        ...(payload.fromSeq !== undefined ? { fromSeq: payload.fromSeq } : {}),
        ...(checkpointAtSeq ? { fromCommit: checkpointAtSeq } : {}),
        ...(payload.engine !== undefined ? { engine: payload.engine } : {}),
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
        ...(payload.title !== undefined ? { title: payload.title } : {}),
      };
    }

    case "StartArena": {
      if (payload.permissionMode != null && !isPermissionMode(payload.permissionMode))
        throw new CommandQueueError("INVALID_COMMAND", "Invalid arena permission mode");
      const target = options?.skipHistoricalValidation
        ? undefined
        : resolveArenaTarget(state, payload);
      const rawBaseBranch = typeof payload.baseBranch === "string" ? payload.baseBranch.trim() : "";
      const normalizedBaseBranch =
        rawBaseBranch.length > 0 ? normalizeBranchName(rawBaseBranch) : "";
      const hasExplicitBaseBranch = normalizedBaseBranch.length > 0;
      const effectiveBaseBranch =
        hasExplicitBaseBranch && rawBaseBranch.startsWith("refs/heads/")
          ? rawBaseBranch
          : normalizedBaseBranch;
      const baseCommit = hasExplicitBaseBranch
        ? ""
        : payload.fromSeq !== undefined
          ? options?.skipHistoricalValidation
            ? ""
            : (resolveCheckpointAtSeq?.(
                payload.projectId,
                payload.sourceThreadId,
                payload.fromSeq,
                target?.repo.id,
              ) ?? "")
          : (target?.sourceCommit ?? "");
      if (
        !options?.skipHistoricalValidation &&
        payload.fromSeq !== undefined &&
        !hasExplicitBaseBranch &&
        !baseCommit
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot start Arena from sequence ${payload.fromSeq}: no checkpoint or base commit found at or before seq ${payload.fromSeq}`,
        );
      }
      const contextVersion = state.sharedContextByProject[payload.projectId]?.overallVersion ?? 0;
      const workerThreadIds = payload.engines.map(() => nextId());
      const initialTurnIds = payload.engines.map(() => nextId());
      const initialUserMessageIds = payload.engines.map(() => nextId());
      const taskIds = payload.engines.map(() => nextId());
      return {
        type: "StartArena",
        permissionMode: payload.permissionMode ?? null,
        ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
        projectId: payload.projectId,
        arenaGroupId: nextId(),
        sourceThreadId: payload.sourceThreadId,
        sourceSeq: payload.fromSeq ?? 0,
        title: payload.title,
        prompt: payload.prompt,
        baseCommit,
        contextVersion,
        engines: payload.engines,
        workerThreadIds,
        initialTurnIds,
        initialUserMessageIds,
        taskIds,
        ...(hasExplicitBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
      };
    }

    case "AdoptArenaWinner": {
      return {
        type: "AdoptArenaWinner",
        projectId: payload.projectId,
        arenaGroupId: payload.arenaGroupId,
        winnerThreadId: payload.winnerThreadId,
        ...(payload.strategy !== undefined ? { strategy: payload.strategy } : {}),
        ...(payload.prTitle !== undefined ? { prTitle: payload.prTitle } : {}),
        ...(payload.prBody !== undefined ? { prBody: payload.prBody } : {}),
      };
    }

    case "DiscardArena": {
      return {
        type: "DiscardArena",
        projectId: payload.projectId,
        arenaGroupId: payload.arenaGroupId,
      };
    }

    case "ArchiveWorkers": {
      if (
        !payload.projectId ||
        !Array.isArray(payload.threadIds) ||
        payload.threadIds.length === 0 ||
        !payload.threadIds.every((id) => typeof id === "string" && id.trim().length > 0)
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ArchiveWorkers requires a non-empty array of worker thread IDs",
        );
      }
      return {
        type: "ArchiveWorkers",
        projectId: payload.projectId,
        threadIds: payload.threadIds,
      };
    }

    case "ScheduleReminder": {
      return {
        type: "ScheduleReminder",
        projectId: payload.projectId,
        threadId: payload.threadId,
        remindAt: payload.remindAt,
        ...(payload.note !== undefined ? { note: payload.note } : {}),
      };
    }

    case "CancelReminder": {
      return {
        type: "CancelReminder",
        projectId: payload.projectId,
        threadId: payload.threadId,
      };
    }

    case "AcceptFailover": {
      return {
        type: "AcceptFailover",
        projectId: payload.projectId,
        suggestionId: payload.suggestionId,
        failoverTurnId: nextId(),
        failoverUserMessageId: nextId(),
        ...(payload.targetEngine !== undefined ? { targetEngine: payload.targetEngine } : {}),
      };
    }

    case "DismissFailover": {
      return {
        type: "DismissFailover",
        projectId: payload.projectId,
        suggestionId: payload.suggestionId,
      };
    }

    case "UpdateThreadPermissionMode": {
      if (
        !payload.projectId ||
        !payload.threadId ||
        (payload.permissionMode !== null && !isPermissionMode(payload.permissionMode))
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid thread permission mode update");
      }
      return {
        type: payload.type,
        projectId: payload.projectId,
        threadId: payload.threadId,
        permissionMode: payload.permissionMode,
      };
    }

    case "UpdateProjectSettings": {
      if (payload.permissionMode !== undefined && !isPermissionMode(payload.permissionMode)) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid project permission mode");
      }
      return {
        type: "UpdateProjectSettings",
        ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
        projectId: payload.projectId,
        ...(payload.autoFailoverEnabled !== undefined
          ? { autoFailoverEnabled: payload.autoFailoverEnabled }
          : {}),
        ...(payload.worktreeSetupScript !== undefined
          ? { worktreeSetupScript: payload.worktreeSetupScript }
          : {}),
        ...(payload.maxConcurrentWorkers !== undefined
          ? { maxConcurrentWorkers: payload.maxConcurrentWorkers }
          : {}),
        ...(payload.maxAutonomousTurns !== undefined
          ? { maxAutonomousTurns: payload.maxAutonomousTurns }
          : {}),
        ...(payload.routingPreset !== undefined ? { routingPreset: payload.routingPreset } : {}),
        ...(payload.requireIndependentReview !== undefined
          ? { requireIndependentReview: payload.requireIndependentReview }
          : {}),
        ...(payload.slotProfileOverrides !== undefined
          ? { slotProfileOverrides: payload.slotProfileOverrides }
          : {}),
        ...(payload.autoRepairEnabled !== undefined
          ? { autoRepairEnabled: payload.autoRepairEnabled }
          : {}),
        ...(payload.maxRepairAttempts !== undefined
          ? { maxRepairAttempts: payload.maxRepairAttempts }
          : {}),
      };
    }

    case "UpdateRepositoryVerificationSpec": {
      return {
        type: "UpdateRepositoryVerificationSpec",
        projectId: payload.projectId,
        ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
        commands: payload.commands,
        ...(payload.surfaceGlobs !== undefined ? { surfaceGlobs: payload.surfaceGlobs } : {}),
        ...(payload.testGlobs !== undefined ? { testGlobs: payload.testGlobs } : {}),
        ...(payload.artifactGlobs !== undefined ? { artifactGlobs: payload.artifactGlobs } : {}),
      };
    }

    case "RunVerification": {
      return {
        type: "RunVerification",
        projectId: payload.projectId,
        ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
        threadId: payload.threadId,
        ...(payload.baseTarget !== undefined ? { baseTarget: payload.baseTarget } : {}),
        ...(payload.proofMode !== undefined ? { proofMode: payload.proofMode } : {}),
        ...(payload.reproCommandIds !== undefined
          ? { reproCommandIds: payload.reproCommandIds }
          : {}),
      };
    }

    case "RunIntegrationTrain": {
      return {
        type: "RunIntegrationTrain",
        projectId: payload.projectId,
        ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
        threadIds: payload.threadIds,
        ...(payload.planId !== undefined ? { planId: payload.planId } : {}),
        ...(payload.targetNodeId !== undefined ? { targetNodeId: payload.targetNodeId } : {}),
        trainId: nextId(),
      };
    }

    case "RunWorkspaceVerification": {
      return {
        type: "RunWorkspaceVerification",
        projectId: payload.projectId,
        threadId: payload.threadId,
        commands: payload.commands,
        runId: nextId(),
      };
    }

    case "ResolveDecision": {
      return {
        type: "ResolveDecision",
        projectId: payload.projectId,
        decisionId: payload.decisionId,
        optionId: payload.optionId,
        ...(payload.responseNote !== undefined ? { responseNote: payload.responseNote } : {}),
        ...(payload.recordToDecisionsDoc !== undefined
          ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
          : {}),
        ...(payload.extraAllowedCommands !== undefined
          ? { extraAllowedCommands: payload.extraAllowedCommands }
          : {}),
      };
    }

    case "BatchResolvePermissions": {
      return {
        type: "BatchResolvePermissions",
        projectId: payload.projectId,
        permissionIds: payload.permissionIds,
        decision: payload.decision,
      };
    }

    case "CreateSubscription": {
      return {
        type: "CreateSubscription",
        projectId: payload.projectId,
        subscriptionId: payload.subscriptionId ?? nextId(),
        name: payload.name,
        config: payload.config,
        enabled: payload.enabled ?? true,
      };
    }

    case "UpdateSubscription": {
      return {
        type: "UpdateSubscription",
        projectId: payload.projectId,
        subscriptionId: payload.subscriptionId,
        ...(payload.name !== undefined ? { name: payload.name } : {}),
        ...(payload.config !== undefined ? { config: payload.config } : {}),
        ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
      };
    }

    case "DeleteSubscription": {
      return {
        type: "DeleteSubscription",
        projectId: payload.projectId,
        subscriptionId: payload.subscriptionId,
      };
    }

    case "ResolveElicitation": {
      throw new OrchestratorError(
        "INVALID_STATE",
        "Direct ResolveElicitation enqueue is forbidden; route through WsGateway raw validation & redaction handler",
      );
    }

    case "TriggerSubscriptionPoll":
    case "IssueDeviceToken":
    case "RevokeDeviceToken":
    case "ConfigureTailscaleServe":
    case "IssueMobilePairingTicket":
    case "ConfigureCompanionTransports":
    case "RegisterPushSubscription":
    case "UnregisterPushSubscription":
    case "BeginDaemonDrain":
    case "CancelDaemonDrain":
    case "ForceInterruptAndDrain": {
      throw new OrchestratorError(
        "INVALID_STATE",
        `${payload.type} is a runtime/daemon-wide command handled by the gateway, not the orchestrator`,
      );
    }
    default: {
      const unknownType = (payload as { readonly type?: unknown } | null | undefined)?.type;
      throw new CommandQueueError(
        "UNSUPPORTED_COMMAND",
        `Unsupported client command "${String(unknownType)}". Restart the AnyProjects daemon to finish updating.`,
      );
    }
  }
}

/**
 * Single serialized command queue routing external RPC, ACP runtime, recovery,
 * and shutdown commands through pure `decide(state, command)` + atomic `EventSink`.
 */
export class CommandQueue {
  private readonly mainDb: MainDb;
  private readonly eventSink: EventSink;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private getInflightMessagesForTurn: InflightMessagesProvider | undefined;

  private state: OrchestratorState;
  private tail: Promise<void> = Promise.resolve();
  private rejectingExternal = false;
  private readonly listeners = new Set<CommandCommittedListener>();
  private readonly adoptingThreads = new Set<string>();
  private readonly activeDecisions = new Set<string>();
  private readonly activeProjectOperations = new Map<string, number>();
  private readonly reservedCommandIds = new Map<
    string,
    { readonly commandType: ReservableCommandType; readonly targetKey: string }
  >();
  private beforeCommitValidator:
    | ((events: readonly DomainEvent[]) => (() => void) | undefined)
    | undefined;

  // Incrementally maintained runtime indexes over `this.state` for O(1) lookups.
  private readonly activeTurnsById = new Map<string, Turn>();
  private readonly activeTurnIdsByThread = new Map<string, Set<string>>();
  private readonly pendingInboxByThread = new Map<string, Map<string, CoordinatorInboxItem>>();
  private readonly deliveredInboxByTurn = new Map<string, Map<string, CoordinatorInboxItem>>();
  private readonly pendingPermissionIds = new Set<string>();
  private readonly pendingElicitationIds = new Set<string>();
  private readonly pendingElicitationsByThread = new Map<string, Set<string>>();
  private readonly activeWorkerIds = new Set<string>();
  private readonly remindedThreadIds = new Set<string>();
  private readonly primaryRepoByProject = new Map<string, ProjectRepository>();
  private readonly repositoriesByProject = new Map<string, Map<string, ProjectRepository>>();
  private readonly coordinatorThreadIdsByProject = new Map<string, Set<string>>();
  private readonly threadIdsByProject = new Map<string, Set<string>>();
  private readonly taskIdsByAssignedThread = new Map<string, Set<string>>();
  private readonly arenaIdByProjectDedupKey = new Map<string, Map<string, string>>();
  private readonly latestTurnByThread = new Map<string, Turn>();

  constructor(options: CommandQueueOptions) {
    this.mainDb = options.mainDb;
    this.eventSink = options.eventSink;
    this.now = options.now ?? (() => Date.now());
    this.nextId = options.nextId ?? (() => ulid());
    this.getInflightMessagesForTurn = options.getInflightMessagesForTurn;
    migrateChatThreads(this.mainDb.writer, this.eventSink);
    this.state = this.mainDb.readOrchestratorState();
    this.rebuildIndexes();
  }

  setInflightMessagesProvider(provider: InflightMessagesProvider): void {
    this.getInflightMessagesForTurn = provider;
  }

  setBeforeCommitValidator(
    validator: ((events: readonly DomainEvent[]) => (() => void) | undefined) | undefined,
  ): void {
    this.beforeCommitValidator = validator;
  }

  getState(): OrchestratorState {
    return this.state;
  }

  reloadStateFromDb(): OrchestratorState {
    this.state = this.mainDb.readOrchestratorState();
    this.rebuildIndexes();
    return this.state;
  }

  getActiveTurnCount(): number {
    return this.activeTurnsById.size;
  }

  getActiveTurns(): IterableIterator<Turn> {
    return this.activeTurnsById.values();
  }

  getActiveTurnForThread(threadId: string): Turn | undefined {
    const ids = this.activeTurnIdsByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return undefined;
    }
    if (ids.size === 1) {
      const firstId = ids.values().next().value;
      return firstId !== undefined ? this.activeTurnsById.get(firstId) : undefined;
    }
    for (const turnId in this.state.turns) {
      if (!ids.has(turnId)) {
        continue;
      }
      const turn = this.activeTurnsById.get(turnId);
      if (turn) {
        return turn;
      }
    }
    return undefined;
  }

  hasActiveTurnForThread(threadId: string): boolean {
    const ids = this.activeTurnIdsByThread.get(threadId);
    return ids !== undefined && ids.size > 0;
  }

  getActiveTurnsForThread(threadId: string): Turn[] {
    const ids = this.activeTurnIdsByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return [];
    }
    const out: Turn[] = [];
    for (const id of ids) {
      const turn = this.activeTurnsById.get(id);
      if (turn) {
        out.push(turn);
      }
    }
    return out;
  }

  getPendingInboxItemsForThread(threadId: string): CoordinatorInboxItem[] {
    const map = this.pendingInboxByThread.get(threadId);
    if (!map || map.size === 0) {
      return [];
    }
    const items = Array.from(map.values());
    if (items.length > 1) {
      items.sort((a, b) => a.createdSeq - b.createdSeq);
    }
    return items;
  }

  hasWakingPendingInboxForThread(threadId: string): boolean {
    const map = this.pendingInboxByThread.get(threadId);
    if (!map || map.size === 0) {
      return false;
    }
    for (const item of map.values()) {
      if (item.wakes) {
        return true;
      }
    }
    return false;
  }

  getDeliveredInboxItemsForTurn(threadId: string, turnId: string): CoordinatorInboxItem[] {
    const map = this.deliveredInboxByTurn.get(turnId);
    if (!map || map.size === 0) {
      return [];
    }
    const items: CoordinatorInboxItem[] = [];
    for (const item of map.values()) {
      if (item.threadId === threadId) {
        items.push(item);
      }
    }
    if (items.length > 1) {
      items.sort((a, b) => a.createdSeq - b.createdSeq);
    }
    return items;
  }

  getPendingPermissionCount(): number {
    return this.pendingPermissionIds.size;
  }

  getPendingElicitationCount(): number {
    return this.pendingElicitationIds.size;
  }

  hasPendingSyncElicitationForThread(threadId: string): boolean {
    const ids = this.pendingElicitationsByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return false;
    }
    for (const id of ids) {
      const elicitation = this.state.elicitations[id];
      if (elicitation?.status === "pending" && elicitation.delivery === "sync") {
        return true;
      }
    }
    return false;
  }

  getPendingElicitationsForThread(threadId: string): Elicitation[] {
    const ids = this.pendingElicitationsByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return [];
    }
    const out: Elicitation[] = [];
    for (const id of ids) {
      const elicitation = this.state.elicitations[id];
      if (elicitation?.status === "pending") {
        out.push(elicitation);
      }
    }
    return out;
  }

  getActiveWorkerCount(): number {
    return this.activeWorkerIds.size;
  }

  getRemindedThreadIds(): ReadonlySet<string> {
    return this.remindedThreadIds;
  }

  getPrimaryRepositoryForProject(projectId: string): ProjectRepository | undefined {
    return this.primaryRepoByProject.get(projectId);
  }

  describeProjectFolders(projectId: string) {
    return this.getRepositoriesForProject(projectId).map((repo) => ({
      ...repo,
      kind: repo.kind ?? "git",
      ...(repo.kind === "reference" ? { readOnly: true } : {}),
    }));
  }

  getRepositoriesForProject(projectId: string): ProjectRepository[] {
    const map = this.repositoriesByProject.get(projectId);
    return map && map.size > 0 ? Array.from(map.values()) : [];
  }

  getRepositoryCountForProject(projectId: string): number {
    return this.repositoriesByProject.get(projectId)?.size ?? 0;
  }

  selectRepository(
    projectId: string,
    repoId?: string | null,
    state: OrchestratorState = this.state,
  ): ProjectRepository | undefined {
    if (repoId === null) return undefined;
    if (repoId === undefined && state === this.state) {
      return this.primaryRepoByProject.get(projectId);
    }
    return selectRepository(state, projectId, repoId);
  }

  getRepositoryForThread(
    thread: Thread,
    state: OrchestratorState = this.state,
  ): ProjectRepository | undefined {
    if (thread.repoId === undefined && state === this.state) {
      return this.primaryRepoByProject.get(thread.projectId);
    }
    return threadRepository(state, thread);
  }

  getThreadIdsForProject(projectId: string): ReadonlySet<string> {
    return this.threadIdsByProject.get(projectId) ?? EMPTY_STRING_SET;
  }

  findArenaByDedupKey(projectId: string, dedupKey: string): ArenaGroup | undefined {
    const arenaId = this.arenaIdByProjectDedupKey.get(projectId)?.get(dedupKey);
    return arenaId !== undefined ? this.state.arenas[arenaId] : undefined;
  }

  getLatestTurnForThread(threadId: string): Turn | undefined {
    return this.latestTurnByThread.get(threadId);
  }

  getCoordinatorThreadForProject(projectId: string): Thread | undefined {
    const ids = this.coordinatorThreadIdsByProject.get(projectId);
    if (!ids || ids.size === 0) {
      return undefined;
    }
    if (ids.size === 1) {
      const onlyId = ids.values().next().value;
      return onlyId !== undefined ? this.state.threads[onlyId] : undefined;
    }
    for (const threadId in this.state.threads) {
      if (!ids.has(threadId)) {
        continue;
      }
      const thread = this.state.threads[threadId];
      if (thread) {
        return thread;
      }
    }
    return undefined;
  }

  getCoordinatorThreadsForProject(projectId: string): Thread[] {
    const ids = this.coordinatorThreadIdsByProject.get(projectId);
    if (!ids || ids.size === 0) {
      return [];
    }
    const out: Thread[] = [];
    for (const id of ids) {
      const thread = this.state.threads[id];
      if (thread) {
        out.push(thread);
      }
    }
    return out;
  }

  getCoordinatorThreads(): Thread[] {
    const out: Thread[] = [];
    for (const ids of this.coordinatorThreadIdsByProject.values()) {
      for (const id of ids) {
        const thread = this.state.threads[id];
        if (thread) {
          out.push(thread);
        }
      }
    }
    return out;
  }

  getAssignedTaskForThread(threadId: string, projectId?: string): TaskItem | undefined {
    const ids = this.taskIdsByAssignedThread.get(threadId);
    if (!ids || ids.size === 0) {
      return undefined;
    }
    if (ids.size === 1) {
      const onlyId = ids.values().next().value;
      const task = onlyId !== undefined ? this.state.tasks[onlyId] : undefined;
      return task && (projectId === undefined || task.projectId === projectId) ? task : undefined;
    }
    for (const taskId in this.state.tasks) {
      if (!ids.has(taskId)) {
        continue;
      }
      const task = this.state.tasks[taskId];
      if (task && (projectId === undefined || task.projectId === projectId)) {
        return task;
      }
    }
    return undefined;
  }

  private addActiveTurn(turn: Turn): void {
    this.activeTurnsById.set(turn.id, turn);
    let set = this.activeTurnIdsByThread.get(turn.threadId);
    if (!set) {
      set = new Set();
      this.activeTurnIdsByThread.set(turn.threadId, set);
    }
    set.add(turn.id);
  }

  private removeActiveTurn(turnId: string, threadId?: string): void {
    const existing = this.activeTurnsById.get(turnId);
    this.activeTurnsById.delete(turnId);
    const tid = threadId ?? existing?.threadId;
    if (tid !== undefined) {
      const set = this.activeTurnIdsByThread.get(tid);
      if (set) {
        set.delete(turnId);
        if (set.size === 0) {
          this.activeTurnIdsByThread.delete(tid);
        }
      }
    }
  }

  private addPendingInboxItem(item: CoordinatorInboxItem): void {
    let map = this.pendingInboxByThread.get(item.threadId);
    if (!map) {
      map = new Map();
      this.pendingInboxByThread.set(item.threadId, map);
    }
    map.set(item.id, item);
  }

  private removePendingInboxItem(threadId: string, itemId: string): void {
    const map = this.pendingInboxByThread.get(threadId);
    if (map) {
      map.delete(itemId);
      if (map.size === 0) {
        this.pendingInboxByThread.delete(threadId);
      }
    }
  }

  private addDeliveredInboxItem(turnId: string, item: CoordinatorInboxItem): void {
    let map = this.deliveredInboxByTurn.get(turnId);
    if (!map) {
      map = new Map();
      this.deliveredInboxByTurn.set(turnId, map);
    }
    map.set(item.id, item);
  }

  private removeDeliveredInboxItem(turnId: string, itemId: string): void {
    const map = this.deliveredInboxByTurn.get(turnId);
    if (map) {
      map.delete(itemId);
      if (map.size === 0) {
        this.deliveredInboxByTurn.delete(turnId);
      }
    }
  }

  private syncThreadIndex(
    prevThread: Thread | undefined,
    nextThread: Thread | undefined,
    threadId: string,
  ): void {
    if (prevThread && (!nextThread || nextThread.projectId !== prevThread.projectId)) {
      const prevProjThreads = this.threadIdsByProject.get(prevThread.projectId);
      if (prevProjThreads) {
        prevProjThreads.delete(threadId);
        if (prevProjThreads.size === 0) {
          this.threadIdsByProject.delete(prevThread.projectId);
        }
      }
    }
    if (
      prevThread?.role === "coordinator" &&
      (nextThread?.role !== "coordinator" || nextThread.projectId !== prevThread.projectId)
    ) {
      const prevSet = this.coordinatorThreadIdsByProject.get(prevThread.projectId);
      if (prevSet) {
        prevSet.delete(threadId);
        if (prevSet.size === 0) {
          this.coordinatorThreadIdsByProject.delete(prevThread.projectId);
        }
      }
    }
    if (!nextThread) {
      this.activeWorkerIds.delete(threadId);
      this.remindedThreadIds.delete(threadId);
      return;
    }
    let projThreads = this.threadIdsByProject.get(nextThread.projectId);
    if (!projThreads) {
      projThreads = new Set();
      this.threadIdsByProject.set(nextThread.projectId, projThreads);
    }
    projThreads.add(nextThread.id);
    if (
      nextThread.role === "worker" &&
      (nextThread.status === "running" || nextThread.status === "awaiting_permission")
    ) {
      this.activeWorkerIds.add(nextThread.id);
    } else {
      this.activeWorkerIds.delete(nextThread.id);
    }
    if (nextThread.remindAt !== null && nextThread.status !== "archived") {
      this.remindedThreadIds.add(nextThread.id);
    } else {
      this.remindedThreadIds.delete(nextThread.id);
    }
    if (nextThread.role === "coordinator") {
      let set = this.coordinatorThreadIdsByProject.get(nextThread.projectId);
      if (!set) {
        set = new Set();
        this.coordinatorThreadIdsByProject.set(nextThread.projectId, set);
      }
      set.add(nextThread.id);
    }
  }

  private setRepositoryIndex(repo: ProjectRepository): void {
    let map = this.repositoriesByProject.get(repo.projectId);
    if (!map) {
      map = new Map();
      this.repositoriesByProject.set(repo.projectId, map);
    }
    map.set(repo.id, repo);
  }

  private removeRepositoryIndex(projectId: string, repoId: string): void {
    const map = this.repositoriesByProject.get(projectId);
    if (map) {
      map.delete(repoId);
      if (map.size === 0) {
        this.repositoriesByProject.delete(projectId);
      }
    }
  }

  private recordTurnInLatestIndex(turn: Turn): void {
    const existing = this.latestTurnByThread.get(turn.threadId);
    if (!existing || existing.id === turn.id || isTurnNewer(turn, existing)) {
      this.latestTurnByThread.set(turn.threadId, turn);
    }
  }

  private setArenaDedupIndex(projectId: string, dedupKey: string, arenaId: string): void {
    let byDedup = this.arenaIdByProjectDedupKey.get(projectId);
    if (!byDedup) {
      byDedup = new Map();
      this.arenaIdByProjectDedupKey.set(projectId, byDedup);
    }
    if (!byDedup.has(dedupKey)) {
      byDedup.set(dedupKey, arenaId);
    }
  }

  private addTaskAssignment(threadId: string, taskId: string): void {
    let set = this.taskIdsByAssignedThread.get(threadId);
    if (!set) {
      set = new Set();
      this.taskIdsByAssignedThread.set(threadId, set);
    }
    set.add(taskId);
  }

  private removeTaskAssignment(threadId: string, taskId: string): void {
    const set = this.taskIdsByAssignedThread.get(threadId);
    if (set) {
      set.delete(taskId);
      if (set.size === 0) {
        this.taskIdsByAssignedThread.delete(threadId);
      }
    }
  }

  private addPendingElicitationIndex(threadId: string, elicitationId: string): void {
    this.pendingElicitationIds.add(elicitationId);
    let set = this.pendingElicitationsByThread.get(threadId);
    if (!set) {
      set = new Set();
      this.pendingElicitationsByThread.set(threadId, set);
    }
    set.add(elicitationId);
  }

  private removePendingElicitationIndex(threadId: string | undefined, elicitationId: string): void {
    this.pendingElicitationIds.delete(elicitationId);
    if (threadId !== undefined) {
      const set = this.pendingElicitationsByThread.get(threadId);
      if (set) {
        set.delete(elicitationId);
        if (set.size === 0) {
          this.pendingElicitationsByThread.delete(threadId);
        }
      }
    }
  }

  private rebuildIndexes(): void {
    this.activeTurnsById.clear();
    this.activeTurnIdsByThread.clear();
    this.pendingInboxByThread.clear();
    this.deliveredInboxByTurn.clear();
    this.pendingPermissionIds.clear();
    this.pendingElicitationIds.clear();
    this.pendingElicitationsByThread.clear();
    this.activeWorkerIds.clear();
    this.remindedThreadIds.clear();
    this.primaryRepoByProject.clear();
    this.repositoriesByProject.clear();
    this.coordinatorThreadIdsByProject.clear();
    this.threadIdsByProject.clear();
    this.taskIdsByAssignedThread.clear();
    this.arenaIdByProjectDedupKey.clear();
    this.latestTurnByThread.clear();

    const state = this.state;
    for (const repo of Object.values(state.repositories)) {
      this.setRepositoryIndex(repo);
      if (
        repo.kind !== "reference" &&
        repo.isPrimary &&
        !this.primaryRepoByProject.has(repo.projectId)
      ) {
        this.primaryRepoByProject.set(repo.projectId, repo);
      }
    }
    for (const thread of Object.values(state.threads)) {
      this.syncThreadIndex(undefined, thread, thread.id);
    }
    for (const turn of Object.values(state.turns)) {
      this.recordTurnInLatestIndex(turn);
      if (isTurnActive(turn.status)) {
        this.addActiveTurn(turn);
      }
    }
    for (const perm of Object.values(state.permissions)) {
      if (perm.status === "pending") {
        this.pendingPermissionIds.add(perm.id);
      }
    }
    for (const elicitation of Object.values(state.elicitations)) {
      if (elicitation.status === "pending") {
        this.addPendingElicitationIndex(elicitation.threadId, elicitation.id);
      }
    }
    for (const item of Object.values(state.inboxItems)) {
      if (item.status === "pending") {
        this.addPendingInboxItem(item);
      } else if (item.status === "delivered" && item.deliveredTurnId !== null) {
        this.addDeliveredInboxItem(item.deliveredTurnId, item);
      }
    }
    for (const task of Object.values(state.tasks)) {
      if (task.assignedThreadId) {
        this.addTaskAssignment(task.assignedThreadId, task.id);
      }
    }
    for (const arena of Object.values(state.arenas)) {
      if (arena.dedupKey) {
        this.setArenaDedupIndex(arena.projectId, arena.dedupKey, arena.id);
      }
    }
  }

  private updateIndexesForEvents(
    prevState: OrchestratorState,
    nextState: OrchestratorState,
    events: readonly DomainEvent[],
  ): void {
    for (const event of events) {
      switch (event.eventType) {
        case "ProjectCreated": {
          const { repository, primaryThread } = event.payload;
          if (repository) {
            const nextRepo = nextState.repositories[repository.id] ?? repository;
            this.setRepositoryIndex(nextRepo);
            if (nextRepo.kind !== "reference" && nextRepo.isPrimary) {
              this.primaryRepoByProject.set(nextRepo.projectId, nextRepo);
            }
          }
          this.syncThreadIndex(
            prevState.threads[primaryThread.id],
            nextState.threads[primaryThread.id],
            primaryThread.id,
          );
          break;
        }
        case "RepositoryAttached":
        case "RepositoryDetached":
        case "PrimaryRepositoryChanged": {
          const { repository, primaryRepoId, resetCoordinatorIds } = event.payload;
          if (event.eventType === "RepositoryDetached") {
            this.removeRepositoryIndex(event.projectId, repository.id);
          } else {
            const nextRepo = nextState.repositories[repository.id];
            if (nextRepo) {
              this.setRepositoryIndex(nextRepo);
            }
          }
          const projRepos = this.repositoriesByProject.get(event.projectId);
          if (projRepos) {
            for (const repoId of projRepos.keys()) {
              const latest = nextState.repositories[repoId];
              if (latest) {
                projRepos.set(repoId, latest);
              } else {
                projRepos.delete(repoId);
              }
            }
            if (projRepos.size === 0) {
              this.repositoriesByProject.delete(event.projectId);
            }
          }
          const primary = primaryRepoId ? nextState.repositories[primaryRepoId] : undefined;
          if (
            primary &&
            primary.kind !== "reference" &&
            primary.projectId === event.projectId &&
            primary.isPrimary
          ) {
            this.primaryRepoByProject.set(event.projectId, primary);
          } else {
            this.primaryRepoByProject.delete(event.projectId);
          }
          for (const id of resetCoordinatorIds) {
            this.syncThreadIndex(prevState.threads[id], nextState.threads[id], id);
          }
          break;
        }
        case "LibraryItemChanged": {
          if (event.payload.target.kind === "chat" || event.payload.target.kind === "worker") {
            const tid = event.payload.target.threadId;
            this.syncThreadIndex(prevState.threads[tid], nextState.threads[tid], tid);
          }
          break;
        }
        case "ChatMoved": {
          const tid = event.payload.threadId;
          this.syncThreadIndex(prevState.threads[tid], nextState.threads[tid], tid);
          break;
        }
        case "MainChatMigrated": {
          const { threadId, coordinator } = event.payload;
          this.syncThreadIndex(prevState.threads[threadId], nextState.threads[threadId], threadId);
          this.syncThreadIndex(
            prevState.threads[coordinator.id],
            nextState.threads[coordinator.id],
            coordinator.id,
          );
          const prevPending = this.pendingInboxByThread.get(threadId);
          if (prevPending) {
            const migratedIds = Array.from(prevPending.keys());
            this.pendingInboxByThread.delete(threadId);
            for (const id of migratedIds) {
              const nextItem = nextState.inboxItems[id];
              if (nextItem?.status === "pending") {
                this.addPendingInboxItem(nextItem);
              }
            }
          }
          for (const [turnId, deliveredMap] of Array.from(this.deliveredInboxByTurn.entries())) {
            for (const [id, item] of Array.from(deliveredMap.entries())) {
              if (item.threadId !== threadId) {
                continue;
              }
              const nextItem = nextState.inboxItems[id];
              if (nextItem?.status === "delivered" && nextItem.deliveredTurnId === turnId) {
                deliveredMap.set(id, nextItem);
              } else {
                this.removeDeliveredInboxItem(turnId, id);
                if (nextItem?.status === "delivered" && nextItem.deliveredTurnId !== null) {
                  this.addDeliveredInboxItem(nextItem.deliveredTurnId, nextItem);
                }
              }
            }
          }
          break;
        }
        case "ThreadCreated": {
          const tid = event.payload.thread.id;
          this.syncThreadIndex(prevState.threads[tid], nextState.threads[tid], tid);
          break;
        }
        case "ThreadStatusChanged":
        case "ReminderScheduled":
        case "ReminderCancelled":
        case "ReminderTriggered": {
          const tid = event.payload.threadId;
          this.syncThreadIndex(prevState.threads[tid], nextState.threads[tid], tid);
          break;
        }
        case "TurnRequested": {
          const turn = nextState.turns[event.payload.turn.id];
          if (turn) {
            this.recordTurnInLatestIndex(turn);
          }
          if (turn && isTurnActive(turn.status)) {
            this.addActiveTurn(turn);
          } else {
            this.removeActiveTurn(event.payload.turn.id, event.payload.turn.threadId);
          }
          break;
        }
        case "TurnDispatched":
        case "TurnStreaming": {
          const turn = nextState.turns[event.payload.turnId];
          if (turn) {
            this.recordTurnInLatestIndex(turn);
          }
          if (turn && isTurnActive(turn.status)) {
            this.addActiveTurn(turn);
          } else {
            this.removeActiveTurn(event.payload.turnId, event.payload.threadId);
          }
          break;
        }
        case "TurnCompleted":
        case "TurnFailed":
        case "TurnInterrupted": {
          const turn = nextState.turns[event.payload.turnId];
          if (turn) {
            this.recordTurnInLatestIndex(turn);
          }
          this.removeActiveTurn(event.payload.turnId, event.payload.threadId);
          break;
        }
        case "PermissionRequested": {
          const perm = nextState.permissions[event.payload.permission.id];
          if (perm?.status === "pending") {
            this.pendingPermissionIds.add(perm.id);
          } else {
            this.pendingPermissionIds.delete(event.payload.permission.id);
          }
          break;
        }
        case "PermissionResolved":
        case "PermissionCancelled":
        case "PermissionExpired": {
          this.pendingPermissionIds.delete(event.payload.permissionId);
          break;
        }
        case "ElicitationRequested": {
          const elicitation = nextState.elicitations[event.payload.elicitation.id];
          if (elicitation?.status === "pending") {
            this.addPendingElicitationIndex(elicitation.threadId, elicitation.id);
          } else {
            this.removePendingElicitationIndex(
              event.payload.elicitation.threadId,
              event.payload.elicitation.id,
            );
          }
          break;
        }
        case "ElicitationResolved":
        case "ElicitationCancelled":
        case "ElicitationExpired": {
          this.removePendingElicitationIndex(event.payload.threadId, event.payload.elicitationId);
          break;
        }
        case "ElicitationDelivered":
        case "ElicitationDeliveryFailed": {
          break;
        }
        case "InboxItemEnqueued": {
          for (const oldId of event.payload.supersededItemIds) {
            const oldItem = prevState.inboxItems[oldId] ?? nextState.inboxItems[oldId];
            if (oldItem) {
              this.removePendingInboxItem(oldItem.threadId, oldId);
              if (oldItem.deliveredTurnId !== null) {
                this.removeDeliveredInboxItem(oldItem.deliveredTurnId, oldId);
              }
            }
          }
          const item = nextState.inboxItems[event.payload.item.id];
          if (item?.status === "pending") {
            this.addPendingInboxItem(item);
          } else if (item?.status === "delivered" && item.deliveredTurnId !== null) {
            this.removePendingInboxItem(item.threadId, item.id);
            this.addDeliveredInboxItem(item.deliveredTurnId, item);
          }
          break;
        }
        case "InboxBatchDelivered": {
          const { threadId, itemIds } = event.payload;
          for (const id of itemIds) {
            this.removePendingInboxItem(threadId, id);
            const item = nextState.inboxItems[id];
            if (item?.status === "delivered" && item.deliveredTurnId !== null) {
              this.addDeliveredInboxItem(item.deliveredTurnId, item);
            }
          }
          break;
        }
        case "InboxBatchRequeued": {
          const { deliveredTurnId, itemIds } = event.payload;
          for (const id of itemIds) {
            this.removeDeliveredInboxItem(deliveredTurnId, id);
            const item = nextState.inboxItems[id];
            if (item?.status === "pending") {
              this.addPendingInboxItem(item);
            }
          }
          break;
        }
        case "TaskUpserted": {
          const taskId = event.payload.task.id;
          const prevTask = prevState.tasks[taskId];
          const nextTask = nextState.tasks[taskId];
          if (
            prevTask?.assignedThreadId &&
            prevTask.assignedThreadId !== nextTask?.assignedThreadId
          ) {
            this.removeTaskAssignment(prevTask.assignedThreadId, taskId);
          }
          if (nextTask?.assignedThreadId) {
            this.addTaskAssignment(nextTask.assignedThreadId, taskId);
          }
          break;
        }
        case "ArenaStarted": {
          const arena = nextState.arenas[event.payload.arena.id] ?? event.payload.arena;
          if (arena.dedupKey) {
            this.setArenaDedupIndex(arena.projectId, arena.dedupKey, arena.id);
          }
          break;
        }
        case "ChatLeft":
        case "ThreadPermissionModeUpdated":
        case "ThreadEngineSwitched":
        case "MessageStarted":
        case "MessageCompleted":
        case "MessageInterrupted":
        case "ToolCallStarted":
        case "ToolCallUpdated":
        case "ToolCallCompleted":
        case "WorktreeCreated":
        case "WorktreeRemoved":
        case "ConflictsUpdated":
        case "PullRequestCreated":
        case "WorkerFinished":
        case "WorkerCheckpointRecorded":
        case "SharedContextCurationProposalUpserted":
        case "SharedContextCurated":
        case "SharedContextCurationReverted":
        case "SharedContextDocUpdated":
        case "SharedContextEntryAppended":
        case "SharedContextProposalUpserted":
        case "AutonomousLoopPaused":
        case "AutonomousLoopResumed":
        case "CoordinatorViolationRecorded":
        case "ProjectSettingsUpdated":
        case "SubscriptionCreated":
        case "SubscriptionUpdated":
        case "SubscriptionDeleted":
        case "SubscriptionTriggered":
        case "WorkerRouted":
        case "BtwSpawned":
        case "ArenaUpdated":
        case "ArenaWinnerAdopted":
        case "ArenaDiscarded":
        case "EngineCircuitUpdated":
        case "FailoverSuggested":
        case "FailoverResolved":
        case "RepositoryVerificationSpecUpdated":
        case "RepositoryBaseAdvanced":
        case "ManualCheckpointCaptured":
        case "VerificationQueued":
        case "VerificationStarted":
        case "VerificationApprovalRequested":
        case "VerificationRecorded":
        case "VerificationInterrupted":
        case "ReviewVerdictRecorded":
        case "RepairTurnScheduled":
        case "RepairLoopHalted":
        case "DecisionUpserted":
        case "DecisionResolved":
        case "DecisionInvalidated":
        case "ExecutionPlanSubmitted":
        case "ExecutionPlanApproved":
        case "ExecutionPlanNodeUpdated":
        case "ExecutionPlanPatched":
        case "RoutingOutcomeRecorded":
        case "IntegrationTrainUpdated":
        case "WorkspaceVerificationRecorded":
        case "MediaArtifactsRecorded":
        case "MediaArtifactsEvicted":
          break;
        default: {
          const exhaustive: never = event;
          void exhaustive;
          break;
        }
      }
    }
  }

  setRejectingExternalCommands(reject: boolean): void {
    this.rejectingExternal = reject;
  }

  isRejectingExternalCommands(): boolean {
    return this.rejectingExternal;
  }

  onCommitted(listener: CommandCommittedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private assertCommandIdAvailable(commandId: string, command: Command): void {
    const reserved = this.reservedCommandIds.get(commandId);
    if (!reserved) {
      return;
    }
    if (
      command.type !== reserved.commandType ||
      getReservedCommandTargetKey(command) !== reserved.targetKey
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} is reserved for an in-flight ${reserved.commandType} operation`,
      );
    }
  }

  /**
   * Reserves a commandId + type + target across the entire queue before asynchronous Git mutations
   * so no interleaved command can commit under the same ID mid-flight.
   */
  reserveCommandId(
    commandId: string,
    commandType: ReservableCommandType,
    targetKey: string,
    matchesCommittedState: (state: OrchestratorState) => boolean,
  ): Promise<{
    readonly alreadyCommitted: boolean;
    readonly receiptSeq: number;
    readonly release: () => void;
  }> {
    const run = () => {
      if (this.reservedCommandIds.has(commandId)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Command ID ${commandId} is already reserved for another in-flight operation`,
        );
      }
      const existingReceipt = this.mainDb.getCommandReceipt(commandId);
      if (existingReceipt) {
        if (
          existingReceipt.commandType === commandType &&
          existingReceipt.targetKey === targetKey &&
          matchesCommittedState(this.state)
        ) {
          return {
            alreadyCommitted: true,
            receiptSeq: existingReceipt.resultSeq,
            release: () => undefined,
          };
        }
        throw new OrchestratorError(
          "INVALID_STATE",
          `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
        );
      }
      this.reservedCommandIds.set(commandId, { commandType, targetKey });
      let released = false;
      return {
        alreadyCommitted: false,
        receiptSeq: 0,
        release: () => {
          if (!released) {
            released = true;
            const current = this.reservedCommandIds.get(commandId);
            if (current?.commandType === commandType && current.targetKey === targetKey) {
              this.reservedCommandIds.delete(commandId);
            }
          }
        },
      };
    };

    const nextPromise = this.tail.then(run, run);
    this.tail = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }

  /** キューへの記録より先に始まる Git 操作や、Coordinator の送信待ちも非表示の判定に含める。 */
  async withProjectOperation<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    if (isHidden(this.state.projects[projectId]))
      throw new OrchestratorError("INVALID_STATE", "Restore this project before continuing.");
    this.activeProjectOperations.set(
      projectId,
      (this.activeProjectOperations.get(projectId) ?? 0) + 1,
    );
    try {
      return await run();
    } finally {
      const count = this.activeProjectOperations.get(projectId) ?? 0;
      if (count > 1) this.activeProjectOperations.set(projectId, count - 1);
      else this.activeProjectOperations.delete(projectId);
    }
  }

  private hasAdoptingThreadInProject(projectId: string, state: OrchestratorState): boolean {
    if (this.adoptingThreads.size === 0) {
      return false;
    }
    for (const id of this.adoptingThreads) {
      if (state.threads[id]?.projectId === projectId) {
        return true;
      }
    }
    return false;
  }

  private attachmentStore?: AttachmentStore;
  getAttachmentStore(dataDir = dirname(this.mainDb.dbPath)) {
    this.attachmentStore ??= new AttachmentStore(dataDir, this.mainDb);
    return this.attachmentStore;
  }
  private validatePrompt(command: Command): Command {
    if (
      (command.type !== "StartChat" && command.type !== "SendPrompt") ||
      command.attachments === undefined
    )
      return command;
    return {
      ...command,
      attachments: this.getAttachmentStore().verify(
        command.projectId,
        command.threadId,
        command.attachments,
      ),
    };
  }
  private assertNoConflictingOperations(command: Command, state: OrchestratorState): void {
    if (
      command.type === "ManageLibraryItem" &&
      command.target?.kind === "project" &&
      (command.action?.kind === "archive" || command.action?.kind === "trash") &&
      (this.activeProjectOperations.has(command.projectId) ||
        this.hasAdoptingThreadInProject(command.projectId, state) ||
        this.mainDb.hasPendingProjectWork(command.projectId))
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        "Wait for pending project operations to finish first.",
      );
    }
    if (
      command.type === "DetachRepository" &&
      this.mainDb.hasPendingWorktreeChange(command.projectId, command.repoId)
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        "Wait for pending worktree changes to finish before disconnecting this repository",
      );
    }
    if (
      (command.type === "SendPrompt" ||
        command.type === "FlushPendingFailoverHandover" ||
        command.type === "RunVerification") &&
      this.adoptingThreads.has(command.threadId)
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Thread ${command.threadId} is currently being adopted as an Arena winner`,
      );
    }
    if (command.type === "SteerWorker" && this.adoptingThreads.has(command.workerThreadId)) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Thread ${command.workerThreadId} currently has a decision Git operation in progress`,
      );
    }
    if (
      command.type === "ResolveDecision" &&
      this.activeDecisions.has(command.decisionId) &&
      command.gitActionCompleted !== true
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Decision ${command.decisionId} already has a resolution in progress`,
      );
    }
    if (command.type === "AcceptFailover") {
      const suggestion = state.failoverSuggestions[command.suggestionId];
      if (suggestion && this.adoptingThreads.has(suggestion.threadId)) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Thread ${suggestion.threadId} is currently being adopted as an Arena winner`,
        );
      }
    }
  }

  /**
   * Atomically verifies the Arena winner has no active turn and reserves its thread ID
   * inside the serialized queue so no new turn can start until Git adoption settles.
   */
  reserveArenaWinner(
    projectId: string,
    arenaGroupId: string,
    winnerThreadId: string,
  ): Promise<() => void> {
    const run = (): (() => void) => {
      const arena = this.state.arenas[arenaGroupId];
      if (!arena || arena.projectId !== projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Arena ${arenaGroupId} not found in project ${projectId}`,
        );
      }
      if (arena.status === "adopted" || arena.winnerThreadId !== null) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Arena ${arena.id} has already been adopted (winner=${arena.winnerThreadId})`,
        );
      }
      if (arena.status === "discarded") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Arena ${arena.id} was discarded and cannot be adopted`,
        );
      }
      if (!arena.workerThreadIds.includes(winnerThreadId)) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Thread ${winnerThreadId} is not a participant of arena ${arena.id}`,
        );
      }
      const activeTurn = this.getActiveTurnForThread(winnerThreadId);
      if (activeTurn) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt Arena winner ${winnerThreadId} while turn ${activeTurn.id} is still active (${activeTurn.status})`,
        );
      }
      const winnerThread = this.state.threads[winnerThreadId];
      if (!hasThreadStartedExecution(this.state, winnerThreadId)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt Arena winner ${winnerThreadId} before execution starts (status=${winnerThread?.status ?? "missing"})`,
        );
      }
      if (this.adoptingThreads.has(winnerThreadId)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Winner thread ${winnerThreadId} already has an adoption in progress`,
        );
      }
      this.adoptingThreads.add(winnerThreadId);
      let released = false;
      return () => {
        if (!released) {
          released = true;
          this.adoptingThreads.delete(winnerThreadId);
        }
      };
    };

    const nextPromise = this.tail.then(run, run);
    this.tail = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }

  /**
   * Atomically validates that `decisionId` is still `pending`, `optionId` is valid, and
   * (when `threadId` is given) the thread has no active turn or ongoing adoption/decision Git op,
   * reserving both until the returned release callback runs.
   */
  reserveDecisionOperation(
    projectId: string,
    decisionId: string,
    optionId: string,
    threadId?: string | null,
  ): Promise<{ readonly release: () => void }> {
    const run = (): { readonly release: () => void } => {
      const decision = this.state.decisions[decisionId];
      const matchesProject =
        decision !== undefined &&
        (projectId === CHAT_SCOPE ? decision.projectId === null : decision.projectId === projectId);
      if (!decision || !matchesProject) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Decision ${decisionId} not found in project ${projectId}`,
        );
      }
      if (decision.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Decision ${decision.id} is already ${decision.status}`,
        );
      }
      if (!decision.options.some((opt) => opt.id === optionId)) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid optionId "${optionId}" for decision ${decision.id}`,
        );
      }
      if (this.activeDecisions.has(decisionId)) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          `Decision ${decision.id} already has a resolution in progress`,
        );
      }
      if (threadId) {
        const activeTurn = this.getActiveTurnForThread(threadId);
        if (activeTurn) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Cannot execute decision ${decision.id} on thread ${threadId} while turn ${activeTurn.id} is active (${activeTurn.status})`,
          );
        }
        if (this.adoptingThreads.has(threadId)) {
          throw new OrchestratorError(
            "THREAD_BUSY",
            `Thread ${threadId} already has an adoption or decision Git operation in progress`,
          );
        }
        this.adoptingThreads.add(threadId);
      }
      this.activeDecisions.add(decisionId);
      let released = false;
      return {
        release: () => {
          if (!released) {
            released = true;
            this.activeDecisions.delete(decisionId);
            if (threadId) {
              this.adoptingThreads.delete(threadId);
            }
          }
        },
      };
    };

    const nextPromise = this.tail.then(run, run);
    this.tail = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }

  private persistPendingWorkerLaunchForCommand(
    decisionCommand: Command,
    decision: ReturnType<typeof decide>,
    ts: number,
  ): void {
    if (decision.events.length === 0) {
      return;
    }
    if (decisionCommand.type === "StartArena") {
      const permEv = decision.events.find((e) => e.eventType === "PermissionRequested");
      const arenaPermId =
        permEv?.eventType === "PermissionRequested" ? permEv.payload.permission.id : null;
      for (let i = 0; i < decisionCommand.workerThreadIds.length; i += 1) {
        const wid = decisionCommand.workerThreadIds[i] as string;
        const wThread = decision.nextState.threads[wid];
        if (wThread?.status === "queued" || wThread?.status === "awaiting_permission") {
          const expectedTaskId = decisionCommand.taskIds?.[i];
          const expectedTask =
            expectedTaskId !== undefined ? decision.nextState.tasks[expectedTaskId] : undefined;
          const assignedTask =
            expectedTask?.assignedThreadId === wid
              ? expectedTask
              : Object.values(decision.nextState.tasks).find((t) => t.assignedThreadId === wid);
          const isAwaitingPerm = wThread.status === "awaiting_permission";
          this.mainDb.upsertPendingWorkerLaunch({
            workerThreadId: wid,
            projectId: decisionCommand.projectId,
            taskId: assignedTask?.id ?? decisionCommand.taskIds?.[i] ?? wid,
            prompt: decisionCommand.prompt,
            baseBranch: decisionCommand.baseBranch ?? null,
            ...(decisionCommand.baseRemoteRef
              ? { baseRemoteRef: decisionCommand.baseRemoteRef }
              : {}),
            fromCommit: decisionCommand.baseCommit || null,
            reason: isAwaitingPerm ? "untrusted_approval" : "queued",
            permissionId: isAwaitingPerm ? arenaPermId : null,
            btwMetaJson: null,
            createdAt: ts,
          });
        }
      }
      return;
    }
    if (decisionCommand.type === "BtwRequested") {
      const wThread = decision.nextState.threads[decisionCommand.workerThreadId];
      if (wThread?.status !== "queued") {
        return;
      }
      const expectedTaskId = decisionCommand.taskId;
      const expectedTask =
        expectedTaskId !== undefined ? decision.nextState.tasks[expectedTaskId] : undefined;
      const assignedTask =
        expectedTask?.assignedThreadId === decisionCommand.workerThreadId
          ? expectedTask
          : Object.values(decision.nextState.tasks).find(
              (t) => t.assignedThreadId === decisionCommand.workerThreadId,
            );
      const requiresStackedWorktree = decision.outboxEffects.some(
        (e) =>
          e.effectType === "CREATE_WORKTREE" &&
          e.payload.threadId === decisionCommand.workerThreadId,
      );
      const btwMetaJson = JSON.stringify({
        coordinatorThreadId: decisionCommand.coordinatorThreadId,
        mentions: decisionCommand.mentions ?? [],
        selectedWorkerThreadId: decisionCommand.selectedWorkerThreadId ?? null,
        fromThreadId: decisionCommand.fromThreadId ?? null,
        readOnly: decisionCommand.readOnly === true,
        requiresStackedWorktree,
      });
      this.mainDb.upsertPendingWorkerLaunch({
        workerThreadId: decisionCommand.workerThreadId,
        projectId: decisionCommand.projectId,
        taskId: assignedTask?.id ?? decisionCommand.taskId ?? decisionCommand.workerThreadId,
        prompt: decisionCommand.text,
        baseBranch: decisionCommand.baseBranch ?? null,
        fromCommit: decisionCommand.fromCommit ?? null,
        reason: "queued",
        permissionId: null,
        btwMetaJson,
        createdAt: ts,
      });
    }
  }

  enqueue(input: EnqueueCommandInput): Promise<ExecutedCommandResult> {
    const run = (): ExecutedCommandResult => {
      if (input.source === "external" && this.rejectingExternal) {
        throw new CommandQueueError(
          "SHUTTING_DOWN",
          "Server is shutting down and not accepting new external commands",
        );
      }

      const commandId = input.commandId ?? this.nextId();
      this.assertCommandIdAvailable(commandId, input.command);
      const existingReceipt = this.mainDb.getCommandReceipt(commandId);
      if (existingReceipt) {
        if (!doesReceiptMatchReservedCommand(input.command, existingReceipt, this.state)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
          );
        }
        return {
          commandId,
          command: input.command,
          source: input.source,
          duplicate: true,
          prevSeq: existingReceipt.resultSeq,
          seq: existingReceipt.resultSeq,
          events: [],
          outboxEffects: [],
          ops: [],
          state: this.state,
        };
      }

      this.assertNoConflictingOperations(input.command, this.state);

      const ts = this.now();

      const decisionCommand =
        input.command.type === "RecordQuotaFailure" &&
        this.adoptingThreads.has(input.command.threadId)
          ? { ...input.command, suppressAutoFailover: true }
          : input.command.type === "ResetCircuitBreaker" && this.adoptingThreads.size > 0
            ? {
                ...input.command,
                skipThreadIds: Array.from(
                  new Set([...(input.command.skipThreadIds ?? []), ...this.adoptingThreads]),
                ),
              }
            : input.command;

      const decision = decide(this.state, this.validatePrompt(decisionCommand), {
        now: ts,
        commandId,
        nextId: this.nextId,
      });

      const commitRes = this.commitDecisionWithHooks(
        commandId,
        decisionCommand,
        decision,
        ts,
        input.beforeCommitHook,
      );

      const previousThreads = this.state.threads;
      if (!commitRes.duplicate) {
        const prevState = this.state;
        this.state = decision.nextState;
        this.updateIndexesForEvents(prevState, this.state, decision.events);
      }

      const result: ExecutedCommandResult = {
        commandId,
        command: input.command,
        source: input.source,
        duplicate: commitRes.duplicate,
        prevSeq: commitRes.prevSeq,
        seq: commitRes.seq,
        events: commitRes.duplicate ? [] : decision.events,
        outboxEffects: commitRes.duplicate ? [] : decision.outboxEffects,
        ops: commitRes.ops,
        previousThreads,
        state: this.state,
      };

      if (!commitRes.duplicate) {
        for (const listener of this.listeners) {
          listener(result);
        }
      }

      return result;
    };

    const nextPromise = this.tail.then(run, run);
    this.tail = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }

  private commitDecisionWithHooks(
    commandId: string,
    decisionCommand: Command,
    decision: ReturnType<typeof decide>,
    ts: number,
    customBeforeCommitHook?: (nextState: OrchestratorState, events: readonly DomainEvent[]) => void,
  ): EventSinkCommitResult {
    let rollbackValidator: (() => void) | undefined;
    const hasValidator = this.beforeCommitValidator !== undefined;
    const needsWorkerPersistence =
      decisionCommand.type === "StartArena" || decisionCommand.type === "BtwRequested";
    const effectiveBeforeCommitHook =
      hasValidator || customBeforeCommitHook !== undefined || needsWorkerPersistence
        ? () => {
            rollbackValidator = this.beforeCommitValidator?.(decision.events);
            if (customBeforeCommitHook !== undefined) {
              customBeforeCommitHook(decision.nextState, decision.events);
            } else if (needsWorkerPersistence) {
              this.persistPendingWorkerLaunchForCommand(decisionCommand, decision, ts);
            }
          }
        : undefined;

    try {
      return this.eventSink.commit({
        commandId,
        commandType: decisionCommand.type,
        projectId: decisionCommand.projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: ts,
        ...(effectiveBeforeCommitHook ? { beforeCommitHook: effectiveBeforeCommitHook } : {}),
      });
    } catch (err) {
      rollbackValidator?.();
      throw err;
    }
  }

  enqueueClientCommand(
    commandId: string,
    payload: ClientCommandPayload,
    beforeNormalize?: (state: OrchestratorState) => void,
    // ファイルシステムで検証した値だけを使い、クライアントの自己申告は受け取らない。
    checkoutIdentity?: string,
    additionalRepositories: NonNullable<CreateProjectCommand["additionalRepositories"]> = [],
  ): Promise<ExecutedCommandResult> {
    const run = (): ExecutedCommandResult => {
      if (this.rejectingExternal) {
        throw new CommandQueueError(
          "SHUTTING_DOWN",
          "Server is shutting down and not accepting new external commands",
        );
      }
      const existingReceipt = this.mainDb.getCommandReceipt(commandId);
      if (existingReceipt) {
        const duplicateCommand = normalizeClientCommand(
          payload,
          this.state,
          this.nextId,
          this.getInflightMessagesForTurn,
          undefined,
          {
            skipHistoricalValidation: true,
            findActiveTurnForThread: (tid) => this.getActiveTurnForThread(tid),
          },
        );
        this.assertCommandIdAvailable(commandId, duplicateCommand);
        if (!doesReceiptMatchReservedCommand(duplicateCommand, existingReceipt, this.state)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
          );
        }
        return {
          commandId,
          command: duplicateCommand,
          source: "external",
          duplicate: true,
          prevSeq: existingReceipt.resultSeq,
          seq: existingReceipt.resultSeq,
          events: [],
          outboxEffects: [],
          ops: [],
          state: this.state,
        };
      }
      if (beforeNormalize) {
        beforeNormalize(this.state);
      }
      const command = normalizeClientCommand(
        payload,
        this.state,
        this.nextId,
        this.getInflightMessagesForTurn,
        (projId, thId, maxSeq, repoId) =>
          this.mainDb.resolveThreadCheckpointAtSeq(projId, thId, maxSeq, repoId),
        {
          checkoutIdentity,
          additionalRepositories,
          findActiveTurnForThread: (tid) => this.getActiveTurnForThread(tid),
        },
      );
      this.assertCommandIdAvailable(commandId, command);
      this.assertNoConflictingOperations(command, this.state);
      const ts = this.now();
      const decisionCommand =
        command.type === "ResetCircuitBreaker" && this.adoptingThreads.size > 0
          ? {
              ...command,
              skipThreadIds: Array.from(
                new Set([...(command.skipThreadIds ?? []), ...this.adoptingThreads]),
              ),
            }
          : command;

      const decision = decide(this.state, this.validatePrompt(decisionCommand), {
        now: ts,
        commandId,
        nextId: this.nextId,
      });

      const commitRes = this.commitDecisionWithHooks(commandId, decisionCommand, decision, ts);

      const previousThreads = this.state.threads;
      if (!commitRes.duplicate) {
        const prevState = this.state;
        this.state = decision.nextState;
        this.updateIndexesForEvents(prevState, this.state, decision.events);
      }

      const result: ExecutedCommandResult = {
        commandId,
        command,
        source: "external",
        duplicate: commitRes.duplicate,
        prevSeq: commitRes.prevSeq,
        seq: commitRes.seq,
        events: commitRes.duplicate ? [] : decision.events,
        outboxEffects: commitRes.duplicate ? [] : decision.outboxEffects,
        ops: commitRes.ops,
        previousThreads,
        state: this.state,
      };

      if (!commitRes.duplicate) {
        for (const listener of this.listeners) {
          listener(result);
        }
      }

      return result;
    };

    const nextPromise = this.tail.then(run, run);
    this.tail = nextPromise.then(
      () => undefined,
      () => undefined,
    );
    return nextPromise;
  }

  drain(): Promise<void> {
    return this.tail;
  }
}
