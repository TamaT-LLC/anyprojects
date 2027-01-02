import {
  CHAT_SCOPE,
  type Command,
  type CreateProjectCommand,
  chatTitle,
  type Decision,
  type DomainEvent,
  GLOBAL_SCOPE,
  type GroupCoordinatorAction,
  getGithubPrOneShotWatch,
  isHidden,
  isPermissionMode,
  isReservedScope,
  isSafeGroupTitle,
  LIBRARY_NAME_MAX_LENGTH,
  MAX_GLOBAL_INTAKE_TARGETS,
  MAX_INITIAL_REPOSITORIES,
  MAX_PROJECT_INTAKE_TEXT_LENGTH,
  type ManageLibraryItemCommand,
  newConversation,
  type Project,
  type ProjectRepository,
  type RecordedGroupDispatch,
  type RepoGroup,
  type RepoGroupCommand,
  type RepoGroupContextEntry,
  type RepoGroupRepository,
  type RepositoryVerificationSpec,
  sha256Hex,
  type VerificationSpecHashInput,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import {
  buildEscalateQuestionDecision,
  emitInvalidateDecision,
  emitUpsertDecisionEvent,
  getRepoVerificationSpec,
  isVerificationRunInflight,
  resolveThreadTrustLevel,
} from "../evidence.js";
import { workRequestEvents } from "../work-requests.js";
import { isWorkerThreadAdopted } from "./adoption.js";
import { applyEventsToState, finalizeDecision } from "./apply-events.js";
import { decideDeliverInboxBatch } from "./decide-inbox.js";
import {
  decideArchiveWorkers,
  decideCreateProject,
  decideUpdateProjectSettings,
} from "./decide-projects.js";
import { decideSendPrompt } from "./decide-threads-and-prompts.js";
import {
  decideRunVerification,
  decideUpdateRepositoryVerificationSpec,
} from "./decide-verification.js";
import {
  hasReservationTerms,
  matchesAllocation,
  rangeKey,
  reservationTerms,
  validateDependencies,
} from "./dispatch-receipts.js";
import {
  intakeInbox,
  isDeliverable,
  isPredecessor,
  manualReservation,
} from "./intake-reservations.js";
import {
  countGroupWorkers,
  findPrimaryCoordinatorThread,
  validateRepository,
} from "./state-helpers.js";
import {
  activeWorkerCheckpointRef,
  createEmptyOrchestratorState,
  getStateIndex,
} from "./state-index.js";
import {
  type DecisionContext as Context,
  type DecisionResult,
  ENGINE_PRIORITY_ORDER,
  type OrchestratorState as State,
} from "./types.js";

function invalid(reason: string, details: Record<string, unknown> = {}): never {
  throw new OrchestratorError("INVALID_STATE", reason, { reason, ...details });
}
function checkVersion(version: number, expected: number | undefined) {
  if (version !== expected)
    throw new OrchestratorError("VERSION_CONFLICT", "設定が変更されました。再読み込みしてください");
}
function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.length <= 256 &&
    !Object.hasOwn(Object.prototype, value) &&
    !isReservedScope(value)
  );
}
function base(ctx: Context, projectId: string, aggregateId = projectId) {
  return {
    projectId,
    aggregateId,
    aggregateKind: "project",
    repoId: null,
    eventId: ctx.nextId(),
    commandId: ctx.commandId,
    eventVersion: 1,
    createdAt: ctx.now,
  } as const;
}
function activeGroup(state: State, id: string, version?: number) {
  const group = state.repoGroups[id];
  if (!validId(id) || !group || isHidden(group)) invalid("INACTIVE_GROUP");
  if (version !== undefined) checkVersion(group.version, version);
  return group;
}
function groupRepositories(state: State, id: string) {
  return Object.values(state.repoGroupRepositories).filter((r) => r.repoGroupId === id);
}
function verificationInput(s: RepositoryVerificationSpec): VerificationSpecHashInput {
  return {
    commands: s.commands,
    surfaceGlobs: s.surfaceGlobs,
    testGlobs: s.testGlobs,
    ...(s.artifactGlobs ? { artifactGlobs: s.artifactGlobs } : {}),
  };
}
function defaults(p: Project | RepoGroup) {
  const {
    maxConcurrentWorkers,
    permissionMode,
    routingPreset,
    defaultCoordinatorEngine,
    defaultWorkerEngine,
    worktreeCopyPaths,
    worktreeSetupScript,
    slotProfileOverrides,
    slotRouteOverrides,
    engineAccountOverrides,
  } = p;
  return {
    maxConcurrentWorkers,
    permissionMode: permissionMode ?? "standard",
    routingPreset: routingPreset ?? "balanced",
    defaultCoordinatorEngine,
    defaultWorkerEngine,
    worktreeSetupScript,
    worktreeCopyPaths: worktreeCopyPaths ?? [],
    ...(slotProfileOverrides ? { slotProfileOverrides } : {}),
    ...(slotRouteOverrides ? { slotRouteOverrides } : {}),
    ...(engineAccountOverrides ? { engineAccountOverrides } : {}),
  };
}

function groupEvent(
  state: State,
  ctx: Context,
  group: RepoGroup,
  repositories = groupRepositories(state, group.id),
): DomainEvent {
  if (
    !validId(group.id) ||
    typeof group.name !== "string" ||
    !group.name.trim() ||
    group.name.length > LIBRARY_NAME_MAX_LENGTH ||
    !ENGINE_PRIORITY_ORDER.includes(group.defaultCoordinatorEngine) ||
    !ENGINE_PRIORITY_ORDER.includes(group.defaultWorkerEngine)
  )
    invalid("INVALID_GROUP");
  const oldLimit = state.repoGroups[group.id]?.maxConcurrentWorkers;
  if (typeof group.worktreeSetupScript !== "string" && group.worktreeSetupScript !== null)
    invalid("INVALID_SETUP_SCRIPT");
  if (
    countGroupWorkers(
      state,
      group.id,
      undefined,
      oldLimit !== undefined && oldLimit > group.maxConcurrentWorkers,
    ) > group.maxConcurrentWorkers
  )
    invalid("GROUP_CAPACITY_IN_USE");
  if (
    !Array.isArray(repositories) ||
    repositories.length > MAX_INITIAL_REPOSITORIES ||
    new Set(repositories.map((r) => r.id)).size !== repositories.length ||
    new Set(repositories.map((r) => r.rootPath)).size !== repositories.length ||
    repositories.filter((r) => r.isPrimary).length !== (repositories.length ? 1 : 0)
  )
    invalid("INVALID_GROUP_REPOSITORIES");
  const normalized: RepoGroupRepository[] = [];
  for (const repo of repositories) {
    const prior = state.repoGroupRepositories[repo.id];
    if (
      !validId(repo.id) ||
      (prior && (prior.repoGroupId !== group.id || prior.rootPath !== repo.rootPath)) ||
      typeof repo.isPrimary !== "boolean" ||
      !["git", "folder"].includes(repo.kind ?? "git") ||
      typeof repo.rootPath !== "string" ||
      typeof repo.defaultBaseBranch !== "string" ||
      (repo.sharedWrite !== undefined && typeof repo.sharedWrite !== "boolean")
    )
      invalid("INVALID_GROUP_REPOSITORY");
    const { id, rootPath, defaultBaseBranch, isPrimary, kind = "git", checkoutIdentity } = repo;
    const r = {
      id,
      rootPath,
      defaultBaseBranch,
      isPrimary,
      kind,
      ...(checkoutIdentity ? { checkoutIdentity } : {}),
      ...(kind === "folder" && repo.sharedWrite ? { sharedWrite: true } : {}),
    };
    const scope = {
      ...createEmptyOrchestratorState(),
      projects: { [group.id]: { ...group, autoFailoverEnabled: false, maxAutonomousTurns: 0 } },
      repositories: Object.fromEntries(
        normalized.map((n) => [n.id, { ...n, projectId: group.id }]),
      ),
    };
    validateRepository(scope, { ...r, projectId: group.id });
    const spec = repo.verificationSpec;
    if (spec) {
      if (
        kind !== "git" ||
        !Array.isArray(spec.commands) ||
        ![spec.surfaceGlobs, spec.testGlobs, spec.artifactGlobs ?? []].every(
          (a) => Array.isArray(a) && a.every((v) => typeof v === "string"),
        ) ||
        spec.commands.some(
          (c) =>
            !c ||
            typeof c.id !== "string" ||
            typeof c.label !== "string" ||
            typeof c.executable !== "string" ||
            !Array.isArray(c.args) ||
            !c.args.every((a: unknown) => typeof a === "string"),
        )
      )
        invalid("INVALID_VERIFICATION_SPEC");
      const checked = decideUpdateRepositoryVerificationSpec(
        { ...scope, repositories: { [id]: { ...r, projectId: group.id } } },
        { ...spec, type: "UpdateRepositoryVerificationSpec", projectId: group.id, repoId: id },
        ctx,
      );
      const verified = checked.nextState.verificationSpecs[id];
      if (!verified) invalid("INVALID_VERIFICATION_SPEC");
      normalized.push({
        ...r,
        repoGroupId: group.id,
        verificationSpec: verificationInput(verified),
      });
    } else normalized.push({ ...r, repoGroupId: group.id });
  }
  return {
    ...base(ctx, GLOBAL_SCOPE, group.id),
    eventType: group.version === 1 ? "RepoGroupCreated" : "RepoGroupUpdated",
    payload: { group, repositories: normalized },
  };
}
function editedDefaults(
  ctx: Context,
  group: RepoGroup,
  patch: Extract<
    Command,
    { type: "CreateRepoGroup" | "UpdateRepoGroup" | "UpdateProjectSettings" }
  >,
) {
  // Project と同じ経路・アカウントの検査を使い、起動中の Plan を含めない。
  const project = { ...group, autoFailoverEnabled: false, maxAutonomousTurns: 0 };
  const result = decideUpdateProjectSettings(
    { ...createEmptyOrchestratorState(), projects: { [project.id]: project } },
    { ...patch, type: "UpdateProjectSettings", projectId: project.id },
    ctx,
  );
  const updated = result.nextState.projects[group.id];
  if (!updated) invalid("INVALID_GROUP");
  return {
    ...defaults(updated),
    id: group.id,
    name: group.name,
    version: group.version,
    coordinatorThreadId: group.coordinatorThreadId,
    ...(group.library ? { library: group.library } : {}),
    createdAt: group.createdAt,
    updatedAt: ctx.now,
  };
}
export function withGroupDefaults(
  state: State,
  command: Extract<Command, { type: "UpdateProjectSettings" | "UpdateRepositoryVerificationSpec" }>,
  ctx: Context,
  result: DecisionResult,
) {
  if (command.type === "UpdateProjectSettings" && command.maxConcurrentWorkers !== undefined) {
    const project = state.projects[command.projectId];
    if (project?.repoGroupId && command.maxConcurrentWorkers < project.maxConcurrentWorkers) {
      const reserved = Object.values(state.threads).filter(
        (t) =>
          t.role === "worker" &&
          t.projectId === project.id &&
          (t.status === "queued" ||
            t.status === "running" ||
            getStateIndex(state).activeTurnIdsByThread.get(t.id)?.size),
      );
      if (command.maxConcurrentWorkers < reserved.length) invalid("PROJECT_CAPACITY_IN_USE");
    }
  }
  if (!command.alsoUpdateGroupDefault) return result;
  const id = state.projects[command.projectId]?.repoGroupId;
  if (!id) invalid("NOT_GROUPED");
  if (id !== command.expectedRepoGroupId) invalid("GROUP_CHANGED");
  const current = activeGroup(state, id);
  checkVersion(current.version, command.expectedGroupVersion);
  let group = { ...current, version: current.version + 1, updatedAt: ctx.now };
  const repos = groupRepositories(state, id);
  if (command.type === "UpdateProjectSettings") group = editedDefaults(ctx, group, command);
  else {
    const event = result.events.find((e) => e.eventType === "RepositoryVerificationSpecUpdated");
    if (!event) invalid("MISSING_SPEC");
    const spec = event.payload.spec;
    const index = repos.findIndex((r) => r.id === state.repositories[spec.repoId]?.groupRepoId);
    const repo = repos[index];
    if (!repo) invalid("NOT_GROUP_REPOSITORY");
    if (
      Object.values(state.executionPlans).some(
        (p) =>
          p.projectId === command.projectId &&
          !["completed", "cancelled", "failed"].includes(p.status),
      ) &&
      state.verificationSpecs[spec.repoId]?.specHash !== spec.specHash
    )
      invalid("PLAN_SPEC_LOCKED");
    repos[index] = { ...repo, verificationSpec: verificationInput(spec) };
  }
  return finalizeDecision(
    state,
    [...result.events, groupEvent(state, ctx, group, repos)],
    result.outboxEffects,
  );
}
export function decideGroupLibrary(state: State, command: ManageLibraryItemCommand, ctx: Context) {
  const { target, action } = command;
  if (target.kind !== "repo_group") invalid("INVALID_GROUP");
  const g = state.repoGroups[target.repoGroupId];
  if (!g || !validId(g.id)) invalid("INVALID_GROUP");
  checkVersion(g.library?.version ?? 0, command.expectedVersion);
  if (action.kind === "delete" || !["archive", "rename", "restore", "trash"].includes(action.kind))
    invalid("INVALID_LIBRARY_ACTION");
  const status =
    action.kind === "archive"
      ? "archived"
      : action.kind === "restore"
        ? "active"
        : action.kind === "trash"
          ? "trashed"
          : (g.library?.status ?? "active");
  const group = {
    ...g,
    version: g.version + 1,
    name: action.kind === "rename" ? action.name.trim() : g.name,
    library: { status, version: command.expectedVersion + 1, changedAt: ctx.now },
    updatedAt: ctx.now,
  };
  return finalizeDecision(state, [groupEvent(state, ctx, group)], []);
}

type Target = { readonly projectId: string; readonly text: string };
function validateText(text: string) {
  if (typeof text !== "string" || !text.trim() || text.length > MAX_PROJECT_INTAKE_TEXT_LENGTH)
    invalid("INVALID_INTAKE_TEXT");
}
function inspectDispatch(
  state: State,
  dispatchId: string,
  repoGroupId: string | undefined,
  targets: readonly Target[],
  initialIntake?: { readonly text: string },
  originMessageId: string | null = null,
) {
  const createText = initialIntake?.text;
  if (
    !validId(dispatchId) ||
    !Array.isArray(targets) ||
    (!targets.length && createText === undefined) ||
    (repoGroupId !== undefined && !validId(repoGroupId))
  )
    invalid("INVALID_DISPATCH");
  if (targets.length > MAX_GLOBAL_INTAKE_TARGETS) invalid("TOO_MANY_INTAKE_TARGETS");
  // 新規起票も直接配送と同じく、本文を取り出す前の依頼全体で予約条件を検査する。
  const validateIntake = (t: { readonly text: string }) => {
    if (hasReservationTerms(t))
      invalid(
        state.groupDispatchReceipts[dispatchId]
          ? "DISPATCH_ID_CONFLICT"
          : "INVALID_INTAKE_DEPENDENCIES",
      );
    validateText(t.text);
  };
  if (initialIntake) validateIntake(initialIntake);
  for (const t of targets) {
    if (!validId(t?.projectId)) invalid("INVALID_INTAKE_TARGET");
    validateIntake(t);
  }
  if (new Set(targets.map((t) => t.projectId)).size !== targets.length)
    invalid("DUPLICATE_INTAKE_TARGET");
  const request = {
    dispatchId,
    repoGroupId: repoGroupId ?? "",
    route: createText !== undefined ? "create" : "existing",
    targets: targets
      .map((t) => ({ projectId: t.projectId, wireBodySha256: sha256Hex(t.text) }))
      .sort((a, b) => (a.projectId < b.projectId ? -1 : 1)),
    createBodySha256: createText !== undefined ? sha256Hex(createText) : null,
    originKind: originMessageId ? "group_coordinator" : "human_direct",
    originMessageId,
  } as const;
  const prior = state.groupDispatchReceipts[dispatchId];
  if (prior) {
    if (
      prior.repoGroupId !== repoGroupId ||
      prior.route !== request.route ||
      prior.originKind !== request.originKind ||
      prior.originMessageId !== request.originMessageId ||
      prior.createBodySha256 !== request.createBodySha256 ||
      JSON.stringify(prior.targets) !== JSON.stringify(request.targets)
    )
      invalid("DISPATCH_ID_CONFLICT");
    return { request, remaining: [], duplicate: true };
  }
  const known = new Map(
    Object.values(state.projectIntakeReceipts)
      .filter((i) => i.dispatchId === dispatchId)
      .map((i) => [i.projectId, i]),
  );
  if (repoGroupId && known.size) invalid("DISPATCH_ID_CONFLICT");
  for (const target of request.targets) {
    const prev = known.get(target.projectId);
    if (prev && prev.wireBodySha256 !== target.wireBodySha256) invalid("DISPATCH_ID_CONFLICT");
  }
  const remaining = targets.filter((t) => !known.has(t.projectId));
  return { request, remaining, duplicate: createText === undefined && !remaining.length };
}
// commandId の再利用でも配送内容の検証を省略しない。
export function checkRepeatedDispatch(state: State, command: Command) {
  if (command.type === "GroupCoordinatorAction") {
    if (inspectGroupAction(state, command).kind === "new") invalid("DISPATCH_ID_CONFLICT");
  } else if (command.type === "EnqueueProjectIntake") {
    if (!inspectDispatch(state, command.dispatchId, command.repoGroupId, command.targets).duplicate)
      invalid("DISPATCH_ID_CONFLICT");
  } else if (command.type === "CreateProject" && command.initialIntake) {
    const first = command.initialIntake;
    if (!inspectDispatch(state, first.dispatchId, command.repoGroupId, [], first).duplicate)
      invalid("DISPATCH_ID_CONFLICT");
  }
}
function bodyFor(state: State, text: string) {
  const aliases = new Set(["global", "chats", "all", "here", "system"]);
  for (const p of Object.values(state.projects)) if (p.alias) aliases.add(p.alias.toLowerCase());
  return text.replace(
    /(?<!\\)(\\*)([@＠])([A-Za-z0-9_-]+)/g,
    (match, slashes: string, at: string, token: string, offset: number) => {
      if (!slashes && /[A-Za-z0-9]/.test(text[offset - 1] ?? "")) return match;
      if (!aliases.has(token.toLowerCase())) return match;
      if (slashes.length % 2 === 0) invalid("AMBIGUOUS_ALIAS_HEADER");
      return slashes.slice(1) + at + token;
    },
  );
}
function accept(
  state: State,
  ctx: Context,
  request: Omit<RecordedGroupDispatch, "deliveries">,
  targets: readonly Target[],
) {
  if (request.repoGroupId) activeGroup(state, request.repoGroupId);
  const items = targets.map((t) => {
    const p = state.projects[t.projectId];
    const coord = findPrimaryCoordinatorThread(state, t.projectId);
    if (
      !p ||
      isHidden(p) ||
      !coord ||
      coord.status === "archived" ||
      isHidden(coord) ||
      (request.repoGroupId && p.repoGroupId !== request.repoGroupId)
    )
      invalid("INVALID_INTAKE_TARGET");
    return {
      projectId: p.id,
      coordinatorThreadId: coord.id,
      bodyText: request.originKind === "group_coordinator" ? t.text : bodyFor(state, t.text),
      wireBodySha256: sha256Hex(t.text),
    };
  });
  const events: DomainEvent[] = [];
  const deliveries = [];
  const spans = request.allocation?.spans;
  const assigned = items.map((target) => ({ ...target, id: ctx.nextId() }));
  const intakeIds = new Map(
    assigned.map((t, index) => {
      const span = spans?.[index];
      return [span ? rangeKey(span) : t.projectId, t.id];
    }),
  );
  for (const [index, target] of assigned.entries()) {
    const { projectId, coordinatorThreadId: threadId } = target;
    const { id } = target;
    const span = spans?.[index];
    const afterIntakeIds = (span?.after ?? []).map((ref) => {
      const predecessor = intakeIds.get(rangeKey(ref));
      if (!predecessor) invalid("INVALID_INTAKE_DEPENDENCIES");
      return predecessor;
    });
    if (!validId(id) || state.inboxItems[id]) invalid("MISSING_INTAKE_ID");
    const intake: import("@anyprojects/contracts").ProjectIntake = {
      ...target,
      holdStatus: afterIntakeIds.length ? "held" : "ready",
      afterIntakeIds,
      releaseGate: span?.releaseGate ?? "landed",
      settledAt: null,
      settledOutcome: null,
      dispatchId: request.dispatchId,
      originKind: request.originKind,
      originMessageId: request.originMessageId,
      createdAt: ctx.now,
      deliveredTurnId: null,
    };
    deliveries.push({ projectId, coordinatorThreadId: threadId, intakeId: id });
    events.push({
      ...base(ctx, projectId, id),
      eventType: "ProjectIntakeEnqueued",
      eventVersion: 2,
      payload: { intake },
    });
    if (
      state.autonomousPausedByProject[projectId] ||
      (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) > 0
    )
      events.push({
        ...base(ctx, projectId),
        eventType: "AutonomousLoopResumed",
        payload: { threadId, consecutiveTurns: 0 },
      });
    if (intake.holdStatus === "ready")
      events.push(intakeInbox(state, ctx, intake, intake.bodyText.slice(0, 240)));
  }
  if (request.repoGroupId)
    events.push({
      ...base(ctx, GLOBAL_SCOPE, request.repoGroupId),
      eventType: "RepoGroupDispatchAccepted",
      eventVersion: 2,
      payload: { receipt: { ...request, deliveries } },
    });
  return events;
}

export function decideGroupedProject(
  state: State,
  cmd: CreateProjectCommand,
  ctx: Context,
  decide: import("./types.js").Decide,
) {
  const { initialIntake: first, repoGroupId } = cmd;
  if (
    !repoGroupId ||
    cmd.rootPath ||
    cmd.additionalRepositories?.length ||
    isReservedScope(cmd.projectId)
  )
    invalid("INVALID_GROUP_PROJECT");
  if (
    (cmd.sharedWriteGroupRepoIds !== undefined &&
      (!Array.isArray(cmd.sharedWriteGroupRepoIds) ||
        !cmd.sharedWriteGroupRepoIds.every(validId))) ||
    (!first && !cmd.name?.trim())
  )
    invalid("INVALID_GROUP_PROJECT");
  const dispatch = first ? inspectDispatch(state, first.dispatchId, repoGroupId, [], first) : null;
  if (dispatch?.duplicate) return finalizeDecision(state, [], []);
  const g = activeGroup(state, repoGroupId);
  checkVersion(g.version, cmd.expectedGroupVersion);
  if (first) bodyFor(state, first.text);
  const projectId = cmd.projectId || ctx.nextId();
  const created = decideCreateProject(
    state,
    {
      ...cmd,
      projectId,
      primaryThreadId: cmd.primaryThreadId || ctx.nextId(),
      name: cmd.name?.trim() || chatTitle(first?.text ?? ""),
      defaultCoordinatorEngine: g.defaultCoordinatorEngine,
      defaultWorkerEngine: g.defaultWorkerEngine,
    },
    ctx,
    decide,
  ).events[0];
  if (created?.eventType !== "ProjectCreated") invalid("INVALID_GROUP_PROJECT");
  const modes = ["standard", "auto_worktree", "auto_trusted"] as const;
  if (cmd.permissionMode !== undefined && !isPermissionMode(cmd.permissionMode))
    invalid("INVALID_PERMISSION_MODE");
  const permissionMode =
    modes[
      Math.min(
        modes.indexOf(g.permissionMode ?? "standard"),
        modes.indexOf(cmd.permissionMode ?? "standard"),
      )
    ] ?? "standard";
  const project = { ...created.payload.project, ...defaults(g), repoGroupId, permissionMode };
  const repos = groupRepositories(state, g.id).sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary),
  );
  const events: DomainEvent[] = [];
  const copies: ProjectRepository[] = repos.map((r) => ({
    projectId,
    id: ctx.nextId(),
    groupRepoId: r.id,
    kind: r.kind ?? "git",
    rootPath: r.rootPath,
    isPrimary: r.isPrimary,
    defaultBaseBranch: r.defaultBaseBranch,
    ...(r.checkoutIdentity ? { checkoutIdentity: r.checkoutIdentity } : {}),
    ...(r.kind === "folder" && r.sharedWrite && cmd.sharedWriteGroupRepoIds?.includes(r.id)
      ? { sharedWrite: true }
      : {}),
  }));
  const primary = copies[0] ?? null;
  if (primary) validateRepository(state, primary);
  events.push({
    ...created,
    eventVersion: primary ? 1 : 2,
    repoId: primary?.id ?? null,
    payload: { ...created.payload, project, repository: primary },
  });
  let next = applyEventsToState(state, events);
  for (const r of copies) {
    if (!r.isPrimary) {
      validateRepository(next, r);
      const attached: DomainEvent = {
        ...base(ctx, projectId),
        repoId: r.id,
        eventType: "RepositoryAttached",
        payload: { repository: r, primaryRepoId: primary?.id ?? null, resetCoordinatorIds: [] },
      };
      events.push(attached);
      next = applyEventsToState(next, [attached]);
    }
    const spec = state.repoGroupRepositories[r.groupRepoId ?? ""]?.verificationSpec;
    if (spec) {
      const result = decideUpdateRepositoryVerificationSpec(
        next,
        { ...spec, type: "UpdateRepositoryVerificationSpec", projectId, repoId: r.id },
        ctx,
      );
      events.push(...result.events);
      next = result.nextState;
    }
  }
  if (dispatch && first)
    events.push(...accept(next, ctx, dispatch.request, [{ projectId, text: first.text }]));
  return finalizeDecision(state, events, []);
}

function isThreadUnfinished(
  state: State,
  index: ReturnType<typeof getStateIndex>,
  t: import("@anyprojects/contracts").Thread,
) {
  return (
    ["running", "queued", "awaiting_permission"].includes(t.status) ||
    Boolean(
      state.pendingHandoverByThread[t.id] ||
        index.activeTurnIdsByThread.get(t.id)?.size ||
        index.pendingPermissionsByThread.get(t.id)?.size ||
        index.pendingElicitationsByThread.get(t.id)?.size ||
        index.pendingFailoversByThread.get(t.id)?.size,
    )
  );
}
export function decideStartIntake(
  state: State,
  cmd: Extract<Command, { type: "StartIntakeTurn" }>,
  ctx: Context,
) {
  const { projectId, threadId } = cmd;
  const thread = state.threads[threadId];
  if (
    thread?.role !== "coordinator" ||
    thread.projectId !== projectId ||
    thread.queuedPrompt?.phase === "ready" ||
    isThreadUnfinished(state, getStateIndex(state), thread)
  )
    return finalizeDecision(state, [], []);
  const pending = Object.values(state.projectIntakeReceipts)
    .filter(
      (i) => i.coordinatorThreadId === threadId && i.projectId === projectId && isDeliverable(i),
    )
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const itemIds: string[] = [];
  let text = "";
  for (const i of pending) {
    const solo = isPredecessor(state, i);
    if (solo && itemIds.length) break;
    const item = state.inboxItems[i.id];
    if (
      item?.status !== "pending" ||
      item.threadId !== threadId ||
      item.kind !== "user_message" ||
      item.trustLevel !== "trusted"
    )
      invalid("INTAKE_INBOX_MISMATCH");
    const body = ctx.intakeBodies?.get(i.id);
    if (body === undefined) break;

    const receipt = state.groupDispatchReceipts[i.dispatchId];
    let part = body;
    if (
      receipt &&
      receipt.deliveries.length > 1 &&
      receipt.allocation?.spans.some((s) => s.after.length)
    ) {
      const ids = receipt.deliveries.map((d) => d.projectId);
      let header = scopeHeader(state, receipt.repoGroupId, projectId, ids);
      if (header.length + body.length > MAX_PROJECT_INTAKE_TEXT_LENGTH)
        header = scopeHeader(state, receipt.repoGroupId, projectId, ids, true);
      part = header + body;
    }
    const joined = text ? `${text}\n\n${part}` : part;
    if (joined.length > MAX_PROJECT_INTAKE_TEXT_LENGTH) break;
    text = joined;
    itemIds.push(i.id);
    if (solo) break;
  }
  // 既存のトリアージで人間が「対応する」を選んだ回答も user_message。
  // 配送本文と混ぜず、決定時にサーバーが作った参照と人間の回答だけを渡す。
  if (!pending.length) {
    const reply = Object.values(state.inboxItems)
      .filter((i) => {
        if (
          i.projectId !== projectId ||
          i.threadId !== threadId ||
          i.status !== "pending" ||
          i.kind !== "user_message" ||
          i.trustLevel !== "trusted"
        )
          return false;
        const d = state.decisions[i.refId];
        return (
          d?.projectId === projectId &&
          d.status === "resolved" &&
          (d.reason === "untrusted_briefing" || d.reason === "untrusted_triage")
        );
      })
      .sort((a, b) => a.createdSeq - b.createdSeq)[0];
    if (reply?.summary) {
      itemIds.push(reply.id);
      // summary は旧形式の内部 JSON。外部入力や参照配列を人間の発話に昇格させない。
      const decision = state.decisions[reply.refId];
      text =
        decision?.responseNote?.trim() ||
        `確認した外部通知（Decision ${reply.refId}）に対応してください。`;
    }
  }
  if (!itemIds.length) return finalizeDecision(state, [], []);
  const prompt = {
    type: "SendPrompt",
    projectId,
    threadId,
    turnId: ctx.nextId(),
    userMessageId: ctx.nextId(),
    text,
    triggerKind: "user",
    trustLevel: resolveThreadTrustLevel(state, threadId),
  } as const;
  const result = decideSendPrompt(state, prompt, ctx);
  if (!result.events.some((e) => e.eventType === "TurnRequested")) invalid("INTAKE_NOT_STARTED");
  // user ターンとして実行するが、配送への燃料補充は受理時点だけ。
  const started: readonly DomainEvent[] = pending.length
    ? result.events
        .filter((e) => e.eventType !== "AutonomousLoopResumed")
        .map((e) =>
          e.eventType === "TurnRequested"
            ? { ...e, payload: { ...e.payload, intakeDelivery: true } }
            : e,
        )
    : result.events;
  const next = applyEventsToState(state, started);
  const delivery = decideDeliverInboxBatch(
    next,
    {
      type: "DeliverInboxBatch",
      projectId,
      threadId,
      turnId: prompt.turnId,
      itemIds,
      triggerKind: "user",
    },
    ctx,
  );
  return finalizeDecision(
    state,
    [...started, ...workRequestEvents(next, prompt, ctx), ...delivery.events],
    result.outboxEffects,
  );
}

export function projectBlockers(state: State, projectId: string) {
  const own = (x: { projectId: string | null }) => x.projectId === projectId;
  const thread = (x: { threadId: string }) => state.threads[x.threadId]?.projectId === projectId;
  const index = getStateIndex(state);
  const ongoing = (x: { projectId: string; status: string }) =>
    own(x) && ["queued", "running", "awaiting_approval"].includes(x.status);
  const intakes = Object.values(state.projectIntakeReceipts);
  const held = intakes.filter((i) => i.holdStatus === "held");
  const unsettled = new Set(intakes.filter((i) => own(i) && !i.settledOutcome).map((i) => i.id));
  return {
    heldIntakes: held.filter(own).length,
    dependentReservations: held.filter((i) => i.afterIntakeIds.some((id) => unsettled.has(id)))
      .length,
    openArenas: Object.values(state.arenas).filter(
      (a) => a.projectId === projectId && (a.status === "running" || a.status === "ready"),
    ).length,
    intakes: intakes.filter((i) => own(i) && isDeliverable(i)).length,
    workRequests: Object.values(state.workRequests).filter((r) => own(r) && !r.closure).length,
    threads: Object.values(state.threads).filter(
      (t) => own(t) && (t.queuedPrompt || isThreadUnfinished(state, index, t)),
    ).length,
    decisions: Object.values(state.decisions).filter((d) => own(d) && d.status === "pending")
      .length,
    permissions: Object.values(state.permissions).filter((p) => thread(p) && p.status === "pending")
      .length,
    elicitations: Object.values(state.elicitations).filter(
      (e) => thread(e) && e.status === "pending",
    ).length,
    verifications:
      Object.values(state.verificationRuns).filter(
        (r) => own(r) && isVerificationRunInflight(r.status),
      ).length +
      Object.values(state.workspaceVerificationRuns).filter(ongoing).length +
      Object.values(state.integrationTrains).filter(ongoing).length,
    prWatches: Object.values(state.subscriptions).filter(
      (s) => own(s) && s.enabled && getGithubPrOneShotWatch(s.config),
    ).length,
    plans: Object.values(state.executionPlans).filter(
      (p) => own(p) && !["completed", "cancelled", "failed"].includes(p.status),
    ).length,
  };
}
function assign(
  state: State,
  ctx: Context,
  p: Project,
  id: string | null,
  links: Readonly<Record<string, string>> = {},
): DomainEvent {
  const counts = projectBlockers(state, p.id);
  if (
    counts.threads ||
    counts.intakes ||
    counts.heldIntakes ||
    counts.dependentReservations ||
    counts.verifications ||
    counts.plans
  )
    invalid("PROJECT_BUSY", { blockers: counts });
  const repositories = Object.values(state.repositories)
    .filter((r) => r.projectId === p.id)
    .map((r) => {
      const link = links[r.id];
      if (link !== undefined && (!id || state.repoGroupRepositories[link]?.repoGroupId !== id))
        invalid("INVALID_REPOSITORY_LINK");
      return { ...r, groupRepoId: link ?? null };
    });
  if (Object.keys(links).some((key) => !repositories.some((r) => r.id === key)))
    invalid("INVALID_REPOSITORY_LINK");
  return {
    ...base(ctx, p.id),
    eventType: "ProjectGroupAssigned",
    payload: { project: { ...p, repoGroupId: id, updatedAt: ctx.now }, repositories },
  };
}
function closeProject(
  state: State,
  ctx: Context,
  p: Project,
  cmd: Extract<RepoGroupCommand, { type: "CloseProject" }>,
) {
  const events: DomainEvent[] = [];
  const id = p.id;
  if (
    cmd.promotion !== undefined &&
    (!cmd.promotion || !validId(cmd.repoGroupId) || !Number.isSafeInteger(cmd.expectedGroupVersion))
  )
    invalid("INVALID_PROMOTION_TARGET");
  if (cmd.repoGroupId !== undefined && cmd.repoGroupId !== p.repoGroupId) invalid("GROUP_CHANGED");
  if (!cmd.promotion && cmd.expectedGroupVersion !== undefined)
    activeGroup(state, p.repoGroupId ?? "", cmd.expectedGroupVersion);
  const enabled = Object.values(state.subscriptions).filter((s) => s.projectId === id && s.enabled);
  if (cmd.disableSubscriptionIds !== undefined && !Array.isArray(cmd.disableSubscriptionIds))
    invalid("INVALID_SUBSCRIPTIONS");
  const consented = new Set(cmd.disableSubscriptionIds);
  const versions = cmd.expectedSubscriptionUpdatedAt;
  if (
    versions !== undefined &&
    (!versions || typeof versions !== "object" || Array.isArray(versions))
  )
    invalid("INVALID_SUBSCRIPTIONS");
  const counts = {
    ...projectBlockers(state, id),
    subscriptions: enabled.filter((s) => !consented.has(s.id)).length,
  };
  if (Object.values(counts).some(Boolean)) invalid("PROJECT_CLOSE_BLOCKED", { blockers: counts });
  // 同意の後に変更、停止、削除された自動トリガーがあれば完了全体を中止する。
  if (
    consented.size !== enabled.length ||
    Object.keys(versions ?? {}).length !== enabled.length ||
    enabled.some(
      (s) => !versions || !Object.hasOwn(versions, s.id) || versions[s.id] !== s.updatedAt,
    )
  )
    throw new OrchestratorError(
      "VERSION_CONFLICT",
      "自動トリガーが変更されました。停止対象を再確認してください。",
    );
  for (const sub of enabled)
    events.push({
      ...base(ctx, id, sub.id),
      aggregateKind: "subscription",
      eventType: "SubscriptionUpdated",
      payload: { subscription: { ...sub, enabled: false, updatedAt: ctx.now } },
    });
  if (cmd.promotion) {
    const g = activeGroup(state, cmd.repoGroupId, cmd.expectedGroupVersion);
    const doc = state.repoGroupContextDocs[`${g.id}:architecture`];
    if (!doc) invalid("MISSING_ARCHITECTURE");
    checkVersion(doc.version, cmd.promotion.expectedDocVersion);
    const sections = new Map(doc.sections.map((s) => [s.sectionId, s]));
    if (!Array.isArray(cmd.promotion.sections) || !cmd.promotion.sections.length)
      invalid("INVALID_SECTIONS");
    for (const s of cmd.promotion.sections) {
      if (
        !validId(s?.sectionId) ||
        typeof s.heading !== "string" ||
        !s.heading.trim() ||
        typeof s.body !== "string" ||
        !s.body.trim()
      )
        invalid("INVALID_SECTION");
      sections.set(s.sectionId, { sectionId: s.sectionId, heading: s.heading, body: s.body });
    }
    const after = [...sections.values()];
    events.push({
      ...base(ctx, GLOBAL_SCOPE, g.id),
      eventType: "RepoGroupContextUpdated",
      payload: {
        doc: {
          ...doc,
          version: doc.version + 1,
          lastRewriteVersion: doc.version + 1,
          sections: after,
          updatedAt: ctx.now,
        },
        entries: [],
        curation: { sourceProjectId: id, before: doc.sections, after },
      },
    });
  }
  const archive = (item: { library?: Project["library"] }) => ({
    status: "archived" as const,
    version: (item.library?.version ?? 0) + 1,
    changedAt: ctx.now,
  });
  const threadIds = Object.values(state.threads)
    .filter((t) => t.projectId === id && t.role === "worker" && t.status !== "archived")
    .map((t) => t.id);
  const workers = threadIds.length
    ? decideArchiveWorkers(state, { type: "ArchiveWorkers", projectId: id, threadIds }, ctx)
    : null;
  if (workers) events.push(...workers.events);
  for (const a of Object.values(state.arenas))
    if (a.projectId === id && !isHidden(a))
      events.push({
        ...base(ctx, id, a.id),
        aggregateKind: "arena",
        eventType: "LibraryItemChanged",
        payload: {
          target: { kind: "arena", arenaGroupId: a.id },
          operation: "archive",
          name: a.title,
          library: archive(a),
        },
      });
  const library = archive(p);
  events.push(
    {
      ...base(ctx, id),
      eventType: "LibraryItemChanged",
      payload: { target: { kind: "project" }, operation: "archive", name: p.name, library },
    },
    {
      ...base(ctx, id),
      eventType: "ProjectClosed",
      payload: { project: { ...p, library, updatedAt: ctx.now } },
    },
  );
  return finalizeDecision(state, events, workers?.outboxEffects ?? []);
}
export function coordinatorGroup(state: State, threadId: string) {
  if (!threadId) return undefined;
  return Object.values(state.repoGroups ?? {}).find((g) => g.coordinatorThreadId === threadId);
}

function forbidden(): never {
  throw new OrchestratorError("FORBIDDEN", "グループの発話または配送先を確認できません");
}

// 公開コマンドには threadId を受け取らない。表示したターンだけを停止し、遅延した操作で次の発話を止めない。
export function resolveGroupCancellation(
  state: State,
  cmd: Extract<RepoGroupCommand, { type: "CancelGroupCoordinatorTurn" }>,
): Extract<Command, { type: "CancelTurn" }> {
  if (cmd.projectId !== GLOBAL_SCOPE || !validId(cmd.turnId)) forbidden();
  const group = activeGroup(state, cmd.repoGroupId);
  const threadId = group.coordinatorThreadId;
  const root = threadId ? state.threads[threadId] : undefined;
  const turn = state.turns[cmd.turnId];
  if (
    !threadId ||
    root?.role !== "chat" ||
    root.projectId !== CHAT_SCOPE ||
    !root.readOnly ||
    isHidden(root) ||
    turn?.threadId !== threadId ||
    turn.triggerKind !== "user"
  )
    forbidden();
  return { type: "CancelTurn", projectId: CHAT_SCOPE, threadId, turnId: cmd.turnId };
}

function groupPrompt(
  state: State,
  cmd: Extract<RepoGroupCommand, { type: "SendGroupPrompt" }>,
  ctx: Context,
) {
  if (cmd.projectId !== GLOBAL_SCOPE) forbidden();
  const g = activeGroup(state, cmd.repoGroupId);
  validateText(cmd.text);
  const threadId = g.coordinatorThreadId ?? ctx.nextId();
  const events: DomainEvent[] = [];
  if (!g.coordinatorThreadId) {
    if (!validId(threadId) || state.threads[threadId]) invalid("INVALID_GROUP_THREAD");
    const thread = {
      ...newConversation(
        {
          id: threadId,
          projectId: CHAT_SCOPE,
          role: "chat",
          title: "Group Coordinator",
          preferredEngine: g.defaultCoordinatorEngine,
        },
        ctx.now,
      ),
      readOnly: true,
    };
    events.push(
      {
        ...base(ctx, CHAT_SCOPE, threadId),
        aggregateKind: "thread",
        eventType: "ThreadCreated",
        eventVersion: 2,
        payload: { thread },
      },
      groupEvent(state, ctx, {
        ...g,
        coordinatorThreadId: threadId,
        version: g.version + 1,
        updatedAt: ctx.now,
      }),
    );
  }
  const next = applyEventsToState(state, events);
  const root = next.threads[threadId];
  if (root?.role !== "chat" || root.projectId !== CHAT_SCOPE || !root.readOnly || isHidden(root))
    forbidden();
  const result = decideSendPrompt(
    next,
    {
      type: "SendPrompt",
      projectId: CHAT_SCOPE,
      threadId,
      turnId: ctx.nextId(),
      userMessageId: ctx.nextId(),
      text: cmd.text,
    },
    ctx,
  );
  return finalizeDecision(state, [...events, ...result.events], result.outboxEffects);
}

export function safeTitle(state: State, p: Project) {
  const title = state.groupLedger?.[p.id]?.confirmedTitle;
  return title === p.name && isSafeGroupTitle(title) ? title : "untrusted";
}

// 旧データなどで ID にパスや自由文が混ざっても、台帳には識別子だけを出す。
export function ledgerProjectId(id: string) {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : `ref.${sha256Hex(id)}`;
}
// 離脱・非公開・未確認の名前や、受理後に長くなった名前は固定長の識別子で代替する。
function scopeHeader(
  state: State,
  groupId: string,
  projectId: string,
  projectIds: readonly string[],
  opaque = false,
) {
  if (projectIds.length < 2) return "";
  const label = (id: string) => {
    const p = state.projects[id];
    const title =
      !opaque && p?.repoGroupId === groupId && !isHidden(p) ? safeTitle(state, p) : "untrusted";
    return title === "untrusted" ? `Project ${sha256Hex(id).slice(0, 10)}` : title;
  };
  const others = projectIds.filter((id) => id !== projectId).map(label);
  return `担当は「${label(projectId)}」。${others.join("、")} は別の Project に配送済み。\n`;
}

export function groupProjects(state: State, groupId: string) {
  const g = state.repoGroups[groupId];
  if (!g || isHidden(g)) forbidden();
  const rows = new Map(
    Object.values(state.projects)
      .filter((p) => p.repoGroupId === g.id && !isHidden(p))
      .map((p) => {
        const row = {
          projectId: ledgerProjectId(p.id),
          title: safeTitle(state, p),
          status: "active",
          workRequests: 0,
          decisions: 0,
          intakes: 0,
          workers: 0,
        };
        return [p.id, row] as const;
      }),
  );
  for (const r of Object.values(state.workRequests)) {
    const row = rows.get(r.projectId);
    if (row && !r.closure) row.workRequests++;
  }
  for (const d of Object.values(state.decisions)) {
    if (d.projectId === null) continue;
    const row = rows.get(d.projectId);
    if (row && d.status === "pending") row.decisions++;
  }
  for (const i of Object.values(state.projectIntakeReceipts)) {
    const row = rows.get(i.projectId);
    if (row && !i.deliveredTurnId && i.holdStatus !== "cancelled") row.intakes++;
  }
  for (const t of Object.values(state.threads)) {
    const row = rows.get(t.projectId);
    if (
      row &&
      t.role === "worker" &&
      (t.status === "running" || t.status === "awaiting_permission")
    )
      row.workers++;
  }
  return [...rows.values()];
}

// 本文をモデルから受け取らない。文字列の長さと slice はいずれも UTF-16 単位。
function span(text: string, start: unknown, end: unknown) {
  const boundary = (n: unknown): n is number =>
    typeof n === "number" &&
    Number.isSafeInteger(n) &&
    n >= 0 &&
    n <= text.length &&
    !(
      text.charCodeAt(n - 1) >= 0xd800 &&
      text.charCodeAt(n - 1) <= 0xdbff &&
      text.charCodeAt(n) >= 0xdc00 &&
      text.charCodeAt(n) <= 0xdfff
    );
  if (!boundary(start) || !boundary(end) || start >= end || !text.slice(start, end).trim())
    invalid("INVALID_INTAKE_RANGE");
  return { start, end, text: text.slice(start, end) };
}

function inspectGroupAction(state: State, cmd: GroupCoordinatorAction) {
  const { repoGroupId, threadId, turnId, originMessageId, args, tool } = cmd;
  const group = state.repoGroups[repoGroupId];
  const root = state.threads[threadId];
  const turn = state.turns[turnId];
  const message = state.messages[originMessageId];
  if (
    cmd.projectId !== GLOBAL_SCOPE ||
    !group ||
    isHidden(group) ||
    group.coordinatorThreadId !== threadId ||
    root?.role !== "chat" ||
    root.projectId !== CHAT_SCOPE ||
    !root.readOnly ||
    isHidden(root) ||
    cmd.trustLevel !== "trusted" ||
    cmd.ledgerTrust !== "trusted" ||
    turn?.trustLevel !== "trusted" ||
    turn.triggerKind !== "user" ||
    turn.threadId !== threadId ||
    !["dispatched", "streaming"].includes(turn.status) ||
    !validId(originMessageId) ||
    message?.role !== "user" ||
    message.status !== "complete" ||
    message.threadId !== threadId ||
    message.turnId !== turnId ||
    args.originMessageId !== originMessageId
  )
    forbidden();

  const destination = (id: unknown) => {
    if (!validId(id)) forbidden();
    const p = id.startsWith("ref.")
      ? Object.values(state.projects).find(
          (project) => project.repoGroupId === repoGroupId && ledgerProjectId(project.id) === id,
        )
      : state.projects[id];
    if (!p || ledgerProjectId(p.id) !== id || isHidden(p) || p.repoGroupId !== repoGroupId)
      forbidden();
    return p;
  };
  if (tool === "propose_project_close") {
    const projectId = destination(args.projectId).id;
    return { kind: "close", projectId } as const;
  }
  const { dispatchId } = args;
  if (
    !validId(dispatchId) ||
    (tool !== "send_to_project" && tool !== "create_project_and_dispatch")
  )
    invalid("INVALID_DISPATCH");
  const createOnly = tool === "create_project_and_dispatch";
  const input = createOnly
    ? [{ ...args, createProject: true, startOffset: args.startOffset, endOffset: args.endOffset }]
    : args.targets;
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > MAX_GLOBAL_INTAKE_TARGETS ||
    (createOnly && (args.targets !== undefined || args.sharePreamble !== undefined)) ||
    (args.sharePreamble !== undefined && typeof args.sharePreamble !== "boolean")
  )
    invalid("INVALID_DISPATCH");

  // 共有を明示した冒頭一行だけを共通の前置きにできる。
  const common =
    args.sharePreamble === true
      ? message.text.match(/^(?:共通|Shared)[:：][^\r\n]+(?:\r?\n)/iu)?.[0]
      : "";
  if (common === undefined) invalid("INVALID_SHARED_PREAMBLE");
  const ranges = input
    .map((t: unknown) => {
      if (!t || typeof t !== "object" || !("startOffset" in t) || !("endOffset" in t))
        invalid("INVALID_INTAKE_RANGE");
      const range = {
        ...span(message.text, t.startOffset, t.endOffset),
        ...reservationTerms(t, repoGroupId, originMessageId),
      };
      if ("createProject" in t) {
        if (t.createProject !== true || "projectId" in t) invalid("INVALID_INTAKE_TARGET");
        return { ...range, projectId: null };
      }
      if (!("projectId" in t) || !validId(t.projectId)) invalid("INVALID_INTAKE_TARGET");
      return { ...range, projectId: t.projectId };
    })
    .sort((a, b) => a.start - b.start);
  const ids = new Set<string>();
  for (const [i, range] of ranges.entries()) {
    if (range.projectId && ids.has(range.projectId)) invalid("DUPLICATE_INTAKE_TARGET");
    if (range.projectId) ids.add(range.projectId);
    if (range.start < (ranges[i - 1]?.end ?? common.length)) invalid("OVERLAPPING_INTAKE_RANGES");
  }

  const checked = ranges.map((r) => ({
    ...r,
    project: r.projectId === null ? null : destination(r.projectId),
  }));
  const requestedSpans = ranges.map((r) => ({
    startOffset: r.start,
    endOffset: r.end,
    projectId: r.projectId,
    after: r.after,
    releaseGate: r.releaseGate,
    wireBodySha256: sha256Hex(common + r.text),
  }));
  // 再送は採番・再作成より先に照合する。見出しに使う表示名が変わっても元の結果を返す。
  const prior = state.groupDispatchReceipts[dispatchId];
  if (prior) {
    if (prior.repoGroupId === repoGroupId)
      for (const d of prior.deliveries) destination(ledgerProjectId(d.projectId));
    const route = createOnly ? "create" : "existing";
    if (
      prior.originKind !== "group_coordinator" ||
      prior.originMessageId !== originMessageId ||
      prior.repoGroupId !== repoGroupId ||
      prior.route !== route ||
      !matchesAllocation(
        prior,
        {
          repoGroupId,
          dispatchId,
          originKind: "group_coordinator",
          originMessageId,
          route,
          allocation: { sharedEndOffset: common.length, spans: requestedSpans },
        },
        ledgerProjectId,
        true,
      )
    )
      invalid("DISPATCH_ID_CONFLICT");
    return { kind: "duplicate" } as const;
  }

  // 先に届いた担当境界は後から書き換えられない。新規起票を含む全宛先を一度に確定する。
  const accepted = Object.values(state.groupDispatchReceipts).find(
    (r) => r.originKind === "group_coordinator" && r.originMessageId === originMessageId,
  );
  if (accepted) {
    const used = accepted.allocation;
    if (
      used &&
      ranges.some(
        (r) =>
          r.start < used.sharedEndOffset ||
          used.spans.some((s) => r.start < s.endOffset && r.end > s.startOffset),
      )
    )
      invalid("OVERLAPPING_INTAKE_RANGES");
    if (accepted.deliveries.some((d) => ids.has(ledgerProjectId(d.projectId))))
      invalid("DUPLICATE_INTAKE_TARGET");
    invalid("ORIGIN_ALREADY_DISPATCHED");
  }
  if (Object.values(state.projectIntakeReceipts).some((i) => i.dispatchId === dispatchId))
    invalid("DISPATCH_ID_CONFLICT");

  validateDependencies(ranges);
  return {
    kind: "new",
    group,
    checked,
    ranges,
    requestedSpans,
    common,
    dispatchId,
    createOnly,
  } as const;
}

export function decideGroupAction(
  state: State,
  cmd: GroupCoordinatorAction,
  ctx: Context,
  decide: import("./types.js").Decide,
) {
  const inspected = inspectGroupAction(state, cmd);
  const { repoGroupId, originMessageId } = cmd;
  if (inspected.kind === "duplicate") return finalizeDecision(state, [], []);
  if (inspected.kind === "close") {
    const { projectId } = inspected;
    return finalizeDecision(
      state,
      [
        {
          ...base(ctx, GLOBAL_SCOPE, repoGroupId),
          eventType: "GroupProjectCloseProposed",
          payload: { repoGroupId, projectId, originMessageId },
        },
      ],
      [],
    );
  }
  const { group, checked, ranges, requestedSpans, common, dispatchId, createOnly } = inspected;
  let next = state;
  const events: DomainEvent[] = [];
  const assignments = checked.map(({ start, end, text, project }) => {
    if (project) return { startOffset: start, endOffset: end, text, project, createProject: false };
    const projectId = ctx.nextId();
    const created = decideGroupedProject(
      next,
      {
        type: "CreateProject",
        repoGroupId,
        expectedGroupVersion: group.version,
        projectId,
        primaryThreadId: "",
        name: chatTitle(text),
        defaultCoordinatorEngine: group.defaultCoordinatorEngine,
        defaultWorkerEngine: group.defaultWorkerEngine,
      },
      ctx,
      decide,
    );
    events.push(...created.events);
    next = created.nextState;
    const fresh = next.projects[projectId];
    if (!fresh) invalid("INVALID_GROUP_PROJECT");
    return { startOffset: start, endOffset: end, text, project: fresh, createProject: true };
  });
  const projectIds = assignments.map((a) => a.project.id);
  const reserved = ranges.some((r) => r.after.length);
  const targets = assignments.map(({ text, project }) => {
    const header = scopeHeader(next, repoGroupId, project.id, projectIds);
    if (reserved) {
      // 予約の本文・ハッシュは原文のみ。改名後も単独配達できる長さを受理時に確保する。
      validateText(header + common + text);
      validateText(scopeHeader(next, repoGroupId, project.id, projectIds, true) + common + text);
    }
    return { projectId: project.id, text: common + (reserved ? "" : header) + text };
  });
  const { request } = inspectDispatch(
    state,
    dispatchId,
    repoGroupId,
    createOnly ? [] : targets,
    createOnly ? targets[0] : undefined,
    originMessageId,
  );
  const allocation = {
    sharedEndOffset: common.length,
    spans: assignments.map(({ startOffset, endOffset, project, createProject }, index) => {
      const terms = requestedSpans[index];
      if (!terms) invalid("INVALID_INTAKE_RANGE");
      return { ...terms, startOffset, endOffset, projectId: project.id, createProject };
    }),
  };
  events.push(...accept(next, ctx, { ...request, allocation }, targets));
  return finalizeDecision(state, events, []);
}

export function decideGroup(
  state: State,
  cmd: Exclude<RepoGroupCommand, { type: "CancelGroupCoordinatorTurn" }>,
  ctx: Context,
): DecisionResult {
  if (cmd.type === "SendGroupPrompt") return groupPrompt(state, cmd, ctx);
  if (cmd.type === "ReleaseProjectIntake" || cmd.type === "CancelProjectIntakeReservation")
    return manualReservation(state, cmd, ctx);
  if (cmd.type === "EnqueueProjectIntake") {
    if (
      ("originKind" in cmd && cmd.originKind !== "human_direct") ||
      ("originMessageId" in cmd && cmd.originMessageId !== null)
    )
      invalid("INVALID_DISPATCH_ORIGIN");
    const { request, remaining } = inspectDispatch(
      state,
      cmd.dispatchId,
      cmd.repoGroupId,
      cmd.targets,
    );
    return finalizeDecision(
      state,
      remaining.length ? accept(state, ctx, request, remaining) : [],
      [],
    );
  }
  const p = state.projects[cmd.projectId];
  if (
    cmd.type === "CloseProject" ||
    cmd.type === "AssignProjectRepoGroup" ||
    cmd.type === "CreateRepoGroupFromProject"
  ) {
    if (!p || isHidden(p)) invalid("INVALID_PROJECT");
    if (cmd.type === "CloseProject") return closeProject(state, ctx, p, cmd);
    if (cmd.type === "AssignProjectRepoGroup") {
      if (cmd.repoGroupId !== null) activeGroup(state, cmd.repoGroupId, cmd.expectedGroupVersion);
      return finalizeDecision(
        state,
        [assign(state, ctx, p, cmd.repoGroupId, cmd.repositoryLinks)],
        [],
      );
    }
  }
  const id = cmd.repoGroupId;
  if (!validId(id)) invalid("INVALID_GROUP");
  const old = state.repoGroups[id];
  if (cmd.type === "UpdateRepoGroup") {
    const current = activeGroup(state, id);
    checkVersion(current.version, cmd.expectedVersion);
    if (cmd.contextEdit !== undefined) {
      const documentKeys = new Set([
        "type",
        "projectId",
        "repoGroupId",
        "expectedVersion",
        "contextEdit",
      ]);
      if (Object.keys(cmd).some((key) => !documentKeys.has(key))) invalid("MIXED_GROUP_UPDATE");
      const edit = cmd.contextEdit;
      if (
        !edit ||
        (edit.docName !== "architecture" && edit.docName !== "discoveries") ||
        !Array.isArray(edit.sections)
      )
        invalid("INVALID_GROUP_CONTEXT");
      const doc = state.repoGroupContextDocs[`${id}:${edit.docName}`];
      if (!doc) invalid("MISSING_GROUP_CONTEXT");
      checkVersion(doc.version, edit.expectedDocVersion);
      const ids = new Set<string>();
      const sections = edit.sections.map((s) => {
        if (
          !validId(s?.sectionId) ||
          ids.has(s.sectionId) ||
          typeof s.heading !== "string" ||
          !s.heading.trim() ||
          typeof s.body !== "string" ||
          !s.body.trim()
        )
          invalid("INVALID_SECTION");
        ids.add(s.sectionId);
        return { sectionId: s.sectionId, heading: s.heading, body: s.body };
      });
      const entries: RepoGroupContextEntry[] = [];
      // discoveries の既存記録は出所を残し、変更・削除したものだけを退役させる。
      if (edit.docName === "discoveries") {
        const active = Object.values(state.repoGroupContextEntries).filter(
          (e) => e.repoGroupId === id && e.docName === "discoveries" && e.status !== "retired",
        );
        const replacements = new Map(sections.map((s) => [s.sectionId, s]));
        for (const e of active) {
          const next = replacements.get(e.id);
          if (next && e.title === next.heading && e.body === next.body) replacements.delete(e.id);
          else
            entries.push({
              ...e,
              status: "retired",
              retiredReason: next ? "superseded" : "obsolete",
              retiredAtVersion: doc.version + 1,
            });
        }
        for (const s of replacements.values())
          entries.push({
            id: ctx.nextId(),
            repoGroupId: id,
            docName: "discoveries",
            authorRole: "user",
            sourceProjectId: null,
            sourceThreadId: null,
            title: s.heading,
            body: s.body,
            status: "active",
            versionAdded: doc.version + 1,
            createdAt: ctx.now,
          });
      }
      return finalizeDecision(
        state,
        [
          {
            ...base(ctx, GLOBAL_SCOPE, id),
            eventType: "RepoGroupContextUpdated",
            payload: {
              doc: {
                ...doc,
                version: doc.version + 1,
                lastRewriteVersion: doc.version + 1,
                sections: edit.docName === "architecture" ? sections : [],
                updatedAt: ctx.now,
              },
              entries,
            },
          },
        ],
        [],
      );
    }
    const updated = editedDefaults(ctx, current, cmd);
    const group = {
      ...updated,
      version: current.version + 1,
      name: cmd.name ?? current.name,
      defaultCoordinatorEngine: cmd.defaultCoordinatorEngine ?? current.defaultCoordinatorEngine,
      defaultWorkerEngine: cmd.defaultWorkerEngine ?? current.defaultWorkerEngine,
    };
    const repos = cmd.repositories?.map((r) => ({ ...r, repoGroupId: id }));
    return finalizeDecision(state, [groupEvent(state, ctx, group, repos)], []);
  }
  if (old) invalid("GROUP_EXISTS");
  const initial: RepoGroup = {
    id,
    version: 1,
    name: cmd.name,
    coordinatorThreadId: null,
    createdAt: ctx.now,
    updatedAt: ctx.now,
    maxConcurrentWorkers: 4,
    worktreeSetupScript: null,
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
  };
  const links: Record<string, string> = {};
  let group: RepoGroup;
  let repositories: RepoGroupRepository[];
  if (cmd.type === "CreateRepoGroupFromProject") {
    if (!p || p.repoGroupId) invalid("ALREADY_GROUPED");
    group = { ...initial, ...defaults(p) };
    repositories = Object.values(state.repositories)
      .filter((r) => r.projectId === p.id)
      .map((r) => {
        const { projectId, groupRepoId, ...repo } = r;
        const spec = state.verificationSpecs[r.id];
        const repoId = ctx.nextId();
        links[r.id] = repoId;
        return {
          ...repo,
          id: repoId,
          repoGroupId: id,
          ...(spec ? { verificationSpec: verificationInput(spec) } : {}),
        };
      });
  } else {
    group = {
      ...editedDefaults(ctx, initial, cmd),
      defaultCoordinatorEngine: cmd.defaultCoordinatorEngine ?? initial.defaultCoordinatorEngine,
      defaultWorkerEngine: cmd.defaultWorkerEngine ?? initial.defaultWorkerEngine,
    };
    repositories = (cmd.repositories ?? []).map((r) => ({ ...r, repoGroupId: id }));
  }
  const events = [groupEvent(state, ctx, group, repositories)];
  for (const docName of ["architecture", "discoveries"] as const)
    events.push({
      ...base(ctx, GLOBAL_SCOPE, id),
      eventType: "RepoGroupContextUpdated",
      payload: {
        doc: {
          repoGroupId: id,
          docName,
          sections: [],
          version: 1,
          lastRewriteVersion: 0,
          updatedAt: ctx.now,
        },
        entries: [],
      },
    });
  if (cmd.type === "CreateRepoGroupFromProject" && p)
    events.push(assign(applyEventsToState(state, events), ctx, p, id, links));
  return finalizeDecision(state, events, []);
}

function normalized(path: string) {
  return path
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/$/, "");
}
export function assertGroupAdoption(state: State, projectId: string, threadIds: readonly string[]) {
  if (!state.projects[projectId]?.repoGroupId) return;
  if (
    Object.values(state.decisions).some(
      (d) =>
        d.status === "pending" &&
        d.projectId === projectId &&
        d.reason === "group_checkpoint_conflict" &&
        (!threadIds.length || !d.threadId || threadIds.includes(d.threadId)),
    )
  )
    invalid("GROUP_CONFLICT_PENDING");
}
export function reverifyGroupConflict(
  state: State,
  decisionId: string,
  ctx: Context,
  result: DecisionResult,
) {
  const d = state.decisions[decisionId];
  if (d?.reason !== "group_checkpoint_conflict" || !d.threadId) return result;
  const next = result.nextState;
  const worker = next.threads[d.threadId];
  const repoId = next.worktrees[d.threadId]?.repoId ?? worker?.repoId;
  if (
    !worker ||
    worker.status === "archived" ||
    !repoId ||
    !getRepoVerificationSpec(next, repoId) ||
    Object.values(next.decisions).some(
      (peer) =>
        peer.threadId === worker.id &&
        peer.reason === "group_checkpoint_conflict" &&
        peer.status === "pending",
    )
  )
    return result;
  const events: DomainEvent[] = [];
  for (const adoption of Object.values(next.decisions)) {
    if (
      adoption.kind === "adopt" &&
      adoption.threadId === worker.id &&
      adoption.status === "pending"
    )
      emitInvalidateDecision(ctx, adoption, "superseded", "group_checkpoint_conflict", events);
  }
  const verification = decideRunVerification(
    applyEventsToState(next, events),
    {
      type: "RunVerification",
      projectId: worker.projectId,
      threadId: worker.id,
      repoId,
      baseTarget: "local",
    },
    ctx,
  );
  return {
    nextState: verification.nextState,
    events: [...result.events, ...events, ...verification.events],
    outboxEffects: [...result.outboxEffects, ...verification.outboxEffects],
  };
}

interface GroupCheckpoint {
  readonly threadId: string;
  readonly projectId: string;
  readonly ref: string;
  readonly checkoutIdentity: string | undefined;
  readonly root: string;
  readonly files: ReadonlySet<string>;
  readonly unreadable: boolean;
}

// Fork・Compare・/btw の子は初回の変更まで親と同じ参照を持つ。基点 OID は対象外。
// quota や手動取得で参照だけが進んだ場合は、変更範囲が不明なまま採用させない。
function groupCheckpoints(state: State, group: string) {
  const entries = new Map<string, GroupCheckpoint>();
  const index = getStateIndex(state);
  for (const project of Object.values(state.projects)) {
    if (project.repoGroupId !== group || isHidden(project)) continue;
    for (const id of index.threadIdsByProject.get(project.id) ?? []) {
      const thread = state.threads[id];
      const ref = activeWorkerCheckpointRef(state, thread);
      if (!thread || !ref || isWorkerThreadAdopted(state, project.id, thread)) continue;
      const repo = state.repositories[state.worktrees[id]?.repoId ?? thread.repoId ?? ""];
      if (!repo) continue;
      const checkpoint = state.checkpointPathsByRef[ref];
      entries.set(id, {
        threadId: id,
        projectId: project.id,
        ref,
        checkoutIdentity: repo.checkoutIdentity,
        root: normalized(repo.rootPath),
        files: new Set(checkpoint?.paths.map(normalized)),
        unreadable: !checkpoint || checkpoint.unreadable === true,
      });
    }
  }
  return entries;
}

function checkpointMatches(
  own: GroupCheckpoint,
  checkpoints: ReadonlyMap<string, GroupCheckpoint>,
) {
  const matches = [];
  for (const other of checkpoints.values()) {
    if (
      other.projectId === own.projectId ||
      (own.root !== other.root &&
        !(own.checkoutIdentity && own.checkoutIdentity === other.checkoutIdentity))
    )
      continue;
    const unreadable = own.unreadable || other.unreadable;
    let count = 0;
    const paths: string[] = [];
    if (!unreadable) {
      for (const path of own.files) {
        if (!other.files.has(path)) continue;
        count++;
        if (paths.length < 20) paths.push(path);
      }
      if (!count) continue;
    }
    matches.push({
      peer: other.threadId,
      checkpoints: [own.ref, other.ref].sort(),
      unreadable,
      count: unreadable ? null : count,
      paths,
    });
  }
  return matches.sort((a, b) => (a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0));
}

export function checkGroupOverlap(
  state: State,
  cmd: Command,
  ctx: Context,
  result: DecisionResult,
): DecisionResult {
  const before = state.projects[cmd.projectId];
  const after = result.nextState.projects[cmd.projectId];
  const previousGroup = before?.repoGroupId;
  const group = after?.repoGroupId;
  if (!group && !previousGroup) return result;
  // 先に兄弟の変更が確定していれば、分岐した全候補も作成時点で採用を保留する。
  const changed = new Set<string>();
  let archived = false;
  const membershipChanged = previousGroup !== group || isHidden(before) !== isHidden(after);
  if (membershipChanged && group && !isHidden(after)) {
    const next = result.nextState;
    for (const id of getStateIndex(next).threadIdsByProject.get(cmd.projectId) ?? []) {
      if (activeWorkerCheckpointRef(next, next.threads[id])) changed.add(id);
    }
  }
  for (const event of result.events) {
    if (
      event.eventType === "ProjectClosed" ||
      (event.eventType === "ThreadStatusChanged" && event.payload.status === "archived")
    )
      archived = true;
    if (event.eventType === "ThreadCreated") {
      const { thread } = event.payload;
      if (activeWorkerCheckpointRef(result.nextState, thread)) changed.add(thread.id);
    } else if (
      event.eventType === "ManualCheckpointCaptured" ||
      ((event.eventType === "TurnCompleted" || event.eventType === "TurnFailed") &&
        event.payload.endCheckpointRef)
    ) {
      const worker = result.nextState.threads[event.payload.threadId];
      if (worker?.role === "worker" && !worker.readOnly) changed.add(worker.id);
    }
  }
  // 読取専用スナップショットの差分も、後から分岐する子のためにイベントに残す。
  if (cmd.type === "CompleteTurn" && cmd.endCheckpointRef && ctx.checkpointPaths) {
    const files = [...new Set(ctx.checkpointPaths.map(normalized))];
    const recorded = result.events.map((e) =>
      e.eventType === "TurnCompleted" && e.payload.threadId === cmd.threadId
        ? {
            ...e,
            payload: {
              ...e.payload,
              checkpointPaths: files,
              ...(ctx.checkpointDiffUnreadable ? { checkpointDiffUnreadable: true } : {}),
            },
          }
        : e,
    );
    result = finalizeDecision(state, recorded, result.outboxEffects);
  }
  if (!changed.size && !archived && !membershipChanged) return result;

  // アーカイブや重複解消で相手を失った確認も、同一トランザクションで失効させる。
  const next = result.nextState;
  const pending = new Map<string, Decision[]>();
  for (const d of Object.values(next.decisions)) {
    if (
      !d.threadId ||
      !d.projectId ||
      d.reason !== "group_checkpoint_conflict" ||
      d.status !== "pending" ||
      !(
        d.projectId === cmd.projectId ||
        (group && next.projects[d.projectId]?.repoGroupId === group) ||
        (previousGroup && next.projects[d.projectId]?.repoGroupId === previousGroup)
      )
    )
      continue;
    const prior = pending.get(d.threadId) ?? [];
    prior.push(d);
    pending.set(d.threadId, prior);
  }
  if (!changed.size && !pending.size) return result;
  // 移動元の未決分と移動先の新しい相手を、変更後の所属ごとに独立して照合する。
  const groups = new Map<string, Map<string, GroupCheckpoint>>();
  const affected = new Set([...pending.keys(), ...changed]);
  const events: DomainEvent[] = [];
  for (const threadId of affected) {
    // 兄弟が三件以上あれば、相手側の他の重複も含めて根拠を作り直す。
    const worker = next.threads[threadId];
    const current = worker && next.projects[worker.projectId]?.repoGroupId;
    if (current && !groups.has(current)) groups.set(current, groupCheckpoints(next, current));
    const checkpoints = current ? groups.get(current) : undefined;
    const own = checkpoints?.get(threadId);
    const matches = own && checkpoints ? checkpointMatches(own, checkpoints) : [];
    // Set の反復中に追加した相手も、このトランザクションで一度ずつ照合する。
    if (changed.has(threadId)) {
      for (const match of matches) affected.add(match.peer);
    }
    const sourceRefId =
      own && matches.length
        ? `group-conflict:${sha256Hex(own.checkoutIdentity || own.root)}:${sha256Hex(JSON.stringify(matches))}:${threadId}`
        : undefined;
    const prior = pending.get(threadId) ?? [];
    const retained = prior.find((d) => d.sourceRefId === sourceRefId);
    for (const d of prior) {
      if (d !== retained)
        emitInvalidateDecision(ctx, d, "superseded", "group_checkpoint_changed", events);
    }
    if (!own || !sourceRefId || retained) continue;
    const summary = JSON.stringify({ threadId, matches });
    const projectId = own.projectId;
    const unreadable = matches.some((m) => m.unreadable);
    const d = buildEscalateQuestionDecision({
      ctx,
      state: next,
      projectId,
      decisionId: ctx.nextId(),
      sourceRefId,
      reason: "group_checkpoint_conflict",
      question: unreadable
        ? "兄弟 Project との変更差分を読み取れません。両方のチェックポイントを確認し、再検証してください。"
        : "兄弟 Project と変更ファイルが重複しています。調整後に再検証してください。",
      options: [{ id: "reviewed", label: "調整済み", riskLevel: "high", action: "dismiss" }],
      recommendedOptionId: null,
      blockedThreadIds: [threadId],
      blockedNodeIds: [],
      trustLevel: resolveThreadTrustLevel(next, threadId),
    });
    emitUpsertDecisionEvent(ctx, { ...d, evidence: { summary } }, events);
  }
  return events.length
    ? {
        ...result,
        events: [...result.events, ...events],
        nextState: applyEventsToState(next, events),
      }
    : result;
}
