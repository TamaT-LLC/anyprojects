import type {
  ClientCommandPayload,
  Command,
  DomainEvent,
  OutboxEffect,
  ProjectionOp,
} from "@anyprojects/contracts";
import { ulid } from "ulid";
import type { EventSink, EventSinkCommitResult } from "../db/event-sink.js";
import type { MainDb } from "../db/main-db.js";
import { normalizeBranchName } from "../git/worktree.js";
import {
  decide,
  isTurnActive,
  OrchestratorError,
  type OrchestratorState,
} from "../orchestrator/state-machine.js";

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

export interface CommandQueueOptions {
  readonly mainDb: MainDb;
  readonly eventSink: EventSink;
  readonly now?: () => number;
  readonly nextId?: () => string;
  readonly getInflightMessagesForTurn?: InflightMessagesProvider;
}

/**
 * Normalizes a UI/RPC ClientCommandPayload into a canonical server Command.
 */
export function normalizeClientCommand(
  payload: ClientCommandPayload,
  state: OrchestratorState,
  nextId: () => string,
  getInflightMessagesForTurn?: InflightMessagesProvider,
): Command {
  switch (payload.type) {
    case "CreateProject": {
      return {
        type: "CreateProject",
        projectId: payload.projectId ?? nextId(),
        repoId: payload.repoId ?? nextId(),
        primaryThreadId: payload.primaryThreadId ?? nextId(),
        name: payload.name,
        rootPath: payload.rootPath,
        defaultBaseBranch: payload.defaultBaseBranch ?? "main",
        defaultCoordinatorEngine: payload.defaultCoordinatorEngine ?? "claude",
        defaultWorkerEngine: payload.defaultWorkerEngine ?? "codex",
      };
    }

    case "CreateThread": {
      const project = state.projects[payload.projectId];
      const defaultEngine = project?.defaultWorkerEngine ?? "claude";
      return {
        type: "CreateThread",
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
        const activeTurn = Object.values(state.turns).find(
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
      return {
        type: "BtwRequested",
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
        ...(fromThread?.latestCheckpointRef ? { fromCommit: fromThread.latestCheckpointRef } : {}),
        ...(payload.readOnly !== undefined ? { readOnly: payload.readOnly } : {}),
        ...(payload.selectedWorkerThreadId !== undefined
          ? { selectedWorkerThreadId: payload.selectedWorkerThreadId }
          : {}),
      };
    }

    case "ForkThread": {
      const sourceThread = state.threads[payload.sourceThreadId];
      return {
        type: "ForkThread",
        projectId: payload.projectId,
        sourceThreadId: payload.sourceThreadId,
        newThreadId: nextId(),
        taskId: nextId(),
        ...(payload.fromSeq !== undefined ? { fromSeq: payload.fromSeq } : {}),
        ...(sourceThread?.latestCheckpointRef
          ? { fromCommit: sourceThread.latestCheckpointRef }
          : {}),
        ...(payload.engine !== undefined ? { engine: payload.engine } : {}),
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
        ...(payload.title !== undefined ? { title: payload.title } : {}),
      };
    }

    case "StartArena": {
      const sourceThread = state.threads[payload.sourceThreadId];
      const normalizedBaseBranch =
        typeof payload.baseBranch === "string" ? normalizeBranchName(payload.baseBranch) : "";
      const hasExplicitBaseBranch = normalizedBaseBranch.length > 0;
      const baseCommit = hasExplicitBaseBranch
        ? ""
        : (sourceThread?.latestCheckpointRef ??
          state.worktrees[payload.sourceThreadId]?.baseCommit ??
          "");
      const contextVersion = state.sharedContextByProject[payload.projectId]?.overallVersion ?? 0;
      const workerThreadIds = payload.engines.map(() => nextId());
      const initialTurnIds = payload.engines.map(() => nextId());
      const initialUserMessageIds = payload.engines.map(() => nextId());
      const taskIds = payload.engines.map(() => nextId());
      return {
        type: "StartArena",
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
        ...(hasExplicitBaseBranch ? { baseBranch: normalizedBaseBranch } : {}),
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

    case "UpdateProjectSettings": {
      return {
        type: "UpdateProjectSettings",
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
      };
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

  constructor(options: CommandQueueOptions) {
    this.mainDb = options.mainDb;
    this.eventSink = options.eventSink;
    this.now = options.now ?? (() => Date.now());
    this.nextId = options.nextId ?? (() => ulid());
    this.getInflightMessagesForTurn = options.getInflightMessagesForTurn;
    this.state = this.mainDb.readOrchestratorState();
  }

  setInflightMessagesProvider(provider: InflightMessagesProvider): void {
    this.getInflightMessagesForTurn = provider;
  }

  getState(): OrchestratorState {
    return this.state;
  }

  reloadStateFromDb(): OrchestratorState {
    this.state = this.mainDb.readOrchestratorState();
    return this.state;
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

  private assertThreadNotBeingAdopted(command: Command, state: OrchestratorState): void {
    if (command.type === "SendPrompt" && this.adoptingThreads.has(command.threadId)) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Thread ${command.threadId} is currently being adopted as an Arena winner`,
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
      const activeTurn = Object.values(this.state.turns).find(
        (t) => t.threadId === winnerThreadId && isTurnActive(t.status),
      );
      if (activeTurn) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt Arena winner ${winnerThreadId} while turn ${activeTurn.id} is still active (${activeTurn.status})`,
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

  enqueue(input: EnqueueCommandInput): Promise<ExecutedCommandResult> {
    const run = (): ExecutedCommandResult => {
      if (input.source === "external" && this.rejectingExternal) {
        throw new CommandQueueError(
          "SHUTTING_DOWN",
          "Server is shutting down and not accepting new external commands",
        );
      }

      this.assertThreadNotBeingAdopted(input.command, this.state);

      const commandId = input.commandId ?? this.nextId();
      const ts = this.now();

      const decision = decide(this.state, input.command, {
        now: ts,
        commandId,
        nextId: this.nextId,
      });

      const commitRes: EventSinkCommitResult = this.eventSink.commit({
        commandId,
        commandType: input.command.type,
        projectId: input.command.projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: ts,
        ...(input.beforeCommitHook
          ? {
              beforeCommitHook: () => input.beforeCommitHook?.(decision.nextState, decision.events),
            }
          : {}),
      });

      if (!commitRes.duplicate) {
        this.state = decision.nextState;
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

  enqueueClientCommand(
    commandId: string,
    payload: ClientCommandPayload,
    beforeNormalize?: (state: OrchestratorState) => void,
  ): Promise<ExecutedCommandResult> {
    const run = (): ExecutedCommandResult => {
      if (this.rejectingExternal) {
        throw new CommandQueueError(
          "SHUTTING_DOWN",
          "Server is shutting down and not accepting new external commands",
        );
      }
      if (beforeNormalize) {
        beforeNormalize(this.state);
      }
      const command = normalizeClientCommand(
        payload,
        this.state,
        this.nextId,
        this.getInflightMessagesForTurn,
      );
      this.assertThreadNotBeingAdopted(command, this.state);
      const ts = this.now();

      const decision = decide(this.state, command, {
        now: ts,
        commandId,
        nextId: this.nextId,
      });

      const commitRes = this.eventSink.commit({
        commandId,
        commandType: command.type,
        projectId: command.projectId,
        events: decision.events,
        outboxEffects: decision.outboxEffects,
        now: ts,
      });

      if (!commitRes.duplicate) {
        this.state = decision.nextState;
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
