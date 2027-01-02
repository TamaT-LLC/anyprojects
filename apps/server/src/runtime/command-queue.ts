import { dirname } from "node:path";
import type {
  ArenaGroup,
  ClientCommandPayload,
  Command,
  CoordinatorInboxItem,
  CreateProjectCommand,
  DomainEvent,
  Elicitation,
  MoveChatCommand,
  OutboxEffect,
  PrivilegedCommandSummary,
  ProjectionOp,
  ProjectRepository,
  RoutingAvailability,
  TaskItem,
  Thread,
  ToolFailureAttribution,
  Turn,
} from "@anyprojects/contracts";
import {
  CHAT_SCOPE,
  getGithubPrOneShotWatch,
  isEngineAccountOverridesPatch,
  isGitOid,
  isHidden,
  isPermissionMode,
} from "@anyprojects/contracts";
import { monotonicFactory } from "ulid";
import { AttachmentStore } from "../attachments.js";
import { migrateChatThreads } from "../db/chat-migration.js";
import type { EventSink, EventSinkCommitResult } from "../db/event-sink.js";
import {
  btwStartedFromCheckpoint,
  readCheckpointPaths,
  readIntakeBodies,
  readManualIntakeTarget,
} from "../db/main-db/orchestrator-state.js";
import type { MainDb } from "../db/main-db.js";
import type { GitCheckpointService } from "../git/checkpoint.js";
import { CHECKPOINT_REF_PREFIX } from "../git/checkpoint.js";
import { HEX_COMMIT_SHA_RE } from "../git/worktree/refs-and-paths.js";
import { type GitWorktreeService, normalizeBranchName } from "../git/worktree.js";
import { HtmlArtifactStore } from "../html-artifacts.js";
import {
  assertGroupAdoption,
  checkRepeatedDispatch,
  coordinatorGroup,
  resolveGroupCancellation,
} from "../orchestrator/state-machine/decide-repo-groups.js";
import {
  landingCandidates,
  prLandingCandidates,
} from "../orchestrator/state-machine/intake-reservations.js";
import {
  canCarryWorkerChanges,
  retainedCheckpointRef,
  writableCheckpointRef,
} from "../orchestrator/state-machine/state-index.js";
import {
  type DecisionContext,
  decide,
  findPrimaryCoordinatorThread,
  getOrchestratorStateIndex,
  hasThreadStartedExecution,
  isTurnActive,
  OrchestratorError,
  type OrchestratorState,
  selectArenaRepository,
  selectRepository,
  threadRepository,
} from "../orchestrator/state-machine.js";
import { workRequestChanges } from "../orchestrator/work-request-view.js";
import { parsePrWatchCursor } from "../subscriptions/github-pr-watch.js";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const MAX_CHECKPOINT_HISTORY_MISSES = 256;

export type CommandSource = "external" | "runtime" | "recovery" | "shutdown";

// ゲートウェイだけが生成する。クライアントの SendPrompt からは復元しない。
export interface ChatHandoff {
  readonly validate: () => void;
  readonly move?: MoveChatCommand;
}

export interface EnqueueCommandInput {
  readonly handoff?: ChatHandoff;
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
  readonly previousState?: OrchestratorState;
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

type ToolDenialsProvider = () => ReadonlyMap<string, ToolFailureAttribution>;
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
    case "ReleaseProjectIntake":
    case "CancelProjectIntakeReservation":
      return JSON.stringify([command.repoGroupId, command.projectId, command.intakeId]);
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
  if (
    command.type === "CommitElicitationResolution" ||
    command.type === "ReleaseProjectIntake" ||
    command.type === "CancelProjectIntakeReservation"
  ) {
    return receipt.commandType === command.type && receipt.targetKey === expectedTargetKey;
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

// グループ起票の ID は配送記録の照合後に決まる。購読側には確定した ID を通知する。
function resolvedGroupCommand(
  command: Command,
  state: OrchestratorState,
  events: readonly DomainEvent[] = [],
): Command {
  if (command.type !== "CreateProject" || !command.repoGroupId) return command;
  const created = events.find((e) => e.eventType === "ProjectCreated");
  const receipt = command.initialIntake
    ? state.groupDispatchReceipts[command.initialIntake.dispatchId]?.deliveries[0]
    : undefined;
  return {
    ...command,
    projectId: created?.payload.project.id ?? receipt?.projectId ?? command.projectId,
    primaryThreadId:
      created?.payload.primaryThread.id ?? receipt?.coordinatorThreadId ?? command.primaryThreadId,
  };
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
  const repo = selectArenaRepository(state, payload.projectId, payload.repoId, source.repoId);
  if (!repo) {
    if (payload.fromSeq !== undefined || payload.baseBranch?.trim())
      throw new OrchestratorError(
        "INVALID_STATE",
        "Workspace Compare cannot use a Git branch or historical checkpoint",
      );
    return { repo, sourceCommit: "" };
  }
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
    readonly resolveTurnEndSeq?: (
      projectId: string,
      threadId: string,
      turnId: string,
    ) => number | undefined;
    readonly checkoutIdentity?: string | undefined;
    readonly primaryKind?: "git" | "folder";
    readonly additionalRepositories?: NonNullable<CreateProjectCommand["additionalRepositories"]>;
    readonly findActiveTurnForThread?: (threadId: string) => Turn | undefined;
  },
): Command {
  if (
    payload &&
    "threadId" in payload &&
    payload.threadId &&
    coordinatorGroup(state, payload.threadId)
  )
    throw new OrchestratorError("FORBIDDEN", "グループ専用のスレッドです");
  switch (payload?.type) {
    case "StartChat": {
      const projectId = payload.projectId ?? CHAT_SCOPE;
      return {
        type: "StartChat",
        ...(payload.learnMode === true ? { learnMode: true } : {}),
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
    case "HandoffChatToCoordinator":
      throw new CommandQueueError("INVALID_COMMAND", "Chat handoff requires gateway validation");
    case "MoveChat":
    case "TrashPastArenas":
    case "TrashArchivedWorkers":
    case "CreateRepoGroup":
    case "UpdateRepoGroup":
    case "AssignProjectRepoGroup":
    case "SendGroupPrompt":
    case "ReleaseProjectIntake":
    case "CancelProjectIntakeReservation":
    case "EnqueueProjectIntake":
    case "CloseProject":
    case "CreateRepoGroupFromProject":
    case "ManageLibraryItem":
      return payload;
    case "CreateProject": {
      return {
        type: "CreateProject",
        ...(payload.repoGroupId !== undefined ? { repoGroupId: payload.repoGroupId } : {}),
        ...(payload.expectedGroupVersion !== undefined
          ? { expectedGroupVersion: payload.expectedGroupVersion }
          : {}),
        ...(payload.initialIntake !== undefined ? { initialIntake: payload.initialIntake } : {}),
        ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
        ...(payload.sharedWriteGroupRepoIds !== undefined
          ? { sharedWriteGroupRepoIds: payload.sharedWriteGroupRepoIds }
          : {}),
        primaryKind: options?.primaryKind ?? "git",
        ...(options?.additionalRepositories?.length
          ? { additionalRepositories: options.additionalRepositories }
          : {}),
        projectId: payload.projectId ?? (payload.repoGroupId ? "" : nextId()),
        ...(payload.rootPath?.trim()
          ? {
              repoId: payload.repoId ?? nextId(),
              rootPath: payload.rootPath,
              ...(options?.checkoutIdentity ? { checkoutIdentity: options.checkoutIdentity } : {}),
            }
          : {}),
        primaryThreadId: payload.primaryThreadId ?? (payload.repoGroupId ? "" : nextId()),
        name: payload.name ?? "",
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
          payload.kind === "folder" ? "" : payload.defaultBaseBranch?.trim() || "main",
      };
    case "SetFolderSharedWrite":
      return {
        type: payload.type,
        projectId: payload.projectId,
        repoId: payload.repoId,
        sharedWrite: payload.sharedWrite,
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

    case "SetExecutionPlanHold":
      return {
        type: payload.type,
        projectId: payload.projectId,
        planId: payload.planId,
        hold: payload.hold,
      };
    case "CloseWorkRequest":
      return {
        type: payload.type,
        projectId: payload.projectId,
        workRequestId: payload.workRequestId,
        ...(payload.outcome !== undefined ? { outcome: payload.outcome } : {}),
      };
    case "ReopenWorkRequest":
      return {
        type: payload.type,
        projectId: payload.projectId,
        workRequestId: payload.workRequestId,
      };
    case "ClearQueuedThreadPrompt":
      return {
        type: payload.type,
        projectId: payload.projectId,
        threadId: payload.threadId,
        queuedPromptId: payload.queuedPromptId,
      };
    case "SendPrompt": {
      return {
        type: "SendPrompt",
        ...(payload.learnMode === true ? { learnMode: true } : {}),
        queueIfBusy: true,
        ...(payload.consumeQueuedPromptId
          ? { consumeQueuedPromptId: payload.consumeQueuedPromptId }
          : {}),
        ...(payload.targetWorkRequestId !== undefined
          ? { targetWorkRequestId: payload.targetWorkRequestId }
          : {}),
        ...(payload.surfaceSubmission ? { surfaceSubmission: payload.surfaceSubmission } : {}),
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

    case "RecordBackgroundTurnFeedback":
      return payload;
    case "CancelGroupCoordinatorTurn":
    case "CancelTurn": {
      // SessionManager の ACP 中断とジャーナルの回収も通常の停止処理を通す。
      const target =
        payload.type === "CancelGroupCoordinatorTurn"
          ? resolveGroupCancellation(state, payload)
          : payload;
      let turnId = target.turnId;
      if (!turnId) {
        const activeTurn = options?.findActiveTurnForThread
          ? options.findActiveTurnForThread(target.threadId)
          : Object.values(state.turns).find(
              (t) => t.threadId === target.threadId && isTurnActive(t.status),
            );
        if (!activeTurn) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `No active turn found on thread ${target.threadId} to cancel`,
          );
        }
        turnId = activeTurn.id;
      }
      const inflightMessages = getInflightMessagesForTurn?.(turnId);
      return {
        type: "CancelTurn",
        projectId: target.projectId,
        threadId: target.threadId,
        turnId,
        ...(target.reason !== undefined ? { reason: target.reason } : {}),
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
      const repo = options?.skipHistoricalValidation
        ? undefined
        : selectRepository(state, payload.projectId, sourceThread?.repoId);
      let fromSeq = payload.fromSeq;
      let turnCheckpoint: string | null = null;
      if (payload.fromTurnId !== undefined && !options?.skipHistoricalValidation) {
        const turn = state.turns[payload.fromTurnId];
        if (
          !turn ||
          turn.threadId !== payload.sourceThreadId ||
          sourceThread?.projectId !== payload.projectId ||
          isTurnActive(turn.status)
        ) {
          throw new CommandQueueError(
            "INVALID_STATE",
            "Select a finished turn in the source thread",
          );
        }
        fromSeq = options?.resolveTurnEndSeq?.(payload.projectId, payload.sourceThreadId, turn.id);
        if (fromSeq === undefined)
          throw new CommandQueueError("INVALID_STATE", "Missing terminal turn event");
        turnCheckpoint = turn.endCheckpointRef ?? turn.startCheckpointRef;
      }
      const checkpointAtSeq =
        fromSeq === undefined
          ? sourceThread?.latestCheckpointRef
          : !repo || repo.kind === "folder" || options?.skipHistoricalValidation
            ? undefined
            : (turnCheckpoint ??
              resolveCheckpointAtSeq?.(
                payload.projectId,
                payload.sourceThreadId,
                fromSeq,
                repo.id,
              ));
      return {
        type: "ForkThread",
        projectId: payload.projectId,
        sourceThreadId: payload.sourceThreadId,
        newThreadId: nextId(),
        taskId: nextId(),
        ...(fromSeq !== undefined ? { fromSeq } : {}),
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
                target?.repo?.id,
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
        ...(hasExplicitBaseBranch
          ? { baseBranch: effectiveBaseBranch }
          : target?.repo && !baseCommit
            ? { baseBranch: target.repo.defaultBaseBranch }
            : {}),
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
        ...(payload.taskOutcome !== undefined
          ? { taskOutcome: payload.taskOutcome, trustLevel: "trusted" as const }
          : {}),
      };
    }

    case "ScheduleReminder": {
      return {
        type: "ScheduleReminder",
        scheduledBy: "user",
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
      if (
        payload.engineAccountOverrides !== undefined &&
        !isEngineAccountOverridesPatch(payload.engineAccountOverrides)
      )
        throw new CommandQueueError("INVALID_INPUT", "Invalid engineAccountOverrides");
      if (payload.permissionMode !== undefined && !isPermissionMode(payload.permissionMode)) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid project permission mode");
      }
      return {
        type: "UpdateProjectSettings",
        ...(payload.alsoUpdateGroupDefault === true ? { alsoUpdateGroupDefault: true } : {}),
        ...(payload.expectedRepoGroupId !== undefined
          ? { expectedRepoGroupId: payload.expectedRepoGroupId }
          : {}),
        ...(payload.expectedGroupVersion !== undefined
          ? { expectedGroupVersion: payload.expectedGroupVersion }
          : {}),
        ...(payload.engineAccountOverrides !== undefined
          ? { engineAccountOverrides: payload.engineAccountOverrides }
          : {}),
        ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
        projectId: payload.projectId,
        ...(payload.autoFailoverEnabled !== undefined
          ? { autoFailoverEnabled: payload.autoFailoverEnabled }
          : {}),
        ...(payload.worktreeCopyPaths !== undefined
          ? { worktreeCopyPaths: payload.worktreeCopyPaths }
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
        ...(payload.slotRouteOverrides !== undefined
          ? { slotRouteOverrides: payload.slotRouteOverrides }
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
        ...(payload.alsoUpdateGroupDefault === true ? { alsoUpdateGroupDefault: true } : {}),
        ...(payload.expectedRepoGroupId !== undefined
          ? { expectedRepoGroupId: payload.expectedRepoGroupId }
          : {}),
        ...(payload.expectedGroupVersion !== undefined
          ? { expectedGroupVersion: payload.expectedGroupVersion }
          : {}),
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

    case "PruneStoppedPrWatch":
    case "DeleteSubscription": {
      if (payload.type === "DeleteSubscription" && "onlyStoppedPrWatch" in payload)
        throw new CommandQueueError("INVALID_COMMAND", "Use PruneStoppedPrWatch for cleanup");
      return {
        type: "DeleteSubscription",
        ...(payload.type === "PruneStoppedPrWatch" ? { onlyStoppedPrWatch: true } : {}),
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

    case "GenerateReviewGuide":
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
  private readonly privilegedProcesses = new Set<
    Pick<PrivilegedCommandSummary, "threadId" | "projectId" | "hostId">
  >();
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

  // Runtime-only indexes over `this.state`; secondary entity maps shared with the reducer
  // are served directly from `getOrchestratorStateIndex(this.state)` to avoid duplicating maps.
  private readonly activeTurnsById = new Map<string, Turn>();
  private readonly deliveredInboxByTurn = new Map<string, Map<string, CoordinatorInboxItem>>();
  private readonly pendingPermissionIds = new Set<string>();
  private readonly pendingElicitationIds = new Set<string>();
  private readonly activeWorkerIds = new Set<string>();
  private readonly remindedThreadIds = new Set<string>();
  private readonly latestTurnByThread = new Map<string, Turn>();
  private readonly checkpointHistoryMisses = new Set<string>();

  constructor(options: CommandQueueOptions) {
    this.mainDb = options.mainDb;
    this.eventSink = options.eventSink;
    this.now = options.now ?? (() => Date.now());
    this.nextId = options.nextId ?? monotonicFactory();
    this.getInflightMessagesForTurn = options.getInflightMessagesForTurn;
    migrateChatThreads(this.mainDb.writer, this.eventSink);
    this.state = this.mainDb.readOrchestratorState();
    this.rebuildIndexes();
  }

  private toolDenialsProvider: ToolDenialsProvider | undefined;
  private toolDenialsFor(command: Command) {
    // 検証結果による監査ターンの差し替えも実行中ツールを閉じる。
    switch (command.type) {
      case "CompleteTurn":
      case "FailTurn":
      case "CancelTurn":
      case "InterruptTurn":
      case "RecordVerificationResult":
        return this.toolDenialsProvider?.();
      default:
        return undefined;
    }
  }

  private routingAvailabilityProvider: (() => RoutingAvailability) | undefined;
  /** 計画ノードはさまざまなコマンドから起動されるため、計画を持つ Project だけに渡す。 */
  private routingAvailabilityFor(command: Command): RoutingAvailability | undefined {
    if (!this.routingAvailabilityProvider) return undefined;
    const projectId = "projectId" in command ? command.projectId : undefined;
    for (const plan of Object.values(this.state.executionPlans)) {
      if (!projectId || plan.projectId === projectId) return this.routingAvailabilityProvider();
    }
    return undefined;
  }

  setRoutingAvailabilityProvider(provider: (() => RoutingAvailability) | undefined): void {
    this.routingAvailabilityProvider = provider;
  }

  setToolDenialsProvider(provider: ToolDenialsProvider | undefined): void {
    this.toolDenialsProvider = provider;
  }

  setInflightMessagesProvider(provider: InflightMessagesProvider): void {
    this.getInflightMessagesForTurn = provider;
  }

  setBeforeCommitValidator(
    validator: ((events: readonly DomainEvent[]) => (() => void) | undefined) | undefined,
  ): void {
    this.beforeCommitValidator = validator;
  }

  currentTime(): number {
    return this.now();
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
    const ids = getOrchestratorStateIndex(this.state).activeTurnIdsByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return undefined;
    }
    if (ids.size === 1) {
      const firstId = ids.values().next().value;
      return firstId !== undefined ? this.state.turns[firstId] : undefined;
    }
    for (const turnId in this.state.turns) {
      if (!ids.has(turnId)) {
        continue;
      }
      const turn = this.state.turns[turnId];
      if (turn && isTurnActive(turn.status)) {
        return turn;
      }
    }
    return undefined;
  }

  hasActiveTurnForThread(threadId: string): boolean {
    const ids = getOrchestratorStateIndex(this.state).activeTurnIdsByThread.get(threadId);
    return ids !== undefined && ids.size > 0;
  }

  getActiveTurnsForThread(threadId: string): Turn[] {
    const ids = getOrchestratorStateIndex(this.state).activeTurnIdsByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return [];
    }
    const out: Turn[] = [];
    for (const id of ids) {
      const turn = this.state.turns[id];
      if (turn) {
        out.push(turn);
      }
    }
    return out;
  }

  getPendingInboxItemsForThread(threadId: string): CoordinatorInboxItem[] {
    const ids = getOrchestratorStateIndex(this.state).pendingInboxByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return [];
    }
    const items: CoordinatorInboxItem[] = [];
    for (const id of ids) {
      const item = this.state.inboxItems[id];
      if (item?.status === "pending") {
        items.push(item);
      }
    }
    if (items.length > 1) {
      items.sort((a, b) => a.createdSeq - b.createdSeq);
    }
    return items;
  }

  hasWakingPendingInboxForThread(threadId: string): boolean {
    const ids = getOrchestratorStateIndex(this.state).pendingInboxByThread.get(threadId);
    if (!ids || ids.size === 0) {
      return false;
    }
    for (const id of ids) {
      const item = this.state.inboxItems[id];
      if (item?.status === "pending" && item.wakes) {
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
    const ids = getOrchestratorStateIndex(this.state).pendingElicitationsByThread.get(threadId);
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
    const ids = getOrchestratorStateIndex(this.state).pendingElicitationsByThread.get(threadId);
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
    const repoId = getOrchestratorStateIndex(this.state).primaryRepoIdByProject.get(projectId);
    return repoId !== undefined ? this.state.repositories[repoId] : undefined;
  }

  describeProjectFolders(projectId: string) {
    return this.getRepositoriesForProject(projectId).map((repo) => ({
      ...repo,
      kind: repo.kind ?? "git",
    }));
  }

  getRepositoriesForProject(projectId: string): ProjectRepository[] {
    const ids = getOrchestratorStateIndex(this.state).repoIdsByProject.get(projectId);
    if (!ids || ids.size === 0) {
      return [];
    }
    const out: ProjectRepository[] = [];
    for (const id of ids) {
      const repo = this.state.repositories[id];
      if (repo) {
        out.push(repo);
      }
    }
    return out;
  }

  getRepositoryCountForProject(projectId: string): number {
    return getOrchestratorStateIndex(this.state).repoIdsByProject.get(projectId)?.size ?? 0;
  }

  selectRepository(
    projectId: string,
    repoId?: string | null,
    state: OrchestratorState = this.state,
  ): ProjectRepository | undefined {
    if (repoId === null) return undefined;
    if (repoId === undefined && state === this.state) {
      return this.getPrimaryRepositoryForProject(projectId);
    }
    return selectRepository(state, projectId, repoId);
  }

  getRepositoryForThread(
    thread: Thread,
    state: OrchestratorState = this.state,
  ): ProjectRepository | undefined {
    if (thread.repoId === undefined && state === this.state) {
      return this.getPrimaryRepositoryForProject(thread.projectId);
    }
    return threadRepository(state, thread);
  }

  getThreadIdsForProject(projectId: string): ReadonlySet<string> {
    return (
      getOrchestratorStateIndex(this.state).threadIdsByProject.get(projectId) ?? EMPTY_STRING_SET
    );
  }

  findArenaByDedupKey(projectId: string, dedupKey: string): ArenaGroup | undefined {
    const arenaId = getOrchestratorStateIndex(this.state)
      .arenaIdByProjectDedupKey.get(projectId)
      ?.get(dedupKey);
    return arenaId !== undefined ? this.state.arenas[arenaId] : undefined;
  }

  getLatestTurnForThread(threadId: string): Turn | undefined {
    return this.latestTurnByThread.get(threadId);
  }

  getCoordinatorThreadForProject(projectId: string): Thread | undefined {
    const coordId = getOrchestratorStateIndex(this.state).coordinatorThreadIdByProject.get(
      projectId,
    );
    return coordId !== undefined ? this.state.threads[coordId] : undefined;
  }

  getCoordinatorThreadsForProject(projectId: string): Thread[] {
    const ids = getOrchestratorStateIndex(this.state).coordinatorThreadIdsByProject.get(projectId);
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
    for (const ids of getOrchestratorStateIndex(
      this.state,
    ).coordinatorThreadIdsByProject.values()) {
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
    const ids = getOrchestratorStateIndex(this.state).taskIdsByAssignedThread.get(threadId);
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

  private syncThreadIndex(nextThread: Thread | undefined, threadId: string): void {
    if (!nextThread) {
      this.activeWorkerIds.delete(threadId);
      this.remindedThreadIds.delete(threadId);
      return;
    }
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
  }

  private recordTurnInLatestIndex(turn: Turn): void {
    const existing = this.latestTurnByThread.get(turn.threadId);
    if (!existing || existing.id === turn.id || isTurnNewer(turn, existing)) {
      this.latestTurnByThread.set(turn.threadId, turn);
    }
  }

  private rebuildIndexes(): void {
    this.checkpointHistoryMisses.clear();
    this.activeTurnsById.clear();
    this.deliveredInboxByTurn.clear();
    this.pendingPermissionIds.clear();
    this.pendingElicitationIds.clear();
    this.activeWorkerIds.clear();
    this.remindedThreadIds.clear();
    this.latestTurnByThread.clear();

    const state = this.state;
    // Prime the shared StateIndex cache so reducer transitions reuse it incrementally.
    getOrchestratorStateIndex(state);
    for (const thread of Object.values(state.threads)) {
      this.syncThreadIndex(thread, thread.id);
    }
    for (const turn of Object.values(state.turns)) {
      this.recordTurnInLatestIndex(turn);
      if (isTurnActive(turn.status)) {
        this.activeTurnsById.set(turn.id, turn);
      }
    }
    for (const perm of Object.values(state.permissions)) {
      if (perm.status === "pending") {
        this.pendingPermissionIds.add(perm.id);
      }
    }
    for (const elicitation of Object.values(state.elicitations)) {
      if (elicitation.status === "pending") {
        this.pendingElicitationIds.add(elicitation.id);
      }
    }
    for (const item of Object.values(state.inboxItems)) {
      if (
        item.status === "delivered" &&
        item.deliveredTurnId !== null &&
        this.activeTurnsById.has(item.deliveredTurnId)
      ) {
        this.addDeliveredInboxItem(item.deliveredTurnId, item);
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
          const { primaryThread } = event.payload;
          this.syncThreadIndex(nextState.threads[primaryThread.id], primaryThread.id);
          break;
        }
        case "RepositoryAttached":
        case "RepositoryDetached":
        case "FolderSharedWriteChanged":
        case "PrimaryRepositoryChanged": {
          for (const id of event.payload.resetCoordinatorIds) {
            this.syncThreadIndex(nextState.threads[id], id);
          }
          break;
        }
        case "LibraryItemChanged": {
          if (event.payload.target.kind === "chat" || event.payload.target.kind === "worker") {
            const tid = event.payload.target.threadId;
            this.syncThreadIndex(nextState.threads[tid], tid);
          }
          break;
        }
        case "ChatMoved": {
          const tid = event.payload.threadId;
          this.syncThreadIndex(nextState.threads[tid], tid);
          break;
        }
        case "MainChatMigrated": {
          const { threadId, coordinator } = event.payload;
          this.syncThreadIndex(nextState.threads[threadId], threadId);
          this.syncThreadIndex(nextState.threads[coordinator.id], coordinator.id);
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
                if (
                  nextItem?.status === "delivered" &&
                  nextItem.deliveredTurnId !== null &&
                  this.activeTurnsById.has(nextItem.deliveredTurnId)
                ) {
                  this.addDeliveredInboxItem(nextItem.deliveredTurnId, nextItem);
                }
              }
            }
          }
          break;
        }
        case "ThreadCreated": {
          const tid = event.payload.thread.id;
          this.syncThreadIndex(nextState.threads[tid], tid);
          break;
        }
        case "ThreadStatusChanged":
        case "ReminderScheduled":
        case "ReminderCancelled":
        case "ReminderTriggered": {
          const tid = event.payload.threadId;
          this.syncThreadIndex(nextState.threads[tid], tid);
          break;
        }
        case "TurnRequested": {
          const turn = nextState.turns[event.payload.turn.id];
          if (turn) {
            this.recordTurnInLatestIndex(turn);
          }
          if (turn && isTurnActive(turn.status)) {
            this.activeTurnsById.set(turn.id, turn);
          } else {
            this.activeTurnsById.delete(event.payload.turn.id);
          }
          break;
        }
        case "TurnDispatched":
        case "TurnUsageRecorded":
        case "TurnDispositionDeclared":
        case "BackgroundTurnFeedbackRecorded":
        case "TurnStreaming": {
          const turn = nextState.turns[event.payload.turnId];
          if (turn) {
            this.recordTurnInLatestIndex(turn);
          }
          if (turn && isTurnActive(turn.status)) {
            this.activeTurnsById.set(turn.id, turn);
          } else {
            this.activeTurnsById.delete(event.payload.turnId);
          }
          break;
        }
        case "TurnCompleted":
        case "TurnFailed":
        case "TurnInterrupted": {
          if (event.eventType === "TurnCompleted" && event.payload.endCheckpointRef)
            this.checkpointHistoryMisses.delete(event.payload.endCheckpointRef);
          const turn = nextState.turns[event.payload.turnId];
          if (turn) {
            this.recordTurnInLatestIndex(turn);
          }
          this.activeTurnsById.delete(event.payload.turnId);
          this.deliveredInboxByTurn.delete(event.payload.turnId);
          break;
        }
        case "PrivilegedCommandRequested":
        case "PrivilegedCommandResolved":
        case "PrivilegedCommandStarted":
        case "PrivilegedCommandFinished":
        case "PrivilegedCommandCancelled":
        case "PrivilegedCommandExpired":
        case "PrivilegedCommandInterrupted":
          break;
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
            this.pendingElicitationIds.add(elicitation.id);
          } else {
            this.pendingElicitationIds.delete(event.payload.elicitation.id);
          }
          break;
        }
        case "ElicitationResolved":
        case "ElicitationCancelled":
        case "ElicitationExpired": {
          this.pendingElicitationIds.delete(event.payload.elicitationId);
          break;
        }
        case "ElicitationDelivered":
        case "ElicitationDeliveryFailed": {
          break;
        }
        case "InboxItemEnqueued": {
          for (const oldId of event.payload.supersededItemIds) {
            const oldItem = prevState.inboxItems[oldId] ?? nextState.inboxItems[oldId];
            if (oldItem?.deliveredTurnId !== null && oldItem?.deliveredTurnId !== undefined) {
              this.removeDeliveredInboxItem(oldItem.deliveredTurnId, oldId);
            }
          }
          const item = nextState.inboxItems[event.payload.item.id];
          if (item?.status === "delivered" && item.deliveredTurnId !== null) {
            const targetTurn = nextState.turns[item.deliveredTurnId];
            if (targetTurn && isTurnActive(targetTurn.status)) {
              this.addDeliveredInboxItem(item.deliveredTurnId, item);
            }
          }
          break;
        }
        case "InboxBatchDelivered": {
          const { turnId, itemIds } = event.payload;
          const targetTurn = nextState.turns[turnId];
          if (targetTurn && isTurnActive(targetTurn.status)) {
            for (const id of itemIds) {
              const item = nextState.inboxItems[id];
              if (item?.status === "delivered" && item.deliveredTurnId !== null) {
                this.addDeliveredInboxItem(item.deliveredTurnId, item);
              }
            }
          }
          break;
        }
        case "InboxBatchRequeued": {
          const { deliveredTurnId, itemIds } = event.payload;
          for (const id of itemIds) {
            this.removeDeliveredInboxItem(deliveredTurnId, id);
          }
          break;
        }
        case "WorkRequestUpserted":
        case "CoordinatorPromptIntakeUpserted":
        case "PullRequestMerged":
        case "TaskUpserted":
        case "ArenaStarted":
        case "ChatLeft":
        case "ThreadNextPromptChanged":
        case "ThreadStartupChanged":
        case "ThreadPermissionModeUpdated":
        case "ThreadEngineSwitched":
        case "MessageStarted":
        case "MessageModelResolved":
        case "MessageCompleted":
        case "MessageInterrupted":
        case "HtmlArtifactPresented":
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
        case "RepoGroupCreated":
        case "RepoGroupUpdated":
        case "GroupProjectCloseProposed":
        case "RepoGroupDispatchAccepted":
        case "RepoGroupContextUpdated":
        case "ProjectIntakeSettled":
        case "ProjectIntakeReleased":
        case "ProjectIntakeReservationCancelled":
        case "ProjectIntakeEnqueued":
        case "ProjectGroupAssigned":
        case "ProjectClosed":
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

  private htmlArtifactStore?: HtmlArtifactStore;
  getHtmlArtifactStore(dataDir: string) {
    this.htmlArtifactStore ??= new HtmlArtifactStore(dataDir);
    return this.htmlArtifactStore;
  }

  private attachmentStore?: AttachmentStore;
  getAttachmentStore(dataDir = dirname(this.mainDb.dbPath)) {
    this.attachmentStore ??= new AttachmentStore(dataDir, this.mainDb);
    return this.attachmentStore;
  }
  private surfaceFor(command: Command) {
    if (command.type === "SendPrompt" && command.surfaceSubmission)
      return this.mainDb.latestSurface({
        ...command,
        surfaceId: command.surfaceSubmission.surfaceId,
      });
    if (command.type === "RecordHtmlArtifact" && command.surfaceId)
      return this.mainDb.latestSurface({ ...command, surfaceId: command.surfaceId });
    return undefined;
  }
  private validatePrompt(command: Command): Command {
    if (command.type === "SendPrompt" && (command.queueIfBusy || command.consumeQueuedPromptId)) {
      if (this.hasPendingSyncElicitationForThread(command.threadId))
        throw new OrchestratorError("THREAD_BUSY", "この会話は回答待ちです");
      if (command.consumeQueuedPromptId) {
        const queued = this.state.threads[command.threadId]?.queuedPrompt;
        if (!queued || queued.id !== command.consumeQueuedPromptId || command.surfaceSubmission)
          throw new OrchestratorError("INVALID_STATE", "予約が変更されました");
        const { attachments: _attachments, targetWorkRequestId: _target, ...rest } = command;
        command = {
          ...rest,
          text: queued.text,
          learnMode: queued.learnMode === true,
          ...(queued.attachments ? { attachments: queued.attachments } : {}),
          ...(queued.targetWorkRequestId
            ? { targetWorkRequestId: queued.targetWorkRequestId }
            : {}),
        };
      }
    }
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
  // 強制 drain で結果が確定しても、生存中のプロセスのホストと作業先は解放しない。
  trackPrivilegedProcess(
    { threadId, projectId, hostId }: PrivilegedCommandSummary,
    exited: Promise<unknown>,
  ) {
    const lock = { threadId, projectId, hostId };
    this.privilegedProcesses.add(lock);
    void exited.then(() => this.privilegedProcesses.delete(lock));
  }

  hasPrivilegedLockForThread(threadId: string) {
    return this.privilegedLocks(this.state).some((lock) => lock.threadId === threadId);
  }

  private privilegedLocks(state: OrchestratorState) {
    return [...Object.values(state.privilegedCommands), ...this.privilegedProcesses];
  }

  private assertArenaAvailable(state: OrchestratorState, arenaId: string) {
    const arena = state.arenas[arenaId];
    if (
      arena &&
      this.privilegedLocks(state).some((op) => arena.workerThreadIds.includes(op.threadId))
    )
      throw new OrchestratorError("THREAD_BUSY", "Privileged operation in progress.");
  }

  private assertNoConflictingOperations(command: Command, state: OrchestratorState): void {
    switch (command.type) {
      case "ResolvePrivilegedCommand": {
        if (command.decision === "approved") {
          const hostId = state.privilegedCommands[command.operationId]?.hostId;
          for (const lock of this.privilegedProcesses) {
            if (lock.hostId === hostId) throw new OrchestratorError("THREAD_BUSY", "limit_reached");
          }
        }
        break;
      }
      case "RequestPrivilegedCommand": {
        for (const lock of this.privilegedProcesses) {
          if (lock.threadId === command.threadId)
            throw new OrchestratorError("THREAD_BUSY", "thread_busy");
        }
        // Git 採用の予約から確定まで、敗者も含めて新規の特権操作を止める。
        const arenaId = state.threads[command.threadId]?.arenaGroupId;
        if (
          arenaId &&
          state.arenas[arenaId]?.workerThreadIds.some((id) => this.adoptingThreads.has(id))
        )
          throw new OrchestratorError("THREAD_BUSY", "thread_busy");
        break;
      }
      case "DiscardArena":
      case "AdoptArenaWinner":
      case "FinalizeArenaAdoption":
        this.assertArenaAvailable(state, command.arenaGroupId);
        break;
      case "ResolveDecision": {
        const decision = state.decisions[command.decisionId];
        if (decision?.kind !== "adopt") break;
        const arenaId =
          state.arenas[decision.sourceRefId]?.id ??
          (decision.threadId ? state.threads[decision.threadId]?.arenaGroupId : undefined);
        if (arenaId) this.assertArenaAvailable(state, arenaId);
        break;
      }
    }
    for (const item of this.privilegedLocks(state)) {
      if (command.projectId !== item.projectId) continue;
      if (
        command.type === "CloseProject" ||
        command.type === "AssignProjectRepoGroup" ||
        command.type === "CreateRepoGroupFromProject"
      )
        throw new OrchestratorError("THREAD_BUSY", "Privileged operation in progress.");
      const { threadId } = item;
      if (
        command.type === "SetFolderSharedWrite" ||
        command.type === "SetPrimaryRepository" ||
        command.type === "AttachRepository" ||
        command.type === "DetachRepository" ||
        (command.type === "ManageLibraryItem" &&
          ["archive", "trash", "delete"].includes(command.action.kind) &&
          (command.target.kind === "project" ||
            (command.target.kind === "arena"
              ? state.threads[threadId]?.arenaGroupId === command.target.arenaGroupId
              : "threadId" in command.target && command.target.threadId === threadId))) ||
        ((command.type === "MoveChat" || command.type === "RecordWorktreeRemoved") &&
          command.threadId === threadId) ||
        (command.type === "RecordWorktreeCreated" && command.worktree.threadId === threadId) ||
        (command.type === "ArchiveWorkers" && command.threadIds.includes(threadId))
      )
        throw new OrchestratorError("THREAD_BUSY", "Privileged operation in progress.");
    }

    if (
      (command.type === "CloseProject" ||
        command.type === "AssignProjectRepoGroup" ||
        command.type === "CreateRepoGroupFromProject") &&
      (this.activeProjectOperations.has(command.projectId) ||
        this.hasAdoptingThreadInProject(command.projectId, state) ||
        this.mainDb.hasPendingProjectWork(command.projectId))
    )
      throw new OrchestratorError("INVALID_STATE", "PROJECT_BUSY", { blockers: { operations: 1 } });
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
      assertGroupAdoption(this.state, projectId, [winnerThreadId]);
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
      this.assertArenaAvailable(this.state, arenaGroupId);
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
      if (decision?.kind === "adopt")
        assertGroupAdoption(this.state, projectId, decision.threadId ? [decision.threadId] : []);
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

  private containsChange?: GitCheckpointService["containsChange"];
  private checkpointReader?: (
    path: string,
    base: string,
    ref: string,
  ) => Promise<readonly string[]>;
  private resolveCommit: GitWorktreeService["resolveCommit"] | undefined;
  setCheckpointServices(checkpoints: GitCheckpointService, worktrees: GitWorktreeService) {
    this.containsChange = (path, ref, head, source) =>
      checkpoints.containsChange(path, ref, head, source);
    // 競合判定にはリネーム元も必要なので、--no-renames の差分を使う。
    this.setCheckpointReader(
      (path, base, ref) => checkpoints.listChangedFiles(path, base, ref),
      (path, ref) => worktrees.resolveCommit(path, ref),
    );
  }

  setCheckpointReader(
    reader: NonNullable<CommandQueue["checkpointReader"]>,
    resolveCommit?: GitWorktreeService["resolveCommit"],
  ) {
    this.checkpointReader = reader;
    this.resolveCommit = resolveCommit;
  }

  // Compare は作業用に SHA を固定する。作成元のチェックポイントと同じと確認できたときだけ
  // 候補にその参照も引き継ぐ。別ブランチや別リポジトリの基点は対象にしない。
  private async arenaCheckpoint(cmd: Extract<Command, { type: "StartArena" }>) {
    const source = this.state.threads[cmd.sourceThreadId];
    const repo = cmd.repoId && this.state.repositories[cmd.repoId];
    if (
      !this.resolveCommit ||
      !repo ||
      source?.projectId !== cmd.projectId ||
      repo.projectId !== cmd.projectId ||
      source.repoId !== repo.id
    )
      return;
    const refs = new Set([source.latestCheckpointRef]);
    if (cmd.sourceSeq < this.mainDb.readLatestSeq(cmd.projectId))
      refs.add(
        this.mainDb.resolveThreadCheckpointAtSeq(cmd.projectId, source.id, cmd.sourceSeq, repo.id),
      );
    let unresolved = false;
    for (const ref of refs) {
      if (!ref?.startsWith(`${CHECKPOINT_REF_PREFIX}/`)) continue;
      const sha = await this.resolveCommit(repo.rootPath, ref);
      if (sha === cmd.baseCommit) return ref;
      if (!sha) unresolved = true;
    }
    // SHA 固定後に参照が消えた場合、通常の基点であることを確認できなければ開始しない。
    if (
      unresolved &&
      (await this.resolveCommit(
        repo.rootPath,
        cmd.baseRemoteRef || cmd.baseBranch || repo.defaultBaseBranch,
      )) !== cmd.baseCommit
    )
      throw new CommandQueueError(
        "INVALID_STATE",
        "Cannot verify the source checkpoint for Compare",
      );
  }

  private async mergedPrEvidence(
    cmd: Extract<Command, { type: "RecordSubscriptionTrigger" | "RecordSubscriptionPollState" }>,
    contains: GitCheckpointService["containsChange"],
  ): Promise<DecisionContext["mergedPr"]> {
    const subId =
      cmd.type === "RecordSubscriptionTrigger" ? cmd.trigger.subscriptionId : cmd.subscriptionId;
    const subscription = this.state.subscriptions[subId];
    if (subscription?.projectId !== cmd.projectId || subscription.config.source !== "github_pr")
      return;
    const { config } = subscription;
    const watch = getGithubPrOneShotWatch(config);
    if (!watch) return;
    // 監視開始時の期待値や baseline は使わない。変化のないポーリングでは
    // Runner が今回のカーソルを省略し、キューが照合する expectedCursorStateJson に同じ値を渡す。
    const cursor =
      cmd.cursorStateJson === undefined ? cmd.expectedCursorStateJson : cmd.cursorStateJson;
    const observed = parsePrWatchCursor(cursor ?? null)?.head.oid;
    const trigger = cmd.type === "RecordSubscriptionTrigger" ? cmd.trigger : undefined;
    const headOid = trigger?.headOid ?? observed;
    if (
      !isGitOid(headOid) ||
      (observed && observed !== headOid) ||
      (trigger?.prNumber !== undefined && trigger.prNumber !== watch.prNumber)
    )
      return;
    const prUrl = `https://github.com/${config.repo.toLowerCase()}/pull/${watch.prNumber}`;
    const keys = new Set<string>();
    for (const [key, { rootPath, ref }] of prLandingCandidates(this.state, cmd.projectId, prUrl)) {
      if (ref === headOid || (await contains(rootPath, ref, headOid, "pr").catch(() => false)))
        keys.add(key);
    }
    return keys.size ? { prUrl, headOid, keys } : undefined;
  }

  enqueue(input: EnqueueCommandInput): Promise<ExecutedCommandResult> {
    // Git の参照はキューの外で解決し、確定時に最新の兄弟チェックポイント集合と照合する。
    const cmd = input.command;
    const group = this.state.projects[cmd.projectId]?.repoGroupId;
    if (
      group &&
      this.containsChange &&
      (cmd.type === "RecordSubscriptionPollState" || cmd.type === "RecordSubscriptionTrigger") &&
      cmd.prMerged
    ) {
      return this.mergedPrEvidence(cmd, this.containsChange).then((mergedPr) =>
        this.enqueuePrepared(input, mergedPr ? { mergedPr } : undefined),
      );
    }
    if (group && cmd.type === "ObserveRepositoryBase" && this.containsChange) {
      const contains = this.containsChange;
      const repo = this.state.repositories[cmd.repoId];
      const candidates = landingCandidates(this.state, cmd);
      if (repo && candidates.size) {
        const observe = async () => {
          const landedCheckpoints: string[] = [];
          for (const [key, refs] of candidates) {
            for (const ref of refs) {
              if (
                ref === cmd.currentBaseSha ||
                (await contains(repo.rootPath, ref, cmd.currentBaseSha).catch(() => false))
              ) {
                landedCheckpoints.push(key);
                break;
              }
            }
          }
          return this.enqueuePrepared(input, { landedCheckpoints });
        };
        return observe();
      }
    }
    if (group && cmd.type === "StartArena" && HEX_COMMIT_SHA_RE.test(cmd.baseCommit))
      return this.arenaCheckpoint(cmd).then((ref) =>
        this.enqueuePrepared(input, ref ? { arenaCheckpointRef: ref } : undefined),
      );
    if (
      this.checkpointReader &&
      cmd.type === "CompleteTurn" &&
      cmd.endCheckpointRef?.startsWith(`${CHECKPOINT_REF_PREFIX}/`) &&
      group
    ) {
      const wt = this.state.worktrees[cmd.threadId];
      const repo = wt && this.state.repositories[wt.repoId];
      const thread = this.state.threads[cmd.threadId];
      if (wt && repo && thread && canCarryWorkerChanges(thread)) {
        const read = this.checkpointReader;
        const ref = cmd.endCheckpointRef;
        const resolve = this.resolveCommit;
        const baseTarget = wt.baseRemoteRef || wt.baseBranch;
        // 同期例外と Promise の失敗を同じく扱う。確定処理自体の失敗は再試行しない。
        return Promise.resolve()
          .then(async () => {
            // 分岐時の baseCommit は親の変更を含むため、基準ブランチの代替にできない。
            const base =
              resolve && baseTarget ? await resolve(repo.rootPath, baseTarget) : baseTarget;
            if (
              !base &&
              (thread.requiresDetachedWorktree ||
                thread.origin === "fork" ||
                thread.origin === "arena" ||
                (thread.origin === "btw" && btwStartedFromCheckpoint(this.mainDb.reader, thread)))
            )
              throw new Error("Cannot resolve base branch for inherited checkpoint");
            // git diff --no-renames A...B で共通祖先からの変更を旧名・新名ともに照合する。
            return read(repo.rootPath, base || wt.baseCommit, ref);
          })
          .then(
            (paths) => this.enqueuePrepared(input, { checkpointPaths: paths }),
            () =>
              this.enqueuePrepared(input, { checkpointPaths: [], checkpointDiffUnreadable: true }),
          );
      }
    }
    return this.enqueuePrepared(input);
  }

  // 過去のターンからの分岐や Project の復元では、解放済みの差分が再び必要になる。
  private withCheckpointHistory(state: OrchestratorState, cmd: Command, arenaRef?: string) {
    if (!state.projects[cmd.projectId]?.repoGroupId) return state;
    let refs: Set<string>;
    if (
      cmd.type === "ManageLibraryItem" &&
      cmd.target.kind === "project" &&
      cmd.action.kind === "restore"
    ) {
      refs = new Set();
      for (const id of getOrchestratorStateIndex(state).threadIdsByProject.get(cmd.projectId) ??
        []) {
        const ref = retainedCheckpointRef(state, state.threads[id]);
        if (ref) refs.add(ref);
      }
    } else {
      let ref: string | null | undefined;
      if (cmd.type === "ForkThread")
        ref =
          cmd.fromCommit ??
          (cmd.fromSeq === undefined
            ? state.threads[cmd.sourceThreadId]?.latestCheckpointRef
            : undefined);
      else if (cmd.type === "BtwRequested" && (!cmd.readOnly || cmd.fromThreadId))
        ref =
          cmd.fromCommit ??
          (cmd.fromThreadId ? state.threads[cmd.fromThreadId]?.latestCheckpointRef : undefined);
      else if (cmd.type === "StartArena") {
        if (cmd.dedupKey && this.findArenaByDedupKey(cmd.projectId, cmd.dedupKey)) return state;
        ref = arenaRef ?? cmd.baseCommit;
      }
      if (!ref || !writableCheckpointRef(state, ref)) return state;
      refs = new Set([ref]);
    }
    // 手動・quota など差分のない参照も、繰り返し分岐するたびに再検索しない。
    for (const ref of refs) {
      if (state.checkpointPathsByRef[ref] || this.checkpointHistoryMisses.has(ref))
        refs.delete(ref);
    }
    if (!refs.size) return state;
    const restored = readCheckpointPaths(
      { prepareRead: (sql) => this.mainDb.reader.prepare(sql) },
      refs,
    );
    for (const ref of refs) {
      if (restored[ref]) continue;
      this.checkpointHistoryMisses.add(ref);
      if (this.checkpointHistoryMisses.size > MAX_CHECKPOINT_HISTORY_MISSES) {
        const oldest = this.checkpointHistoryMisses.values().next().value;
        if (oldest !== undefined) this.checkpointHistoryMisses.delete(oldest);
      }
    }
    return Object.keys(restored).length
      ? { ...state, checkpointPathsByRef: { ...state.checkpointPathsByRef, ...restored } }
      : state;
  }

  private commandReceipt(commandId: string) {
    const receipt = this.mainDb.getCommandReceipt(commandId);
    const type = receipt?.commandType;
    if (!receipt || (type !== "ReleaseProjectIntake" && type !== "CancelProjectIntakeReservation"))
      return receipt;
    const target = readManualIntakeTarget(this.mainDb.reader, commandId, receipt.resultSeq, type);
    // 所属変更後も初回のグループを使う。照合の根拠がなければ再送を拒否する。
    const repoGroupId = target && this.state.groupDispatchReceipts[target.dispatchId]?.repoGroupId;
    const targetKey =
      target && repoGroupId
        ? getReservedCommandTargetKey({
            type,
            repoGroupId,
            projectId: target.projectId,
            intakeId: target.intakeId,
          })
        : null;
    return { ...receipt, targetKey };
  }

  private enqueuePrepared(
    input: EnqueueCommandInput,
    checkpoint?: Pick<
      DecisionContext,
      | "checkpointPaths"
      | "checkpointDiffUnreadable"
      | "arenaCheckpointRef"
      | "landedCheckpoints"
      | "mergedPr"
    >,
  ): Promise<ExecutedCommandResult> {
    const run = (): ExecutedCommandResult => {
      if (input.source === "external" && this.rejectingExternal) {
        throw new CommandQueueError(
          "SHUTTING_DOWN",
          "Server is shutting down and not accepting new external commands",
        );
      }

      const commandId = input.commandId ?? this.nextId();
      this.assertCommandIdAvailable(commandId, input.command);
      const existingReceipt = this.commandReceipt(commandId);
      if (existingReceipt) {
        checkRepeatedDispatch(this.state, input.command);
        if (!doesReceiptMatchReservedCommand(input.command, existingReceipt, this.state)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
          );
        }
        return {
          commandId,
          command: resolvedGroupCommand(input.command, this.state),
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

      input.handoff?.validate();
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

      const move = input.handoff?.move;
      const execute = () => {
        // MoveChat と SendPrompt の両方が保存できてから状態を公開する。
        // 自律ターンの中断待ちや別クライアントとの競合でも、移動だけを残さない。
        let base = this.state;
        let moveEvents: readonly DomainEvent[] = [];
        if (move) {
          const moveId = `${commandId}:move`;
          this.assertCommandIdAvailable(moveId, move);
          this.assertNoConflictingOperations(move, base);
          const moved = decide(base, move, { now: ts, commandId: moveId, nextId: this.nextId });
          base = moved.nextState;
          if (
            decisionCommand.type !== "SendPrompt" ||
            findPrimaryCoordinatorThread(base, decisionCommand.projectId)?.id !==
              decisionCommand.threadId
          )
            throw new OrchestratorError("NOT_FOUND", "Coordinator not found");
          const saved = this.commitDecisionWithHooks(moveId, move, moved, ts);
          if (saved.duplicate)
            throw new OrchestratorError("ALREADY_EXISTS", "Move command ID already used");
          moveEvents = moved.events;
        }
        base = this.withCheckpointHistory(base, decisionCommand, checkpoint?.arenaCheckpointRef);
        const decision = decide(base, this.validatePrompt(decisionCommand), {
          ...checkpoint,
          ...(decisionCommand.type === "StartIntakeTurn"
            ? {
                intakeBodies: readIntakeBodies(
                  this.mainDb.writer,
                  decisionCommand.projectId,
                  decisionCommand.threadId,
                ),
              }
            : {}),
          now: ts,
          commandId,
          nextId: this.nextId,
          surface: this.surfaceFor(decisionCommand),
          toolDenials: this.toolDenialsFor(decisionCommand),
          routingAvailability: this.routingAvailabilityFor(decisionCommand),
        });
        const commitRes = this.commitDecisionWithHooks(
          commandId,
          decisionCommand,
          decision,
          ts,
          input.beforeCommitHook,
        );
        return {
          decision: move ? { ...decision, events: [...moveEvents, ...decision.events] } : decision,
          commitRes,
        };
      };
      // 採番、イベント保存、スキーマと下書きの更新を同一トランザクションに閉じる。
      const { decision, commitRes } =
        move ||
        decisionCommand.type === "CloseProject" ||
        decisionCommand.type === "StartIntakeTurn" ||
        decisionCommand.type === "ReleaseProjectIntake" ||
        decisionCommand.type === "CancelProjectIntakeReservation" ||
        (decisionCommand.type === "RecordHtmlArtifact" && decisionCommand.surfaceId)
          ? this.mainDb.writer.transaction(execute).immediate()
          : execute();

      const previousState = this.state;
      if (!commitRes.duplicate) {
        const prevState = this.state;
        this.state = decision.nextState;
        this.updateIndexesForEvents(prevState, this.state, decision.events);
      }

      const result: ExecutedCommandResult = {
        commandId,
        command: resolvedGroupCommand(input.command, this.state, decision.events),
        source: input.source,
        duplicate: commitRes.duplicate,
        prevSeq: commitRes.prevSeq,
        seq: commitRes.seq,
        events: commitRes.duplicate ? [] : decision.events,
        outboxEffects: commitRes.duplicate ? [] : decision.outboxEffects,
        ops: commitRes.ops,
        previousState,
        previousThreads: previousState.threads,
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
    // 内部で別の決定を呼ぶ経路も含め、確定するイベントと効果を最後に照合する。
    for (const { threadId } of this.privilegedLocks(this.state)) {
      if (
        decision.events.some(
          (event) =>
            event.eventType === "ThreadStatusChanged" &&
            event.payload.status === "archived" &&
            event.payload.threadId === threadId,
        ) ||
        decision.outboxEffects.some(
          (effect) =>
            effect.effectType === "REMOVE_WORKTREE" && effect.payload.threadId === threadId,
        )
      )
        throw new OrchestratorError("THREAD_BUSY", "Privileged operation in progress.");
    }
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
      const workRequestOps = workRequestChanges(
        this.state,
        decision.nextState,
        decisionCommand.projectId,
        getOrchestratorStateIndex,
      );
      const committed = this.eventSink.commit({
        commandId,
        commandType: decisionCommand.type,
        projectId:
          decisionCommand.type === "CreateProject" && decisionCommand.repoGroupId
            ? "@global"
            : decisionCommand.projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: ts,
        ...(effectiveBeforeCommitHook ? { beforeCommitHook: effectiveBeforeCommitHook } : {}),
      });
      return committed.duplicate || !workRequestOps.length
        ? committed
        : { ...committed, ops: [...committed.ops, ...workRequestOps] };
    } catch (err) {
      rollbackValidator?.();
      throw err;
    }
  }

  enqueueClientCommand(
    commandId: string,
    payload: ClientCommandPayload,
    beforeNormalize?: ((state: OrchestratorState) => void) | ChatHandoff,
    // ファイルシステムで検証した値だけを使い、クライアントの自己申告は受け取らない。
    checkoutIdentity?: string,
    additionalRepositories: NonNullable<CreateProjectCommand["additionalRepositories"]> = [],
    primaryKind: "git" | "folder" = "git",
  ): Promise<ExecutedCommandResult> {
    if (typeof beforeNormalize === "object" && payload.type === "SendPrompt") {
      const command = normalizeClientCommand(
        payload,
        this.state,
        this.nextId,
        this.getInflightMessagesForTurn,
      );
      return this.enqueue({ source: "external", commandId, command, handoff: beforeNormalize });
    }
    const run = (): ExecutedCommandResult => {
      if (this.rejectingExternal) {
        throw new CommandQueueError(
          "SHUTTING_DOWN",
          "Server is shutting down and not accepting new external commands",
        );
      }
      const manual =
        payload.type === "ReleaseProjectIntake" ||
        payload.type === "CancelProjectIntakeReservation";
      const existingReceipt = this.commandReceipt(commandId);
      if (existingReceipt) {
        if (manual && typeof beforeNormalize === "function") beforeNormalize(this.state);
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
        checkRepeatedDispatch(this.state, duplicateCommand);
        if (!doesReceiptMatchReservedCommand(duplicateCommand, existingReceipt, this.state)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
          );
        }
        return {
          commandId,
          command: resolvedGroupCommand(duplicateCommand, this.state),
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
      if (!manual && typeof beforeNormalize === "function") {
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
          resolveTurnEndSeq: (pid, tid, turnId) => this.mainDb.resolveTurnEndSeq(pid, tid, turnId),
          checkoutIdentity,
          additionalRepositories,
          primaryKind,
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

      const execute = () => {
        if (manual && typeof beforeNormalize === "function") beforeNormalize(this.state);
        const base = this.withCheckpointHistory(this.state, decisionCommand);
        const decision = decide(base, this.validatePrompt(decisionCommand), {
          surface: this.surfaceFor(decisionCommand),
          toolDenials: this.toolDenialsFor(decisionCommand),
          routingAvailability: this.routingAvailabilityFor(decisionCommand),
          now: ts,
          commandId,
          nextId: this.nextId,
        });

        const commitRes = this.commitDecisionWithHooks(commandId, decisionCommand, decision, ts);
        return { decision, commitRes };
      };
      const { decision, commitRes } =
        command.type === "CloseProject" || manual
          ? this.mainDb.writer.transaction(execute).immediate()
          : execute();

      const previousState = this.state;
      if (!commitRes.duplicate) {
        const prevState = this.state;
        this.state = decision.nextState;
        this.updateIndexesForEvents(prevState, this.state, decision.events);
      }

      const result: ExecutedCommandResult = {
        commandId,
        command: resolvedGroupCommand(command, this.state, decision.events),
        source: "external",
        duplicate: commitRes.duplicate,
        prevSeq: commitRes.prevSeq,
        seq: commitRes.seq,
        events: commitRes.duplicate ? [] : decision.events,
        outboxEffects: commitRes.duplicate ? [] : decision.outboxEffects,
        ops: commitRes.ops,
        previousState,
        previousThreads: previousState.threads,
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
