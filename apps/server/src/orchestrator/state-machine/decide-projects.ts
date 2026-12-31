import {
  ALL_ROUTING_PRESETS,
  ALL_ROUTING_SLOTS,
  BUILTIN_EXECUTION_PROFILES,
  CHAT_SCOPE,
  type Command,
  chatTitle,
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  type DomainEvent,
  isAutonomousTurnLimitEnabled,
  isEngineAccountOverridesPatch,
  isHidden,
  isPermissionMode,
  isTrashExpired,
  isValidAutonomousTurnLimit,
  LIBRARY_NAME_MAX_LENGTH,
  type LibraryState,
  type ManageLibraryItemCommand,
  type MessageItem,
  mergeEngineAccountOverrides,
  mirroredSlotProfileId,
  newConversation,
  normalizeWorktreeCopyPaths,
  type OutboxEffect,
  type Project,
  type ProjectRepository,
  parseSlotRouteOverrideInput,
  type RoutingPreset,
  type RoutingSlot,
  resolveProjectRepairSettings,
  resolveSlotPin,
  type SlotRouteOverride,
  slotRouteOverridesFromProfiles,
  type Thread,
  TRASH_RETENTION_MS,
  type Turn,
  toSlotRouteOverride,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import { emitInvalidateDecision, hasInflightVerificationForThread } from "../evidence.js";
import { isWorkerThreadAdopted } from "./adoption.js";
import { applyEventsToState, applyEventToState, finalizeDecision } from "./apply-events.js";
import { launchReadyPlansForProject } from "./plan-execution.js";
import { findRoutingRecommendationTarget, pendingRoutingRecommendations } from "./routing.js";
import {
  executionRouteOf,
  findActiveTurnForThread,
  findAssignedTask,
  findPrimaryCoordinatorThread,
  getNextOrdinal,
  getNextTurnOrdinal,
  isChatId,
  makeThreadStatusEvent,
  orderedCandidateIds,
  sameCheckout,
  selectRepository,
  validateRepository,
} from "./state-helpers.js";
import { getStateIndex, type StateIndex } from "./state-index.js";
import {
  type Decide,
  type DecisionContext,
  type DecisionResult,
  ENGINE_PRIORITY_ORDER,
  type OrchestratorState,
} from "./types.js";

function chatMoveEvents(
  state: OrchestratorState,
  thread: Thread,
  target: string,
  ctx: DecisionContext,
): DomainEvent[] {
  const { projectId, id: threadId } = thread;
  const base = {
    repoId: null,
    aggregateKind: "thread" as const,
    aggregateId: threadId,
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  };
  return [
    { ...base, eventId: ctx.nextId(), projectId, eventType: "ChatLeft", payload: { threadId } },
    {
      ...base,
      eventId: ctx.nextId(),
      projectId: target,
      eventType: "ChatMoved",
      payload: {
        threadId,
        previousProjectId: projectId === CHAT_SCOPE ? null : projectId,
        // 未所属の会話は所属後も引き継ぐ。離脱時は元の Project の情報を再注入しない。
        chatContextStart:
          projectId === CHAT_SCOPE
            ? (thread.chatContextStart ?? 0)
            : getNextOrdinal(state, threadId),
      },
    },
  ];
}

function isThreadUnfinished(state: OrchestratorState, index: StateIndex, thread: Thread): boolean {
  return (
    thread.status === "running" ||
    thread.status === "queued" ||
    thread.status === "awaiting_permission" ||
    Boolean(state.pendingHandoverByThread[thread.id]) ||
    (index.activeTurnIdsByThread.get(thread.id)?.size ?? 0) > 0 ||
    (index.pendingPermissionsByThread.get(thread.id)?.size ?? 0) > 0 ||
    (index.pendingElicitationsByThread.get(thread.id)?.size ?? 0) > 0 ||
    (index.pendingFailoversByThread.get(thread.id)?.size ?? 0) > 0
  );
}

function buildCreateProjectEvent(
  state: OrchestratorState,
  command: Extract<Command, { type: "CreateProject" }>,
  ctx: DecisionContext,
): DomainEvent {
  if (
    typeof command.projectId !== "string" ||
    !command.projectId ||
    command.projectId === CHAT_SCOPE
  ) {
    throw new OrchestratorError("INVALID_STATE", "Reserved project ID");
  }
  if (state.projects[command.projectId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Project ${command.projectId} already exists`);
  }
  const worktreeCopyPaths = normalizeWorktreeCopyPaths(
    command.worktreeCopyPaths === undefined ? [] : command.worktreeCopyPaths,
  );
  if (!worktreeCopyPaths)
    throw new OrchestratorError("INVALID_STATE", "Invalid worktree copy paths");
  const project: Project = {
    worktreeCopyPaths,
    id: command.projectId,
    name: command.name,
    defaultCoordinatorEngine: command.defaultCoordinatorEngine,
    defaultWorkerEngine: command.defaultWorkerEngine,
    autoFailoverEnabled: false,
    maxConcurrentWorkers: 4,
    maxAutonomousTurns: DEFAULT_MAX_AUTONOMOUS_TURNS,
    worktreeSetupScript: command.worktreeSetupScript ?? null,
    routingPreset: "balanced",
    requireIndependentReview: true,
    autoRepairEnabled: false,
    maxRepairAttempts: 2,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
  if (!project.name.trim() || state.threads[command.primaryThreadId]) {
    throw new OrchestratorError("INVALID_STATE", "Provide a project name and a unique thread ID");
  }
  const repository: ProjectRepository | null = command.rootPath
    ? {
        kind: command.primaryKind ?? "git",
        id: command.repoId ?? ctx.nextId(),
        projectId: command.projectId,
        rootPath: command.rootPath,
        ...(command.checkoutIdentity ? { checkoutIdentity: command.checkoutIdentity } : {}),
        defaultBaseBranch:
          command.primaryKind === "folder" ? "" : (command.defaultBaseBranch ?? "main"),
        isPrimary: true,
      }
    : null;
  if (repository) validateRepository(state, repository);
  const primaryThread = newConversation(
    {
      id: command.primaryThreadId,
      projectId: command.projectId,
      role: "coordinator",
      title: "Coordinator",
      preferredEngine: command.defaultCoordinatorEngine,
    },
    ctx.now,
  );
  return {
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: repository?.id ?? null,
    aggregateKind: "project",
    aggregateId: command.projectId,
    eventType: "ProjectCreated",
    eventVersion: repository ? 1 : 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { project, repository, primaryThread },
  };
}

/** Git の有無にかかわらず、セッションの終了と管理下の作業場所の削除を予約する。 */
export function makeWorktreeRemovalEffect(
  state: OrchestratorState,
  ctx: DecisionContext,
  projectId: string,
  threadId: string,
  preserveBranch: boolean,
): OutboxEffect {
  const thread = state.threads[threadId];
  const wt = state.worktrees[threadId];
  const repoId =
    wt?.repoId ?? (thread?.requiresWorktree || thread?.latestCheckpointRef ? thread.repoId : null);
  return {
    id: ctx.nextId(),
    projectId,
    effectType: "REMOVE_WORKTREE",
    idempotencyClass: "idempotent",
    payload:
      !repoId || state.repositories[repoId]?.kind === "folder" || thread?.role === "chat"
        ? { threadId, repoId: null }
        : {
            threadId,
            repoId,
            force: true,
            preserveBranch,
            ...(!preserveBranch && wt?.branchName ? { branchName: wt.branchName } : {}),
            ...(wt?.worktreePath ? { worktreePath: wt.worktreePath } : {}),
          },
  };
}

export function decideLibraryChange(
  state: OrchestratorState,
  command: ManageLibraryItemCommand,
  ctx: DecisionContext,
): DecisionResult {
  const { projectId, target, action, expectedVersion } = command;
  if (typeof projectId !== "string" || !projectId || !target || !action)
    throw new OrchestratorError("INVALID_STATE", "Choose a thread or project and an action.");
  const project = Object.hasOwn(state.projects, projectId) ? state.projects[projectId] : undefined;
  const subject =
    (target.kind === "worker" || target.kind === "chat") && typeof target.threadId === "string"
      ? state.threads[target.threadId]
      : undefined;
  const arena =
    target.kind === "arena" && typeof target.arenaGroupId === "string"
      ? state.arenas[target.arenaGroupId]
      : undefined;
  if (target.kind === "arena") {
    if (!project || isHidden(project) || !arena || arena.projectId !== projectId)
      throw new OrchestratorError("NOT_FOUND", "Comparison not found.");
  } else if (target.kind === "project") {
    if (!project) throw new OrchestratorError("NOT_FOUND", "Project not found.");
  } else if (
    (target.kind !== "chat" && target.kind !== "worker") ||
    subject?.role !== target.kind ||
    subject.projectId !== projectId ||
    ((target.kind === "worker" || projectId !== CHAT_SCOPE) && (!project || isHidden(project)))
  ) {
    throw new OrchestratorError("NOT_FOUND", "This thread is no longer here.");
  }

  const current = arena ?? subject ?? project;
  if (!current || (current.library && isTrashExpired(current.library, ctx.now)))
    throw new OrchestratorError("NOT_FOUND", "This item is no longer available.");
  if (expectedVersion !== (current.library?.version ?? 0))
    throw new OrchestratorError("VERSION_CONFLICT", "This item changed. Reopen the menu.");

  if (
    target.kind === "worker" &&
    action.kind !== "trash" &&
    action.kind !== "restore" &&
    action.kind !== "delete"
  )
    throw new OrchestratorError("INVALID_STATE", "Unsupported worker library action.");
  if (arena) {
    if (action.kind === "trash") {
      if (isHidden(arena) || (arena.status !== "adopted" && arena.status !== "discarded"))
        throw new OrchestratorError("INVALID_STATE", "Finish or discard this comparison first.");
    } else if (
      (action.kind !== "restore" && action.kind !== "delete") ||
      arena.library?.status !== "trashed"
    )
      throw new OrchestratorError("INVALID_STATE", "Invalid comparison library action.");
  }
  let name = arena?.title ?? subject?.title ?? project?.name ?? "";
  let status: LibraryState["status"] = "active";
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (action.kind === "delete") {
    if (current.library?.status !== "trashed")
      throw new OrchestratorError("INVALID_STATE", "Move this item to trash first.");
    status = "trashed";
    const ids = subject
      ? [subject.id]
      : target.kind === "project"
        ? getStateIndex(state).threadIdsByProject.get(projectId)
        : undefined;
    for (const id of ids ?? []) {
      const thread = state.threads[id];
      if (!thread || thread.role === "coordinator" || id.startsWith("triage:")) continue;
      // 完全削除ではアーカイブ後に残した復旧用チェックポイントも回収する。
      outboxEffects.push(makeWorktreeRemovalEffect(state, ctx, projectId, id, false));
    }
  } else if (action.kind === "restore") {
    if (target.kind === "worker" && current.library?.status !== "trashed")
      throw new OrchestratorError("INVALID_STATE", "Worker is not in trash.");
    if (!isHidden(current))
      throw new OrchestratorError("INVALID_STATE", "This item is already in the sidebar.");
  } else if (
    isHidden(current) &&
    !(action.kind === "trash" && current.library?.status === "archived")
  ) {
    throw new OrchestratorError("INVALID_STATE", "Restore this item first.");
  } else if (action.kind === "rename") {
    name = typeof action.name === "string" ? action.name.trim() : "";
    if (
      !name ||
      name.length > LIBRARY_NAME_MAX_LENGTH ||
      /[\r\n]/.test(name) ||
      name.includes("\0")
    )
      throw new OrchestratorError("INVALID_STATE", "Enter a valid, single-line name.");
  } else if (arena && action.kind === "trash") {
    status = "trashed";
  } else if (action.kind === "archive" || action.kind === "trash") {
    const index = getStateIndex(state);
    if (subject) {
      if (
        target.kind === "worker" &&
        (action.kind !== "trash" || subject.status !== "archived" || isHidden(subject))
      )
        throw new OrchestratorError("INVALID_STATE", "Archive this worker first.");
      if (isThreadUnfinished(state, index, subject)) {
        throw new OrchestratorError(
          "THREAD_BUSY",
          "Finish running work and resolve pending requests first.",
        );
      }
    } else {
      const projectThreadIds = index.threadIdsByProject.get(projectId);
      if (projectThreadIds) {
        for (const tid of projectThreadIds) {
          const thread = state.threads[tid];
          if (thread && isThreadUnfinished(state, index, thread)) {
            throw new OrchestratorError(
              "THREAD_BUSY",
              "Finish running work and resolve pending requests first.",
            );
          }
        }
      }
    }
    status = action.kind === "archive" ? "archived" : "trashed";
    if (action.kind === "trash" && !subject) {
      if (action.chats !== "keep" && action.chats !== "trash")
        throw new OrchestratorError("INVALID_STATE", "Choose what to do with the project's chats.");
      // プロジェクトごと隠せば、復元時に個別のアーカイブ状態や期限もそのまま戻る。
      // 残す場合だけ所属を外す。通常の移動と同じ境界でセッションを切り替える。
      if (action.chats === "keep") {
        const projectThreadIds = index.threadIdsByProject.get(projectId);
        if (projectThreadIds) {
          const chatsToKeep: Thread[] = [];
          for (const tid of projectThreadIds) {
            const thread = state.threads[tid];
            if (
              thread &&
              thread.role === "chat" &&
              !thread.id.startsWith("triage:") &&
              !(thread.library && isTrashExpired(thread.library, ctx.now))
            ) {
              chatsToKeep.push(thread);
            }
          }
          if (chatsToKeep.length > 1) {
            chatsToKeep.sort(
              (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            );
          }
          for (const thread of chatsToKeep) {
            events.push(...chatMoveEvents(state, thread, CHAT_SCOPE, ctx));
          }
        }
      }
    }
  } else {
    throw new OrchestratorError("INVALID_STATE", "Unknown library action.");
  }

  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: arena ? "arena" : subject ? "thread" : "project",
    aggregateId: current.id,
    eventType: "LibraryItemChanged",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      operation: action.kind,
      target:
        target.kind === "project"
          ? { kind: "project" }
          : target.kind === "arena"
            ? { kind: "arena", arenaGroupId: target.arenaGroupId }
            : { kind: target.kind, threadId: target.threadId },
      name,
      library: {
        status,
        version: expectedVersion + 1,
        changedAt: action.kind === "delete" ? ctx.now - TRASH_RETENTION_MS : ctx.now,
      },
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function assertChatFinished(state: OrchestratorState, chat: Thread): void {
  const index = getStateIndex(state);
  if (isThreadUnfinished(state, index, chat))
    throw new OrchestratorError(
      "THREAD_BUSY",
      "Finish the turn and resolve pending requests before moving this chat.",
    );
}

function assertChatCanMove(state: OrchestratorState, chat: Thread): void {
  assertChatFinished(state, chat);
  if (chat.projectId === CHAT_SCOPE) return;
  const index = getStateIndex(state);
  const projectThreadIds = index.threadIdsByProject.get(chat.projectId);
  if (!projectThreadIds) return;
  for (const tid of projectThreadIds) {
    const t = state.threads[tid];
    if (
      t &&
      t.role === "worker" &&
      (t.status === "running" ||
        t.status === "queued" ||
        t.status === "awaiting_permission" ||
        (index.activeTurnIdsByThread.get(t.id)?.size ?? 0) > 0 ||
        Boolean(state.pendingHandoverByThread[t.id]))
    ) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        "Wait for this project's workers to finish before moving the chat.",
      );
    }
  }
}

export function decideStartChat(
  state: OrchestratorState,
  command: Extract<Command, { type: "StartChat" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { projectId, threadId, turnId, userMessageId, engine } = command;
  if (
    projectId !== CHAT_SCOPE &&
    (typeof projectId !== "string" || !Object.hasOwn(state.projects, projectId))
  )
    throw new OrchestratorError("NOT_FOUND", "Project not found");
  if (
    !isChatId(threadId) ||
    !isChatId(turnId) ||
    !isChatId(userMessageId) ||
    !ENGINE_PRIORITY_ORDER.includes(engine) ||
    typeof command.text !== "string" ||
    (!command.text.trim() && !command.attachments?.length) ||
    (command.model !== undefined && typeof command.model !== "string") ||
    (command.effort !== undefined && typeof command.effort !== "string")
  )
    throw new OrchestratorError("INVALID_STATE", "Specify a message, engine and valid chat IDs");
  if (state.threads[threadId]) throw new OrchestratorError("ALREADY_EXISTS", "Chat already exists");
  const text = command.text.trim();
  const thread: Thread = {
    ...newConversation(
      {
        id: threadId,
        projectId,
        role: "chat",
        title: chatTitle(text || command.attachments?.[0]?.name || ""),
        preferredEngine: engine,
      },
      ctx.now,
    ),
    preferredModel: command.model?.trim() || null,
    preferredEffort: command.effort?.trim() || null,
  };
  const activeTurn = findActiveTurnForThread(state, threadId);
  if (activeTurn) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Thread ${threadId} already has active turn ${activeTurn.id} (${activeTurn.status})`,
    );
  }
  if (state.turns[turnId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Turn ${turnId} already exists`);
  }
  if (state.messages[userMessageId]) {
    throw new OrchestratorError("ALREADY_EXISTS", `Message ${userMessageId} already exists`);
  }
  const created: DomainEvent = {
    eventId: ctx.nextId(),
    projectId,
    repoId: null,
    aggregateKind: "thread",
    aggregateId: threadId,
    eventType: "ThreadCreated",
    eventVersion: 2,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { thread },
  };
  // 最初の発話にも通常のターン状態機械と at-most-once 制約を適用する (単一 applyEventsToState パスで確定)。
  const ordinal = getNextOrdinal(state, threadId);
  const turn: Turn = {
    ...(command.learnMode === true ? { learnMode: true } : {}),
    id: turnId,
    threadId,
    engineSessionId: null,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "requested",
    ordinal: getNextTurnOrdinal(state, threadId),
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    ...executionRouteOf(thread),
    startedAt: ctx.now,
    endedAt: null,
  };
  const userMessage: MessageItem = {
    ...(command.attachments?.length ? { attachments: command.attachments } : {}),
    kind: "message",
    id: userMessageId,
    threadId,
    turnId,
    role: "user",
    status: "complete",
    text,
    ordinal,
    createdAt: ctx.now,
  };
  events.push(
    created,
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "TurnRequested",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { turn, userMessage },
    },
    {
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "turn",
      aggregateId: turn.id,
      eventType: "MessageStarted",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { item: userMessage, ordinal },
    },
    makeThreadStatusEvent(ctx, projectId, threadId, "running"),
  );
  outboxEffects.push({
    id: ctx.nextId(),
    projectId,
    effectType: "START_TURN",
    idempotencyClass: "at-most-once",
    payload: {
      threadId,
      turnId,
      userMessageId,
      text,
    },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideMoveChat(
  state: OrchestratorState,
  command: Extract<Command, { type: "MoveChat" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { threadId, projectId, destination } = command;
  const thread = state.threads[threadId];
  if (typeof threadId !== "string" || thread?.role !== "chat" || thread.projectId !== projectId)
    throw new OrchestratorError("NOT_FOUND", "This chat is no longer here");
  if (command.expectedRevision !== undefined && command.expectedRevision !== thread.revision)
    throw new OrchestratorError("VERSION_CONFLICT", "Chat changed. Reopen the move menu.");
  assertChatCanMove(state, thread);
  if (
    !destination ||
    (destination.kind !== "project" && destination.kind !== "new" && destination.kind !== "unfiled")
  )
    throw new OrchestratorError("INVALID_STATE", "Choose a chat destination");
  const target = destination.kind === "unfiled" ? CHAT_SCOPE : destination.projectId;
  if (
    typeof target !== "string" ||
    target === projectId ||
    (destination.kind !== "unfiled" && (!target || target === CHAT_SCOPE))
  )
    throw new OrchestratorError("INVALID_STATE", "Choose a different destination");
  if (destination.kind === "new") {
    if (
      !isChatId(destination.projectId) ||
      !isChatId(destination.primaryThreadId) ||
      typeof destination.name !== "string"
    )
      throw new OrchestratorError("INVALID_STATE", "Invalid project details");
    events.push(
      buildCreateProjectEvent(
        state,
        {
          type: "CreateProject",
          projectId: target,
          primaryThreadId: destination.primaryThreadId,
          name: destination.name.trim(),
          defaultCoordinatorEngine: thread.preferredEngine,
          defaultWorkerEngine: "codex",
        },
        ctx,
      ),
    );
  } else if (
    destination.kind === "project" &&
    (!Object.hasOwn(state.projects, target) || isHidden(state.projects[target]))
  ) {
    throw new OrchestratorError("NOT_FOUND", "Destination project not found");
  }
  events.push(...chatMoveEvents(state, thread, target, ctx));
  return finalizeDecision(state, events, outboxEffects);
}

export function decideCreateProject(
  state: OrchestratorState,
  command: Extract<Command, { type: "CreateProject" }>,
  ctx: DecisionContext,
  decide: Decide,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const created = buildCreateProjectEvent(state, command, ctx);
  events.push(created);
  let nextState = applyEventToState(state, created);
  for (const repository of command.additionalRepositories ?? []) {
    const attached = decide(
      nextState,
      {
        type: "AttachRepository",
        projectId: command.projectId,
        repoId: ctx.nextId(),
        defaultBaseBranch: command.defaultBaseBranch ?? "main",
        ...repository,
      },
      ctx,
    );
    events.push(...attached.events);
    nextState = attached.nextState;
  }
  return { events, nextState, outboxEffects };
}

export function decideRepositoryChange(
  state: OrchestratorState,
  command: Extract<
    Command,
    {
      type:
        | "AttachRepository"
        | "DetachRepository"
        | "SetFolderSharedWrite"
        | "SetPrimaryRepository";
    }
  >,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const { projectId } = command;
  if (!state.projects[projectId]) throw new OrchestratorError("NOT_FOUND", "Project not found");
  const index = getStateIndex(state);
  const previousId = selectRepository(state, projectId)?.id ?? null;
  let primaryRepoId = previousId;
  let repository: ProjectRepository;
  if (command.type === "AttachRepository") {
    let prior: ProjectRepository | undefined;
    const detachedIds = index.detachedRepoIdsByProject.get(projectId);
    if (detachedIds) {
      for (const rid of orderedCandidateIds(state.detachedRepositories, detachedIds)) {
        const candidate = state.detachedRepositories[rid];
        if (candidate && sameCheckout(candidate, command)) {
          prior = candidate;
          break;
        }
      }
    }
    repository = {
      id: prior?.id ?? command.repoId,
      projectId,
      rootPath: command.rootPath,
      ...(command.checkoutIdentity ? { checkoutIdentity: command.checkoutIdentity } : {}),
      kind: command.kind ?? "git",
      defaultBaseBranch: command.kind === "folder" ? "" : command.defaultBaseBranch,
      isPrimary: previousId === null,
    };
    validateRepository(state, repository);
    if (repository.isPrimary) primaryRepoId = repository.id;
  } else {
    const selected =
      typeof command.repoId === "string" ? state.repositories[command.repoId] : undefined;
    if (!selected || selected.projectId !== projectId) {
      throw new OrchestratorError("NOT_FOUND", "Repository not found in this project");
    }
    repository = selected;
    if (command.type === "SetFolderSharedWrite") {
      if (selected.kind !== "folder" || typeof command.sharedWrite !== "boolean")
        throw new OrchestratorError("INVALID_INPUT", "Expected a local folder and a boolean");
      repository = { ...selected, sharedWrite: command.sharedWrite };
    } else if (command.type === "SetPrimaryRepository") {
      primaryRepoId = selected.id;
    } else {
      const projectThreadIds = index.threadIdsByProject.get(projectId);
      if (projectThreadIds) {
        for (const tid of projectThreadIds) {
          const t = state.threads[tid];
          if (
            t?.role !== "worker" ||
            (t.repoId !== selected.id &&
              (t.readOnly || !t.additionalWriteRepoIds?.includes(selected.id)))
          ) {
            continue;
          }
          const arenaStatus = t.arenaGroupId ? state.arenas[t.arenaGroupId]?.status : undefined;
          if (
            (index.activeTurnIdsByThread.get(t.id)?.size ?? 0) > 0 ||
            t.status === "queued" ||
            t.status === "awaiting_permission" ||
            arenaStatus === "running" ||
            arenaStatus === "ready"
          ) {
            throw new OrchestratorError(
              "INVALID_STATE",
              "Finish pending work or comparisons before disconnecting this repository",
            );
          }
        }
      }
      if (selected.isPrimary) {
        let nextPrimary: string | null = null;
        const projectRepoIds = index.repoIdsByProject.get(projectId);
        if (projectRepoIds) {
          for (const rid of projectRepoIds) {
            if (rid !== selected.id && (nextPrimary === null || rid < nextPrimary)) {
              nextPrimary = rid;
            }
          }
        }
        primaryRepoId = nextPrimary;
      }
    }
  }
  const resetCoordinatorIds: string[] = [];
  if (previousId !== primaryRepoId) {
    const coordIds = index.coordinatorThreadIdsByProject.get(projectId);
    if (coordIds) {
      for (const cid of orderedCandidateIds(state.threads, coordIds)) {
        if (findActiveTurnForThread(state, cid)) {
          throw new OrchestratorError(
            "INVALID_STATE",
            "Wait for Main chat to finish before changing its repository",
          );
        }
        resetCoordinatorIds.push(cid);
      }
    }
  }
  events.push({
    eventId: ctx.nextId(),
    projectId,
    repoId: repository.id,
    aggregateKind: "project",
    aggregateId: projectId,
    eventType:
      command.type === "AttachRepository"
        ? "RepositoryAttached"
        : command.type === "DetachRepository"
          ? "RepositoryDetached"
          : command.type === "SetFolderSharedWrite"
            ? "FolderSharedWriteChanged"
            : "PrimaryRepositoryChanged",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { repository, primaryRepoId, resetCoordinatorIds },
  });
  return finalizeDecision(state, events, outboxEffects);
}

export function decideTrashPastArenas(
  state: OrchestratorState,
  command: Extract<Command, { type: "TrashPastArenas" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const { projectId, arenaGroupIds: ids } = command;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)))
    throw new OrchestratorError("INVALID_STATE", "Invalid comparison IDs.");

  const arenas = ids
    ? [...new Set(ids)].map((id) => {
        const arena = state.arenas[id];
        if (arena?.projectId !== projectId)
          throw new OrchestratorError("NOT_FOUND", "Comparison not found.");
        if (arena.status !== "adopted" && arena.status !== "discarded")
          throw new OrchestratorError("INVALID_STATE", "Finish or discard this comparison first.");
        return arena;
      })
    : Object.values(state.arenas)
        .filter(
          (t) => t.projectId === projectId && (t.status === "adopted" || t.status === "discarded"),
        )
        .sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  for (const arena of arenas) {
    if (isHidden(arena)) continue;
    events.push({
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "arena",
      aggregateId: arena.id,
      eventType: "LibraryItemChanged",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        operation: "trash",
        target: { kind: "arena", arenaGroupId: arena.id },
        name: arena.title,
        library: {
          status: "trashed",
          changedAt: ctx.now,
          version: (arena.library?.version ?? 0) + 1,
        },
      },
    });
  }
  return finalizeDecision(state, events, []);
}

export function decideTrashArchivedWorkers(
  state: OrchestratorState,
  command: Extract<Command, { type: "TrashArchivedWorkers" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const { projectId, workerThreadIds: ids } = command;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)))
    throw new OrchestratorError("INVALID_STATE", "Invalid worker IDs.");
  const index = getStateIndex(state);
  const workers = ids
    ? [...new Set(ids)].map((id) => {
        const worker = state.threads[id];
        if (worker?.role !== "worker" || worker.projectId !== projectId)
          throw new OrchestratorError("NOT_FOUND", "Worker not found.");
        if (worker.status !== "archived")
          throw new OrchestratorError("INVALID_STATE", "Archive this worker first.");
        return worker;
      })
    : Object.values(state.threads)
        .filter((t) => t.projectId === projectId && t.role === "worker" && t.status === "archived")
        .sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  for (const worker of workers) {
    if (isHidden(worker)) continue;
    if (isThreadUnfinished(state, index, worker)) {
      if (ids) throw new OrchestratorError("THREAD_BUSY", "Worker is busy.");
      continue;
    }
    events.push({
      eventId: ctx.nextId(),
      projectId,
      repoId: null,
      aggregateKind: "thread",
      aggregateId: worker.id,
      eventType: "LibraryItemChanged",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: {
        operation: "trash",
        target: { kind: "worker", threadId: worker.id },
        name: worker.title,
        library: {
          status: "trashed",
          changedAt: ctx.now,
          version: (worker.library?.version ?? 0) + 1,
        },
      },
    });
  }
  return finalizeDecision(state, events, []);
}

export function decideArchiveWorkers(
  state: OrchestratorState,
  command: Extract<Command, { type: "ArchiveWorkers" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of command.threadIds) {
    const id = rawId.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }
  if (uniqueIds.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      "ArchiveWorkers requires at least one worker thread ID",
    );
  }

  const activeArenaWorkerIds = new Set<string>();
  for (const arena of Object.values(state.arenas)) {
    if (
      arena.projectId === command.projectId &&
      (arena.status === "running" || arena.status === "ready")
    ) {
      for (const wid of arena.workerThreadIds) {
        activeArenaWorkerIds.add(wid);
      }
    }
  }

  const toArchive: Thread[] = [];
  for (const workerId of uniqueIds) {
    const worker = state.threads[workerId];
    if (!worker || worker.projectId !== command.projectId || worker.role !== "worker") {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Worker thread ${workerId} not found in project ${command.projectId}`,
      );
    }
    if (
      command.taskOutcome !== undefined &&
      (command.taskOutcome !== "merged" ||
        command.trustLevel !== "trusted" ||
        worker.readOnly ||
        uniqueIds.length !== 1)
    ) {
      throw new OrchestratorError(
        "FORBIDDEN",
        "A merged outcome requires one writable Worker and a trusted caller",
      );
    }
    if (worker.status === "archived") {
      continue;
    }
    if (
      worker.status === "running" ||
      worker.status === "awaiting_permission" ||
      worker.status === "queued" ||
      findActiveTurnForThread(state, worker.id) !== undefined
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot archive active worker thread ${worker.id} (${worker.status})`,
      );
    }
    if (hasInflightVerificationForThread(state, worker.id)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot archive worker thread ${worker.id} while verification is in progress`,
      );
    }
    if (activeArenaWorkerIds.has(worker.id)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot archive worker thread ${worker.id} while it belongs to an open Arena`,
      );
    }
    toArchive.push(worker);
  }

  if (toArchive.length === 0) {
    return finalizeDecision(state, events, outboxEffects);
  }

  const archivedIdSet = new Set(toArchive.map((w) => w.id));
  for (const worker of toArchive) {
    events.push(makeThreadStatusEvent(ctx, command.projectId, worker.id, "archived"));

    // Clear archived worker's conflict list immediately
    const ownConflicts = state.conflicts[worker.id] ?? worker.conflictDetails ?? [];
    if (ownConflicts.length > 0 || worker.conflictThreadIds.length > 0) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: worker.repoId ?? null,
        aggregateKind: "thread",
        aggregateId: worker.id,
        eventType: "ConflictsUpdated",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: { threadId: worker.id, conflicts: [] },
      });
    }

    const adopted = isWorkerThreadAdopted(state, command.projectId, worker);

    // Sync linked Task status (schema supports 'queued'|'in_progress'|'review'|'merged'|'cancelled').
    // リモートの成果とローカルブランチの破棄可否は独立。追加コミットを失わない。
    const merged =
      adopted ||
      command.taskOutcome === "merged" ||
      state.prs[worker.id]?.some((pr) => pr.mergedAt !== undefined);
    const task = findAssignedTask(state, command.projectId, worker.id);
    if (task && task.status !== "merged" && (merged || task.status !== "cancelled")) {
      events.push({
        eventId: ctx.nextId(),
        projectId: command.projectId,
        repoId: null,
        aggregateKind: "task",
        aggregateId: task.id,
        eventType: "TaskUpserted",
        eventVersion: 1,
        commandId: ctx.commandId,
        createdAt: ctx.now,
        payload: {
          task: {
            ...task,
            status: merged ? "merged" : "cancelled",
            updatedAt: ctx.now,
          },
        },
      });
    }

    // Supersede pending decisions targeting the archived worker
    for (const dec of Object.values(state.decisions)) {
      if (
        dec.projectId === command.projectId &&
        dec.threadId === worker.id &&
        dec.status === "pending"
      ) {
        emitInvalidateDecision(ctx, dec, "superseded", "worker_archived", events);
      }
    }

    outboxEffects.push(
      makeWorktreeRemovalEffect(
        state,
        ctx,
        command.projectId,
        worker.id,
        !adopted && worker.readOnly !== true,
      ),
    );
  }

  // Symmetrically strip archived worker IDs from remaining threads' conflict lists
  for (const other of Object.values(state.threads)) {
    if (other.projectId !== command.projectId || archivedIdSet.has(other.id)) {
      continue;
    }
    const existingConflicts = state.conflicts[other.id] ?? other.conflictDetails ?? [];
    const hasConflictRef =
      existingConflicts.some((c) => archivedIdSet.has(c.conflictingThreadId)) ||
      other.conflictThreadIds.some((cid) => archivedIdSet.has(cid));
    if (!hasConflictRef) {
      continue;
    }
    const filtered = existingConflicts.filter((c) => !archivedIdSet.has(c.conflictingThreadId));
    events.push({
      eventId: ctx.nextId(),
      projectId: command.projectId,
      repoId: other.repoId ?? null,
      aggregateKind: "thread",
      aggregateId: other.id,
      eventType: "ConflictsUpdated",
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
      payload: { threadId: other.id, conflicts: filtered },
    });
  }

  return finalizeDecision(state, events, outboxEffects);
}

export function decideUpdateProjectSettings(
  state: OrchestratorState,
  command: Extract<Command, { type: "UpdateProjectSettings" }>,
  ctx: DecisionContext,
): DecisionResult {
  const events: DomainEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];
  if (command.permissionMode !== undefined && !isPermissionMode(command.permissionMode)) {
    throw new OrchestratorError("INVALID_INPUT", "Invalid permissionMode");
  }
  const project = state.projects[command.projectId];
  if (!project) {
    throw new OrchestratorError("NOT_FOUND", `Project ${command.projectId} not found`);
  }
  if (
    command.maxConcurrentWorkers !== undefined &&
    (!Number.isInteger(command.maxConcurrentWorkers) ||
      command.maxConcurrentWorkers < 1 ||
      command.maxConcurrentWorkers > 32)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid maxConcurrentWorkers: ${String(command.maxConcurrentWorkers)}`,
    );
  }
  if (
    command.maxAutonomousTurns !== undefined &&
    !isValidAutonomousTurnLimit(command.maxAutonomousTurns)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid maxAutonomousTurns: ${String(command.maxAutonomousTurns)}`,
    );
  }

  if (
    command.routingPreset !== undefined &&
    !ALL_ROUTING_PRESETS.includes(command.routingPreset as RoutingPreset)
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid routingPreset: ${String(command.routingPreset)}`,
    );
  }
  if (
    command.maxRepairAttempts !== undefined &&
    command.maxRepairAttempts !== 1 &&
    command.maxRepairAttempts !== 2 &&
    command.maxRepairAttempts !== 3
  ) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Invalid maxRepairAttempts: ${String(command.maxRepairAttempts)}`,
    );
  }

  const patch = command.engineAccountOverrides;
  if (patch !== undefined && !isEngineAccountOverridesPatch(patch))
    throw new OrchestratorError("INVALID_INPUT", "Invalid engineAccountOverrides");
  const engineAccountOverrides =
    patch === undefined
      ? project.engineAccountOverrides
      : mergeEngineAccountOverrides(project.engineAccountOverrides, patch);

  let nextSlotProfileOverrides = project.slotProfileOverrides;
  let nextSlotRouteOverrides = project.slotRouteOverrides;
  if (command.slotProfileOverrides !== undefined || command.slotRouteOverrides !== undefined) {
    const mergedOverrides: Partial<Record<RoutingSlot, string>> = {
      ...(project.slotProfileOverrides ?? {}),
    };
    const mergedRoutes: Partial<Record<RoutingSlot, SlotRouteOverride>> = {
      ...slotRouteOverridesFromProfiles(
        project.slotProfileOverrides,
        "recommendation",
        project.updatedAt,
      ),
      ...(project.slotRouteOverrides ?? {}),
    };
    for (const [slotKey, profileId] of Object.entries(command.slotProfileOverrides ?? {})) {
      if (!ALL_ROUTING_SLOTS.includes(slotKey as RoutingSlot)) {
        throw new OrchestratorError("INVALID_STATE", `Invalid routing slot: ${slotKey}`);
      }
      const slot = slotKey as RoutingSlot;
      if (profileId === null) {
        delete mergedOverrides[slot];
        delete mergedRoutes[slot];
      } else if (typeof profileId === "string") {
        if (!Object.hasOwn(BUILTIN_EXECUTION_PROFILES, profileId)) {
          throw new OrchestratorError("INVALID_STATE", `Unknown execution profile: ${profileId}`);
        }
        mergedOverrides[slot] = profileId;
        Object.assign(
          mergedRoutes,
          slotRouteOverridesFromProfiles({ [slot]: profileId }, "user", ctx.now),
        );
      }
    }
    for (const [slotKey, input] of Object.entries(command.slotRouteOverrides ?? {})) {
      if (!ALL_ROUTING_SLOTS.includes(slotKey as RoutingSlot)) {
        throw new OrchestratorError("INVALID_STATE", `Invalid routing slot: ${slotKey}`);
      }
      const slot = slotKey as RoutingSlot;
      delete mergedOverrides[slot];
      if (input === null) {
        delete mergedRoutes[slot];
        continue;
      }
      const parsed = parseSlotRouteOverrideInput(input);
      if (!parsed.ok) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid slotRouteOverrides for ${slot}: ${parsed.error}`,
        );
      }
      const route = toSlotRouteOverride({ ...parsed.value, updatedAt: ctx.now }, ctx.now, slot);
      mergedRoutes[slot] = route;
      const mirrored = mirroredSlotProfileId(route);
      if (mirrored) mergedOverrides[slot] = mirrored;
    }
    nextSlotProfileOverrides =
      Object.keys(mergedOverrides).length > 0 ? mergedOverrides : undefined;
    nextSlotRouteOverrides = Object.keys(mergedRoutes).length > 0 ? mergedRoutes : undefined;
  }

  const prevRepair = resolveProjectRepairSettings(project);
  const {
    engineAccountOverrides: _prevAccounts,
    slotProfileOverrides: _prevOverrides,
    slotRouteOverrides: _prevRoutes,
    ...projectBase
  } = project;
  const worktreeCopyPaths =
    command.worktreeCopyPaths === undefined
      ? (project.worktreeCopyPaths ?? [])
      : normalizeWorktreeCopyPaths(command.worktreeCopyPaths);
  if (!worktreeCopyPaths)
    throw new OrchestratorError("INVALID_STATE", "Invalid worktree copy paths");
  const updatedProject: Project = {
    ...projectBase,
    ...(engineAccountOverrides ? { engineAccountOverrides } : {}),
    ...(command.permissionMode !== undefined ? { permissionMode: command.permissionMode } : {}),
    autoFailoverEnabled:
      command.autoFailoverEnabled !== undefined
        ? command.autoFailoverEnabled
        : project.autoFailoverEnabled,
    worktreeCopyPaths,
    worktreeSetupScript:
      command.worktreeSetupScript !== undefined
        ? command.worktreeSetupScript
        : project.worktreeSetupScript,
    maxConcurrentWorkers:
      command.maxConcurrentWorkers !== undefined
        ? command.maxConcurrentWorkers
        : project.maxConcurrentWorkers,
    maxAutonomousTurns:
      command.maxAutonomousTurns !== undefined
        ? command.maxAutonomousTurns
        : project.maxAutonomousTurns,
    routingPreset:
      command.routingPreset !== undefined
        ? command.routingPreset
        : (project.routingPreset ?? "balanced"),
    requireIndependentReview:
      command.requireIndependentReview !== undefined
        ? command.requireIndependentReview
        : (project.requireIndependentReview ?? true),
    ...(nextSlotProfileOverrides !== undefined
      ? { slotProfileOverrides: nextSlotProfileOverrides }
      : {}),
    ...(nextSlotRouteOverrides !== undefined ? { slotRouteOverrides: nextSlotRouteOverrides } : {}),
    autoRepairEnabled:
      command.autoRepairEnabled !== undefined
        ? command.autoRepairEnabled
        : prevRepair.autoRepairEnabled,
    maxRepairAttempts:
      command.maxRepairAttempts !== undefined
        ? command.maxRepairAttempts
        : prevRepair.maxRepairAttempts,
    updatedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: command.projectId,
    repoId: null,
    aggregateKind: "project",
    aggregateId: project.id,
    eventType: "ProjectSettingsUpdated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { project: updatedProject },
  });
  if (command.slotProfileOverrides !== undefined || command.slotRouteOverrides !== undefined) {
    // 固定前に作った推薦を残すと、後から承認したときにユーザーの固定を上書きしてしまう。
    for (const pending of pendingRoutingRecommendations(state, project.id)) {
      const target = findRoutingRecommendationTarget(pending);
      if (target && resolveSlotPin(target.slot, updatedProject)?.source === "user") {
        emitInvalidateDecision(ctx, pending, "superseded", "superseded_by_user_pin", events);
      }
    }
  }
  const limit = updatedProject.maxAutonomousTurns;
  const consecutive = state.autonomousTurnsSinceUserByProject[project.id] ?? 0;
  const paused = state.autonomousPausedByProject[project.id] ?? false;
  const shouldPause = isAutonomousTurnLimitEnabled(limit) && consecutive >= limit;
  if (limit !== project.maxAutonomousTurns && shouldPause !== paused) {
    const transition = {
      eventId: ctx.nextId(),
      projectId: project.id,
      repoId: null,
      aggregateKind: "project",
      aggregateId: project.id,
      eventVersion: 1,
      commandId: ctx.commandId,
      createdAt: ctx.now,
    } as const;
    if (shouldPause) {
      const coord = findPrimaryCoordinatorThread(state, project.id);
      if (!coord) throw new OrchestratorError("INVALID_STATE", "Coordinator not found");
      events.push({
        ...transition,
        eventType: "AutonomousLoopPaused",
        payload: {
          threadId: coord.id,
          consecutiveTurns: consecutive,
          maxAutonomousTurns: limit,
          reason: `Reached max autonomous turns limit (${consecutive}/${limit})`,
        },
      });
    } else {
      events.push({
        ...transition,
        eventType: "AutonomousLoopResumed",
        payload: { threadId: null, consecutiveTurns: 0 },
      });
    }
  }
  let settingsState = applyEventsToState(state, events);
  if (updatedProject.maxConcurrentWorkers > project.maxConcurrentWorkers) {
    settingsState = launchReadyPlansForProject(
      settingsState,
      ctx,
      command.projectId,
      events,
      outboxEffects,
    );
  }
  return { events, outboxEffects, nextState: settingsState };
}
