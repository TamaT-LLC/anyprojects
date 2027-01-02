import {
  isEngineAccountOverridesPatch,
  isWorkRequestOutcome,
  MAX_GLOBAL_INTAKE_TARGETS,
  normalizeWorktreeCopyPaths,
} from "@anyprojects/contracts";
import { CommandQueueError } from "../../runtime/command-queue.js";
import {
  ALL_ENGINE_IDS,
  ALL_ROUTING_SLOTS,
  CHAT_SCOPE,
  type ClientCommandPayload,
  type ClientFrame,
  isDiffRequest,
  isElicitationAction,
  isEngineAuthAction,
  isFilePreviewAction,
  isMcpProfileName,
  isPermissionMode,
  isPrivilegedRequestFrame,
  isReservedScope,
  isSurfaceId,
  isSurfaceSubmission,
  isSurfaceValues,
  MAX_INHERITED_MCP_SERVERS,
  parseSlotRouteOverrideInput,
  REMOTE_COMMAND_ACCESS,
  type ReviewGuideRequest,
} from "./protocol.js";

const VALID_ENGINE_IDS: ReadonlySet<unknown> = new Set(ALL_ENGINE_IDS);
const VALID_ROUTING_SLOTS: ReadonlySet<unknown> = new Set(ALL_ROUTING_SLOTS);
const VALID_PROOF_MODES: ReadonlySet<unknown> = new Set(["standard", "red_green"]);
const VALID_NETWORK_MODES: ReadonlySet<unknown> = new Set(["none", "loopback", "full"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateClientCommandPayloadFields(payload: ClientCommandPayload): void {
  if (
    (payload.type === "StartChat" || payload.type === "SendPrompt") &&
    payload.learnMode !== undefined &&
    typeof payload.learnMode !== "boolean"
  )
    throw new CommandQueueError("INVALID_COMMAND", "Invalid learnMode");
  if (!Object.hasOwn(REMOTE_COMMAND_ACCESS, payload.type)) {
    throw new CommandQueueError(
      "UNSUPPORTED_COMMAND",
      `Unsupported command "${String(payload.type)}". Restart the AnyProjects daemon to finish updating.`,
    );
  }
  switch (payload.type) {
    case "ReleaseProjectIntake":
    case "CancelProjectIntakeReservation":
      if (
        ![payload.projectId, payload.repoGroupId, payload.intakeId].every(
          (id) => isNonEmptyString(id) && id.length <= 256 && !Object.hasOwn(Object.prototype, id),
        )
      )
        throw new CommandQueueError("INVALID_COMMAND", "予約の識別子が不正です");
      break;
    case "HandoffChatToCoordinator": {
      const { projectId, threadId, destination, expectedRevision, turnId, userMessageId } = payload;
      if (
        !isNonEmptyString(projectId) ||
        !isNonEmptyString(threadId) ||
        (expectedRevision !== undefined &&
          (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) ||
        (turnId !== undefined && !isNonEmptyString(turnId)) ||
        (userMessageId !== undefined && !isNonEmptyString(userMessageId)) ||
        (projectId === CHAT_SCOPE
          ? !(
              destination?.kind === "project" ||
              (destination?.kind === "new" &&
                isNonEmptyString(destination.primaryThreadId) &&
                isNonEmptyString(destination.name))
            )
          : destination !== undefined &&
            (destination?.kind !== "project" || destination.projectId !== projectId)) ||
        (destination &&
          (!isNonEmptyString(destination.projectId) || isReservedScope(destination.projectId)))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid chat handoff");
      break;
    }
    case "RecordBackgroundTurnFeedback":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.turnId)
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid feedback target");
      break;
    case "PruneStoppedPrWatch":
      if (!isNonEmptyString(payload.projectId) || !isNonEmptyString(payload.subscriptionId))
        throw new CommandQueueError("INVALID_COMMAND", "Invalid PR watch");
      break;
    case "SetExecutionPlanHold":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.planId) ||
        typeof payload.hold !== "boolean"
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid plan hold");
      break;
    case "CloseWorkRequest":
    case "ReopenWorkRequest":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.workRequestId) ||
        ("outcome" in payload &&
          (payload.type !== "CloseWorkRequest" || !isWorkRequestOutcome(payload.outcome)))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid work request");
      break;
    case "ClearQueuedThreadPrompt":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.queuedPromptId)
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid queue target");
      break;
    case "SendPrompt":
      if (
        payload.consumeQueuedPromptId !== undefined &&
        (!isNonEmptyString(payload.consumeQueuedPromptId) ||
          payload.surfaceSubmission !== undefined)
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid queued prompt");
      if (payload.targetWorkRequestId != null && !isNonEmptyString(payload.targetWorkRequestId))
        throw new CommandQueueError("INVALID_COMMAND", "Invalid targetWorkRequestId");

      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.userMessageId) ||
        typeof payload.text !== "string" ||
        (payload.turnId !== undefined && !isNonEmptyString(payload.turnId)) ||
        (payload.surfaceSubmission !== undefined &&
          (!isSurfaceSubmission(payload.surfaceSubmission) || payload.attachments !== undefined))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid SendPrompt command");
      break;
    case "GenerateReviewGuide":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.repoId) ||
        !isNonEmptyString(payload.prUrl) ||
        (payload.locale !== "ja" && payload.locale !== "en") ||
        (payload.model !== undefined &&
          (!isNonEmptyString(payload.model) || payload.model.length > 256))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid review guide command");
      break;
    case "SetFolderSharedWrite":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.repoId) ||
        typeof payload.sharedWrite !== "boolean"
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid folder settings");
      break;
    case "AttachRepository":
      if (
        !isNonEmptyString(payload.rootPath) ||
        (payload.kind !== undefined && payload.kind !== "git" && payload.kind !== "folder")
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid folder path or kind");
      break;
    case "ReviewContextCuration":
    case "RevertContextCuration":
      if (
        !isNonEmptyString(payload.projectId) ||
        (payload.type === "ReviewContextCuration"
          ? !isNonEmptyString(payload.proposalId) ||
            !["accept", "reject"].includes(payload.decision)
          : !isNonEmptyString(payload.curationId))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid curation command");
      break;
    case "TrashPastArenas": {
      if (!isNonEmptyString(payload.projectId))
        throw new CommandQueueError("INVALID_COMMAND", "TrashPastArenas requires projectId");
      const ids = payload.arenaGroupIds;
      if (ids !== undefined && (!Array.isArray(ids) || !ids.every(isNonEmptyString)))
        throw new CommandQueueError("INVALID_STATE", "Invalid comparison IDs.");
      break;
    }
    case "TrashArchivedWorkers": {
      if (!isNonEmptyString(payload.projectId))
        throw new CommandQueueError("INVALID_COMMAND", "TrashArchivedWorkers requires projectId");
      const ids = payload.workerThreadIds;
      if (ids !== undefined && (!Array.isArray(ids) || !ids.every(isNonEmptyString)))
        throw new CommandQueueError("INVALID_STATE", "Invalid worker IDs.");
      break;
    }
    case "ManageLibraryItem": {
      const { projectId, target, action, expectedVersion } = payload;
      if (
        !isNonEmptyString(projectId) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0 ||
        !(
          target?.kind === "project" ||
          (target?.kind === "arena" && isNonEmptyString(target.arenaGroupId)) ||
          ((target?.kind === "worker" || target?.kind === "chat") &&
            isNonEmptyString(target.threadId))
        ) ||
        !(
          action?.kind === "archive" ||
          action?.kind === "restore" ||
          action?.kind === "delete" ||
          (action?.kind === "rename" && typeof action.name === "string") ||
          (action?.kind === "trash" &&
            (action.chats === undefined || action.chats === "keep" || action.chats === "trash"))
        )
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid library item command");
      break;
    }
    case "RunIntegrationTrain": {
      if (!isNonEmptyString(payload.projectId)) {
        throw new CommandQueueError("INVALID_COMMAND", "RunIntegrationTrain requires projectId");
      }
      if (
        !Array.isArray(payload.threadIds) ||
        payload.threadIds.length === 0 ||
        !payload.threadIds.every((id) => isNonEmptyString(id))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunIntegrationTrain requires a non-empty threadIds string array",
        );
      }
      if (
        payload.repoId !== undefined &&
        payload.repoId !== null &&
        !isNonEmptyString(payload.repoId)
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "RunIntegrationTrain repoId must be valid");
      }
      if (
        payload.planId !== undefined &&
        payload.planId !== null &&
        !isNonEmptyString(payload.planId)
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "RunIntegrationTrain planId must be valid");
      }
      if (
        payload.targetNodeId !== undefined &&
        payload.targetNodeId !== null &&
        !isNonEmptyString(payload.targetNodeId)
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunIntegrationTrain targetNodeId must be valid",
        );
      }
      if (
        payload.baseTarget !== undefined &&
        payload.baseTarget !== "local" &&
        payload.baseTarget !== "remote"
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunIntegrationTrain baseTarget must be local or remote",
        );
      }
      break;
    }

    case "RunWorkspaceVerification": {
      if (!isNonEmptyString(payload.projectId) || !isNonEmptyString(payload.threadId)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunWorkspaceVerification requires projectId and threadId",
        );
      }
      if (!Array.isArray(payload.commands) || payload.commands.length === 0) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunWorkspaceVerification requires a non-empty commands array",
        );
      }
      for (const cmd of payload.commands) {
        if (
          !cmd ||
          typeof cmd !== "object" ||
          !isNonEmptyString(cmd.id) ||
          !isNonEmptyString(cmd.label) ||
          !isNonEmptyString(cmd.executable) ||
          !Array.isArray(cmd.args) ||
          !cmd.args.every((arg: unknown) => typeof arg === "string") ||
          (cmd.networkMode !== undefined && !VALID_NETWORK_MODES.has(cmd.networkMode))
        ) {
          throw new CommandQueueError(
            "INVALID_COMMAND",
            "RunWorkspaceVerification contains an invalid VerificationCommandSpec",
          );
        }
      }
      break;
    }

    case "RunVerification": {
      if (payload.proofMode !== undefined && !VALID_PROOF_MODES.has(payload.proofMode)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          `Invalid proofMode "${String(payload.proofMode)}"`,
        );
      }
      if (
        payload.reproCommandIds !== undefined &&
        (!Array.isArray(payload.reproCommandIds) ||
          !payload.reproCommandIds.every((id) => isNonEmptyString(id)))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunVerification reproCommandIds must be an array of non-empty strings",
        );
      }
      break;
    }

    case "UpdateThreadPermissionMode": {
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        (payload.permissionMode !== null && !isPermissionMode(payload.permissionMode))
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid thread permission mode update");
      }
      break;
    }

    case "ArchiveWorkers": {
      if (
        !isNonEmptyString(payload.projectId) ||
        !Array.isArray(payload.threadIds) ||
        payload.threadIds.length === 0 ||
        !payload.threadIds.every((id) => isNonEmptyString(id))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ArchiveWorkers requires a non-empty array of worker thread IDs",
        );
      }
      break;
    }

    case "ForkThread":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.sourceThreadId) ||
        (payload.fromTurnId !== undefined &&
          (!isNonEmptyString(payload.fromTurnId) || payload.fromSeq !== undefined)) ||
        (payload.fromSeq !== undefined &&
          (!Number.isSafeInteger(payload.fromSeq) || payload.fromSeq < 0)) ||
        (payload.engine !== undefined && !VALID_ENGINE_IDS.has(payload.engine)) ||
        (payload.title !== undefined && typeof payload.title !== "string")
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid fork parameters");
      break;
    case "UpdateProjectSettings": {
      if (
        payload.engineAccountOverrides !== undefined &&
        !isEngineAccountOverridesPatch(payload.engineAccountOverrides)
      )
        throw new CommandQueueError("INVALID_INPUT", "Invalid engineAccountOverrides");
      if (
        payload.worktreeCopyPaths !== undefined &&
        !normalizeWorktreeCopyPaths(payload.worktreeCopyPaths)
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid worktree copy paths");
      if (payload.permissionMode !== undefined && !isPermissionMode(payload.permissionMode)) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid project permission mode");
      }
      if (payload.slotProfileOverrides !== undefined) {
        if (
          typeof payload.slotProfileOverrides !== "object" ||
          payload.slotProfileOverrides === null ||
          Array.isArray(payload.slotProfileOverrides)
        ) {
          throw new CommandQueueError(
            "INVALID_COMMAND",
            "UpdateProjectSettings slotProfileOverrides must be a plain object",
          );
        }
        for (const [slot, profileId] of Object.entries(payload.slotProfileOverrides)) {
          if (!VALID_ROUTING_SLOTS.has(slot)) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid routing slot "${slot}" in slotProfileOverrides`,
            );
          }
          if (profileId !== null && profileId !== undefined && !isNonEmptyString(profileId)) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid profileId for slot "${slot}" in slotProfileOverrides`,
            );
          }
        }
      }
      if (payload.slotRouteOverrides !== undefined) {
        const overrides: unknown = payload.slotRouteOverrides;
        if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
          throw new CommandQueueError(
            "INVALID_COMMAND",
            "UpdateProjectSettings slotRouteOverrides must be a plain object",
          );
        }
        for (const [slot, override] of Object.entries(overrides)) {
          if (!VALID_ROUTING_SLOTS.has(slot)) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid routing slot "${slot}" in slotRouteOverrides`,
            );
          }
          if (override === null) continue;
          const parsed = parseSlotRouteOverrideInput(override);
          if (!parsed.ok) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid slotRouteOverrides for slot "${slot}": ${parsed.error}`,
            );
          }
        }
      }
      break;
    }

    case "ResolveElicitation": {
      if (!isNonEmptyString(payload.projectId) || !isNonEmptyString(payload.elicitationId)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ResolveElicitation requires projectId and elicitationId",
        );
      }
      if (!isElicitationAction(payload.action)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ResolveElicitation action must be accept, decline, or cancel",
        );
      }
      if (
        payload.content !== undefined &&
        (typeof payload.content !== "object" ||
          payload.content === null ||
          Array.isArray(payload.content))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ResolveElicitation content must be a plain object when provided",
        );
      }
      break;
    }

    default:
      break;
  }
}

function isPlainMediaRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMediaRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

export function isClientFrame(value: unknown): value is ClientFrame {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as { t?: unknown; requestId?: unknown; commandId?: unknown; arenaId?: unknown };
  if (obj.t === "requestVerificationCatalog" || obj.t === "requestVerificationArtifact") {
    const f = value as { repoId?: unknown; threadId?: unknown; path?: unknown };
    return (
      isValidMediaRequestId(obj.requestId) &&
      (f.repoId === undefined || isValidMediaRequestId(f.repoId)) &&
      (f.threadId === undefined || isValidMediaRequestId(f.threadId)) &&
      (obj.t === "requestVerificationCatalog" ||
        (typeof f.path === "string" && f.path.length <= 1024))
    );
  }
  if (obj.t === "requestProjectInstructions")
    return (
      isValidMediaRequestId(obj.requestId) &&
      "projectId" in value &&
      isValidMediaRequestId(value.projectId)
    );
  if (obj.t === "resolveMcpReadiness")
    return (
      "threadId" in value &&
      isValidMediaRequestId(value.threadId) &&
      value.threadId.trim() !== "" &&
      "turnId" in value &&
      isValidMediaRequestId(value.turnId) &&
      value.turnId.trim() !== "" &&
      (!("attempt" in value) ||
        (typeof value.attempt === "number" &&
          Number.isSafeInteger(value.attempt) &&
          value.attempt > 0)) &&
      "action" in value &&
      (value.action === "retry" || value.action === "continue")
    );
  if (obj.t === "requestAntigravityMcpStatus") return isValidMediaRequestId(obj.requestId);
  if (obj.t === "updateAntigravityMcpInheritance") {
    const f = value as Record<string, unknown>;
    return (
      isValidMediaRequestId(obj.requestId) &&
      (f.mode === "default_user" || f.mode === "managed_profile") &&
      (f.action === undefined || f.action === "save" || f.action === "unlink") &&
      Array.isArray(f.inheritedServerNames) &&
      f.inheritedServerNames.length <= MAX_INHERITED_MCP_SERVERS &&
      f.inheritedServerNames.every(isMcpProfileName)
    );
  }
  if (obj.t === "privileged.request") return isPrivilegedRequestFrame(value);
  if (obj.t === "engineAuth.request") {
    return (
      isValidMediaRequestId(obj.requestId) && "action" in value && isEngineAuthAction(value.action)
    );
  }
  if (obj.t === "filePreview.request") {
    return (
      isValidMediaRequestId(obj.requestId) &&
      isFilePreviewAction((value as { action?: unknown }).action)
    );
  }
  if (obj.t === "requestArenaPreview" || obj.t === "releaseArenaPreview") {
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (obj.t === "releaseArenaPreview" ||
        (typeof obj.arenaId === "string" && obj.arenaId.length > 0 && obj.arenaId.length <= 128))
    );
  }
  if (obj.t === "requestRepositoryDirectory") {
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length <= 128 &&
      "path" in value &&
      typeof value.path === "string" &&
      value.path.length <= 4096
    );
  }
  if (obj.t === "requestPickRepositoryDirectories") {
    const { defaultPath, multiple } = value as { defaultPath?: unknown; multiple?: unknown };
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (defaultPath === undefined ||
        (typeof defaultPath === "string" && defaultPath.length <= 4096)) &&
      (multiple === undefined || typeof multiple === "boolean")
    );
  }
  if (obj.t === "attachment") return isValidMediaRequestId(obj.requestId);
  if (obj.t === "requestModelCatalog" || obj.t === "requestCommandCatalog") {
    const { threadId, engine, forceRefresh } = value as {
      threadId?: unknown;
      engine?: unknown;
      forceRefresh?: unknown;
    };
    return (
      VALID_ENGINE_IDS.has(engine) &&
      (obj.t !== "requestModelCatalog" ||
        forceRefresh === undefined ||
        typeof forceRefresh === "boolean") &&
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (threadId === undefined || (typeof threadId === "string" && threadId.length <= 256))
    );
  }
  if (obj.t === "requestGroupDispatchReceipt") {
    if (
      !isValidMediaRequestId(obj.requestId) ||
      !("request" in value) ||
      !value.request ||
      typeof value.request !== "object"
    )
      return false;
    const q = value.request as Record<string, unknown>;
    if (
      ![q.dispatchId, q.repoGroupId].every((id) => isNonEmptyString(id) && id.length <= 256) ||
      (q.route !== "existing" && q.route !== "create") ||
      !(q.originMessageId === null || isNonEmptyString(q.originMessageId))
    )
      return false;
    if (q.originKind !== "human_direct" && q.originKind !== "group_coordinator") return false;
    if (!("allocation" in q))
      return (
        Array.isArray(q.targets) &&
        q.targets.length <= MAX_GLOBAL_INTAKE_TARGETS &&
        (q.createBodySha256 === null || isNonEmptyString(q.createBodySha256)) &&
        q.targets.every((t) => isNonEmptyString(t?.projectId) && isNonEmptyString(t.wireBodySha256))
      );
    if (
      !q.allocation ||
      typeof q.allocation !== "object" ||
      !("spans" in q.allocation) ||
      !Array.isArray(q.allocation.spans)
    )
      return false;
    return (
      q.allocation.spans.length <= MAX_GLOBAL_INTAKE_TARGETS &&
      q.allocation.spans.every(
        (s) =>
          s &&
          Number.isSafeInteger(s.startOffset) &&
          Number.isSafeInteger(s.endOffset) &&
          (s.projectId === null || isNonEmptyString(s.projectId)) &&
          isNonEmptyString(s.wireBodySha256),
      )
    );
  }
  if (obj.t === "requestGroupDetails") {
    const { view, id, discoveries } = value as {
      view?: unknown;
      id?: unknown;
      discoveries?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (view === "group" || view === "project") &&
      typeof discoveries === "boolean" &&
      (id === null ||
        (typeof id === "string" &&
          id.length > 0 &&
          id.length <= 256 &&
          !Object.hasOwn(Object.prototype, id)))
    );
  }
  if (obj.t === "requestEngineBinaryUpdate") {
    const { engine } = value as { engine?: unknown };
    return (
      (obj.requestId === undefined ||
        (typeof obj.requestId === "string" &&
          obj.requestId.length > 0 &&
          obj.requestId.length <= 128)) &&
      (engine === undefined || VALID_ENGINE_IDS.has(engine))
    );
  }
  if (obj.t === "requestEngineUsage") {
    const { refresh, force, engine } = value as {
      refresh?: unknown;
      force?: unknown;
      engine?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (refresh === undefined || typeof refresh === "boolean") &&
      (force === undefined || typeof force === "boolean") &&
      (engine === undefined || VALID_ENGINE_IDS.has(engine))
    );
  }
  if (obj.t === "requestRoutingOutcomes") {
    return (
      isValidMediaRequestId(obj.requestId) &&
      isValidMediaRequestId((value as { projectId?: unknown }).projectId)
    );
  }
  if (obj.t === "requestReviewGuide" || obj.t === "requestReviewGuideFile") {
    const f = value as ReviewGuideRequest;
    return (
      (obj.requestId === undefined || isValidMediaRequestId(obj.requestId)) &&
      isValidMediaRequestId(f.repoId) &&
      isNonEmptyString(f.prUrl) &&
      f.prUrl.length <= 2048 &&
      (f.t === "requestReviewGuide"
        ? f.refresh === undefined || typeof f.refresh === "boolean"
        : isNonEmptyString(f.path) && f.path.length <= 4096)
    );
  }
  if (obj.t === "requestDiff") return isDiffRequest(value);
  if (obj.t === "clientPresence") {
    return (
      "foreground" in value &&
      typeof (value as { readonly foreground?: unknown }).foreground === "boolean"
    );
  }
  if (obj.t === "media.issueTicket") {
    const target = (value as { readonly target?: unknown }).target;
    return isValidMediaRequestId(obj.requestId) && isPlainMediaRecord(target);
  }
  if (obj.t === "media.open") {
    const { artifactId, target, preferMp4 } = value as {
      artifactId?: unknown;
      target?: unknown;
      preferMp4?: unknown;
    };
    const hasArtifactId =
      typeof artifactId === "string" && artifactId.length > 0 && artifactId.length <= 256;
    const hasTarget = target !== undefined && isPlainMediaRecord(target);
    return (
      isValidMediaRequestId(obj.requestId) &&
      (hasArtifactId || hasTarget) &&
      (artifactId === undefined || hasArtifactId) &&
      (target === undefined || hasTarget) &&
      (preferMp4 === undefined || typeof preferMp4 === "boolean")
    );
  }
  if (obj.t === "media.readChunk") {
    const { transferId, offset, length } = value as {
      transferId?: unknown;
      offset?: unknown;
      length?: unknown;
    };
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof transferId === "string" &&
      transferId.length > 0 &&
      transferId.length <= 128 &&
      typeof offset === "number" &&
      typeof length === "number"
    );
  }
  if (obj.t === "media.close") {
    const { transferId } = value as { transferId?: unknown };
    return (
      typeof transferId === "string" &&
      transferId.length > 0 &&
      transferId.length <= 128 &&
      (obj.requestId === undefined || isValidMediaRequestId(obj.requestId))
    );
  }
  if (obj.t === "media.listHistory") {
    const { threadId, beforeCreatedAt, limit } = value as {
      threadId?: unknown;
      beforeCreatedAt?: unknown;
      limit?: unknown;
    };
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256 &&
      (beforeCreatedAt === undefined ||
        (typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt))) &&
      (limit === undefined || (typeof limit === "number" && Number.isFinite(limit)))
    );
  }
  if (obj.t === "command") {
    return typeof obj.commandId === "string";
  }
  if (obj.t === "subscribe") {
    const excludeArchived = (value as { readonly excludeArchivedHistory?: unknown })
      .excludeArchivedHistory;
    return (
      (obj.requestId === undefined || isValidMediaRequestId(obj.requestId)) &&
      (excludeArchived === undefined || typeof excludeArchived === "boolean")
    );
  }
  if (obj.t === "requestSurfaceDraft" || obj.t === "saveSurfaceDraft") {
    const f = value as Record<string, unknown>;
    return (
      isValidMediaRequestId(obj.requestId) &&
      isSurfaceId(f["surfaceId"]) &&
      ["projectId", "threadId"].every(
        (k) => typeof f[k] === "string" && f[k].length > 0 && f[k].length <= 256,
      ) &&
      (obj.t === "requestSurfaceDraft" ||
        (Number.isSafeInteger(f["baseRevision"]) &&
          Number(f["baseRevision"]) > 0 &&
          Number.isSafeInteger(f["expectedDraftVersion"]) &&
          Number(f["expectedDraftVersion"]) >= 0 &&
          isSurfaceValues(f["values"])))
    );
  }
  if (obj.t === "requestHtmlArtifact") {
    const frame = value as Record<string, unknown>;
    return (
      isValidMediaRequestId(obj.requestId) &&
      ["projectId", "threadId", "artifactId"].every((key) => {
        const id = frame[key];
        return typeof id === "string" && id.length > 0 && id.length <= 256;
      })
    );
  }
  if (obj.t === "requestThreadHistory") {
    const threadId = (value as { readonly threadId?: unknown }).threadId;
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256
    );
  }
  if (obj.t === "requestTimelinePage") {
    const { threadId, beforeOrdinal, limit } = value as {
      readonly threadId?: unknown;
      readonly beforeOrdinal?: unknown;
      readonly limit?: unknown;
    };
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256 &&
      typeof beforeOrdinal === "number" &&
      Number.isSafeInteger(beforeOrdinal) &&
      beforeOrdinal >= 0 &&
      (limit === undefined ||
        (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1))
    );
  }
  return obj.t === "requestBody";
}
