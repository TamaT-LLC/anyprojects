import { MULTI_ACCOUNT_ENGINES } from "@anyprojects/contracts";
import { runWithConcurrency } from "../../git/checkpoint.js";
import { assertSafeSegment, resolveProjectFolderOrRepository } from "../../git/worktree.js";
import { OrchestratorError } from "../../orchestrator/state-machine.js";
import { CommandQueueError, type ExecutedCommandResult } from "../../runtime/command-queue.js";
import { fullDevice, hiddenThread, resolveActiveRemoteContext } from "./auth.js";
import { getHandoffReceipt, handoffChat } from "./chat-handoff.js";
import { updateClientSubscription } from "./client-index.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import { randomUUID, WebSocket } from "./platform.js";
import {
  authorizeDecisionResolution,
  authorizePermissionResolution,
  CHAT_SCOPE,
  type ClientCommandPayload,
  type Decision,
  type ExecutionPlan,
  type IntegrationTrain,
  isHidden,
  isSystemClientCommand,
  MAX_INITIAL_REPOSITORIES,
  projectRootConflict,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type SystemClientCommandPayload,
  type VerificationRun,
  type VerificationSandboxMode,
  type WorkspaceVerificationRun,
} from "./protocol.js";
import { validateClientCommandPayloadFields } from "./validation.js";

interface MainDbPhase7Reader {
  getDecision?(decisionId: string): Decision | null | undefined;
  listDecisions?(projectId?: string | null): readonly Decision[];
  getVerificationRun?(runId: string): VerificationRun | null | undefined;
  listVerificationRuns?(
    filter?: string | { readonly projectId?: string },
  ): readonly VerificationRun[];
  getExecutionPlan?(planId: string): ExecutionPlan | null | undefined;
  listExecutionPlans?(projectId?: string): readonly ExecutionPlan[];
  getIntegrationTrain?(trainId: string): IntegrationTrain | null | undefined;
  listIntegrationTrains?(projectId?: string): readonly IntegrationTrain[];
  getWorkspaceVerificationRun?(runId: string): WorkspaceVerificationRun | null | undefined;
  listWorkspaceVerificationRuns?(projectId?: string): readonly WorkspaceVerificationRun[];
}

interface OrchestratorPhase7State {
  readonly decisions?: Readonly<Record<string, Decision>>;
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>>;
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>>;
  readonly integrationTrains?: Readonly<Record<string, IntegrationTrain>>;
  readonly workspaceVerificationRuns?: Readonly<Record<string, WorkspaceVerificationRun>>;
}

export async function handleClientCommand(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  commandId: string,
  payload: ClientCommandPayload,
): Promise<void> {
  try {
    if (payload.type === "HandoffChatToCoordinator") {
      const receipt = getHandoffReceipt(gateway, commandId);
      if (receipt) {
        gateway.hooks.sendFrame(client.ws, {
          t: "command.ack",
          commandId,
          ok: true,
          seq: receipt.resultSeq,
        });
        return;
      }
    }
    gateway.commandAdmissionGuard?.call(gateway.owner, payload);
    // 旧クライアントの通常発話はメッセージ ID を省略できる。
    if (
      payload.type === "SendPrompt" &&
      payload.surfaceSubmission === undefined &&
      payload.userMessageId === undefined
    )
      payload = { ...payload, userMessageId: randomUUID() };

    const groupTarget =
      payload.type === "ManageLibraryItem" && payload.target?.kind === "repo_group";
    const groupMutation =
      groupTarget ||
      [
        "CreateRepoGroup",
        "CreateRepoGroupFromProject",
        "UpdateRepoGroup",
        "AssignProjectRepoGroup",
        "SendGroupPrompt",
        "CancelGroupCoordinatorTurn",
        "EnqueueProjectIntake",
        "ReleaseProjectIntake",
        "CancelProjectIntakeReservation",
        "CloseProject",
      ].includes(payload.type) ||
      (payload.type === "CreateProject" && payload.repoGroupId !== undefined) ||
      ("alsoUpdateGroupDefault" in payload && payload.alsoUpdateGroupDefault === true);
    const authorizeGroup = () => {
      const auth = client.authContext;
      if (
        groupMutation &&
        auth.mode === "remote" &&
        (auth.scope !== "full" || !fullDevice(gateway, auth.deviceId))
      )
        throw new CommandQueueError(
          REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
          "グループ操作には full 権限が必要です",
        );
    };
    if (groupMutation) authorizeGroup();
    if (groupTarget && payload.type === "ManageLibraryItem") {
      if (payload.target.kind !== "repo_group" || !payload.target.repoGroupId)
        throw new CommandQueueError("INVALID_COMMAND", "Invalid group target");
      validateClientCommandPayloadFields({ ...payload, target: { kind: "project" } });
    } else validateClientCommandPayloadFields(payload);
    if (
      (payload.type === "CreateRepoGroup" || payload.type === "UpdateRepoGroup") &&
      payload.repositories !== undefined
    ) {
      if (
        !Array.isArray(payload.repositories) ||
        payload.repositories.length > MAX_INITIAL_REPOSITORIES
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid group repositories");
      const repositories = [];
      for (const repo of payload.repositories) {
        const resolved = await resolveProjectFolderOrRepository(
          repo.rootPath,
          repo.defaultBaseBranch ?? "main",
          [],
          { disallowedRoots: gateway.disallowedRoots },
        );
        if (resolved.kind !== (repo.kind ?? "git"))
          throw new CommandQueueError("INVALID_COMMAND", "Repository kind mismatch");
        repositories.push({ ...repo, ...resolved });
      }
      payload = { ...payload, repositories };
    }
    if (
      (payload.type === "UpdateProjectSettings" ||
        payload.type === "CreateRepoGroup" ||
        payload.type === "UpdateRepoGroup") &&
      payload.engineAccountOverrides &&
      !gateway.mainDb.getCommandReceipt(commandId)
    ) {
      // 認証操作が無効なホストでも、サーバーが保持する最新の登録一覧を使う。
      const accounts = gateway.getEngineUsageSnapshot?.call(gateway.owner).accounts;
      for (const engine of MULTI_ACCOUNT_ENGINES) {
        const id = payload.engineAccountOverrides[engine];
        if (
          accounts &&
          id &&
          id !== "default" &&
          !accounts[engine]?.accounts.some((account) => account.id === id)
        )
          throw new OrchestratorError("NOT_FOUND", "Provider account not found");
      }
    }
    if (payload.type === "HandoffChatToCoordinator") {
      const seq = await handoffChat(gateway, commandId, payload);
      gateway.hooks.sendFrame(client.ws, { t: "command.ack", commandId, ok: true, seq });
      return;
    }
    if (
      (payload.type === "ResolvePermission" || payload.type === "BatchResolvePermissions") &&
      payload.decision !== "approved" &&
      payload.decision !== "denied"
    ) {
      throw new CommandQueueError("INVALID_COMMAND", "Invalid permission decision");
    }
    if (
      (payload.type === "ResolvePermission" || payload.type === "BatchResolvePermissions") &&
      payload.decision === "approved" &&
      client.authContext.mode === "remote" &&
      client.authContext.scope === "supervisor"
    ) {
      const ids =
        payload.type === "ResolvePermission" ? [payload.permissionId] : payload.permissionIds;
      const { permissions } = gateway.commandQueue.getState();
      if (ids.some((id) => permissions[id]?.escalationReason?.code === "unassigned_local_folder"))
        throw new CommandQueueError(
          REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
          "Folder write access requires full scope",
        );
    }
    if (payload.type === "ResolvePermission") {
      const state = gateway.commandQueue.getState();
      const permission = state.permissions[payload.permissionId];
      if (!permission || state.threads[permission.threadId]?.projectId !== payload.projectId) {
        throw new OrchestratorError("NOT_FOUND", "Permission not found in project");
      }
      const authorization = authorizePermissionResolution({
        scope: client.authContext.mode === "local" ? "local" : client.authContext.scope,
        privileged: permission.privileged,
        decision: payload.decision,
      });
      if (!authorization.allowed) {
        throw new CommandQueueError(authorization.code, authorization.reason);
      }
    }
    if (
      payload.type === "SendPrompt" &&
      payload.attachments !== undefined &&
      gateway.commandQueue.getState().threads[payload.threadId]?.role === "coordinator"
    ) {
      if (!gateway.attachments) throw new Error("添付は利用できません");
      payload = {
        ...payload,
        attachments: gateway.attachments.verify(
          payload.projectId ?? CHAT_SCOPE,
          payload.threadId,
          payload.attachments,
        ),
      };
    }
    // Git 操作や購読の手動実行など、キューに入る前に副作用を伴う経路も拒否する。
    if (
      payload.type !== "ManageLibraryItem" &&
      payload.type !== "EnqueueProjectIntake" &&
      !(payload.type === "CreateProject" && payload.initialIntake) &&
      (("projectId" in payload &&
        payload.projectId &&
        isHidden(gateway.commandQueue.getState().projects[payload.projectId])) ||
        ("threadId" in payload && payload.threadId && hiddenThread(gateway, payload.threadId))) &&
      !gateway.mainDb.getCommandReceipt(commandId)
    ) {
      throw new OrchestratorError("INVALID_STATE", "Restore this item before continuing.");
    }
    const additionalRepositories: Awaited<ReturnType<typeof resolveProjectFolderOrRepository>>[] =
      [];
    if (payload.type === "CreateProject" && payload.additionalRootPaths !== undefined) {
      const paths = payload.additionalRootPaths;
      if (
        !Array.isArray(paths) ||
        paths.length >= MAX_INITIAL_REPOSITORIES ||
        !paths.every((p) => typeof p === "string" && p.trim()) ||
        (paths.length && !payload.rootPath?.trim())
      )
        throw new Error(
          `Select a primary repository and up to ${MAX_INITIAL_REPOSITORIES - 1} additional repositories.`,
        );
    }
    let primaryKind: "git" | "folder" = "git";
    let checkoutIdentity: string | undefined;
    if (
      (payload.type === "AttachRepository" ||
        (payload.type === "CreateProject" && payload.rootPath?.trim())) &&
      !gateway.mainDb.getCommandReceipt(commandId)
    ) {
      if (payload.repoId !== undefined) assertSafeSegment("repoId", payload.repoId);
      const projectId = payload.projectId;
      const connected =
        payload.type === "AttachRepository" && projectId !== undefined
          ? gateway.commandQueue.getRepositoriesForProject(projectId)
          : [];
      const base = payload.defaultBaseBranch?.trim() || "main";
      const options = { disallowedRoots: gateway.disallowedRoots };
      if (payload.type === "AttachRepository") {
        const resolved = await resolveProjectFolderOrRepository(
          payload.rootPath,
          base,
          connected.map((r) => r.rootPath),
          options,
        );
        for (const existing of connected) {
          const conflict = projectRootConflict(resolved, existing);
          if (conflict) throw new Error(conflict);
        }
        payload = {
          ...payload,
          rootPath: resolved.rootPath,
          kind: resolved.kind,
          defaultBaseBranch: resolved.defaultBaseBranch,
        };
        checkoutIdentity = resolved.checkoutIdentity;
      } else {
        const paths = [payload.rootPath ?? "", ...(payload.additionalRootPaths ?? [])];
        const outcomes: (Awaited<ReturnType<typeof resolveProjectFolderOrRepository>> | Error)[] =
          [];
        await runWithConcurrency(paths, 4, async (path, index) => {
          try {
            outcomes[index] = await resolveProjectFolderOrRepository(path, base, [], options);
          } catch (error) {
            outcomes[index] = new Error(
              `${path} — ${error instanceof Error ? error.message : "Invalid repository"}`,
            );
          }
        });
        const seen: typeof additionalRepositories = [];
        for (const outcome of outcomes) {
          if (outcome instanceof Error) throw outcome;
          for (const existing of seen) {
            const conflict = projectRootConflict(outcome, existing);
            if (conflict) throw new Error(`${outcome.rootPath} — ${conflict}`);
          }
          seen.push(outcome);
          if (!checkoutIdentity) {
            primaryKind = outcome.kind;
            checkoutIdentity = outcome.checkoutIdentity;
            payload = { ...payload, rootPath: outcome.rootPath };
          } else additionalRepositories.push(outcome);
        }
      }
    }
    // Ensure client is auto-subscribed to newly created project before delta fires
    if (
      payload.type === "CreateProject" &&
      !payload.repoGroupId &&
      client.projectId === "" &&
      payload.projectId
    ) {
      const nextThreads = new Set(client.liveThreads);
      if (payload.primaryThreadId) {
        nextThreads.add(payload.primaryThreadId);
      }
      updateClientSubscription(gateway, client, client.subscribed, payload.projectId, nextThreads);
    }

    let result: ExecutedCommandResult;
    if (isSystemClientCommand(payload)) {
      await executeSystemCommand(gateway, client, commandId, payload);
      return;
    }
    if (payload.type === "GenerateReviewGuide") {
      const command = payload;
      const admit = () => {
        gateway.commandAdmissionGuard?.call(gateway.owner, command);
        if (
          gateway.safeMode.active ||
          gateway.clients.get(client.ws) !== client ||
          client.ws.readyState !== WebSocket.OPEN ||
          !client.subscribed ||
          client.projectId !== command.projectId
        )
          throw new CommandQueueError("INVALID_STATE", "Review guide unavailable");
      };
      admit();
      if (!gateway.reviewGuides)
        throw new CommandQueueError("UNSUPPORTED", "Review guides unavailable");
      await gateway.reviewGuides.start(command, () => {
        admit();
        const ctx = client.authContext;
        if (ctx.mode === "remote") {
          // Git の照合中に失効・変更されたスコープをキャッシュから再利用しない。
          gateway.deviceContextCache.delete(ctx.deviceId);
          if (resolveActiveRemoteContext(gateway, ctx.deviceId)?.scope !== "full")
            throw new CommandQueueError(
              REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
              "Review guide unavailable",
            );
        }
      });
      gateway.hooks.sendFrame(client.ws, {
        t: "command.ack",
        commandId,
        seq: gateway.mainDb.readLatestSeq(command.projectId),
        ok: true,
      });
      return;
    }
    if (payload.type === "TriggerSubscriptionPoll") {
      if (!gateway.subscriptionPollHandler) {
        throw new CommandQueueError(
          "UNSUPPORTED",
          "Subscription runner is not configured on this server",
        );
      }
      await gateway.subscriptionPollHandler.call(gateway.owner, commandId, payload);
      gateway.hooks.sendFrame(client.ws, {
        t: "command.ack",
        commandId,
        seq: gateway.mainDb.readLatestSeq(payload.projectId),
        ok: true,
      });
      return;
    }
    if (payload.type === "CreatePullRequest") {
      result = await executeCreatePullRequest(gateway, commandId, payload);
    } else if (payload.type === "StartArena") {
      result = await executeStartArena(gateway, commandId, payload);
    } else if (payload.type === "AdoptArenaWinner") {
      result = await gateway.hooks.executeAdoptArenaWinner(commandId, payload);
    } else if (payload.type === "DiscardArena") {
      result = await gateway.hooks.executeDiscardArena(commandId, payload);
    } else if (payload.type === "UpdateRepositoryVerificationSpec" && groupMutation) {
      const cmd = payload;
      result = await gateway.commandQueue.withProjectOperation(cmd.projectId, () =>
        gateway.commandQueue.enqueueClientCommand(commandId, cmd, authorizeGroup),
      );
    } else if (payload.type === "UpdateRepositoryVerificationSpec") {
      result = gateway.updateRepositoryVerificationSpecHandler
        ? await gateway.updateRepositoryVerificationSpecHandler.call(
            gateway.owner,
            commandId,
            payload,
          )
        : await gateway.commandQueue.enqueueClientCommand(commandId, payload);
    } else if (payload.type === "RunVerification") {
      result = gateway.runVerificationHandler
        ? await gateway.runVerificationHandler.call(gateway.owner, commandId, payload)
        : await gateway.commandQueue.enqueueClientCommand(commandId, payload);
    } else if (payload.type === "ResolveDecision") {
      result = await executeResolveDecision(gateway, client, commandId, payload);
    } else if (payload.type === "ResolveElicitation") {
      if (!gateway.resolveElicitationHandler) {
        throw new CommandQueueError(
          "UNSUPPORTED",
          "ResolveElicitation handler is not configured on this server",
        );
      }
      result = await gateway.resolveElicitationHandler.call(
        gateway.owner,
        commandId,
        payload,
        client.authContext,
      );
    } else if (payload.type === "SendPrompt" && payload.surfaceSubmission) {
      // 実行中の Coordinator を中断・キュー投入せず、直列化された判定時にも同期待ちを検査する。
      const { threadId } = payload;
      result = await gateway.commandQueue.enqueueClientCommand(commandId, payload, () => {
        if (gateway.commandQueue.hasPendingSyncElicitationForThread(threadId))
          throw new OrchestratorError("THREAD_BUSY", "この会話は回答待ちです");
      });
    } else if (
      payload.type === "SendPrompt" &&
      gateway.coordinatorPromptHandler &&
      gateway.commandQueue.getState().threads[payload.threadId]?.role === "coordinator"
    ) {
      result = await gateway.coordinatorPromptHandler.call(gateway.owner, commandId, payload);
    } else {
      result = await gateway.commandQueue.enqueueClientCommand(
        commandId,
        payload,
        groupMutation ? authorizeGroup : undefined,
        checkoutIdentity,
        additionalRepositories,
        primaryKind,
      );
    }
    const dispatchId =
      payload.type === "CreateProject"
        ? payload.initialIntake?.dispatchId
        : payload.type === "EnqueueProjectIntake"
          ? payload.dispatchId
          : undefined;
    const deliveries = dispatchId
      ? result.state.groupDispatchReceipts[dispatchId]?.deliveries
      : undefined;
    gateway.hooks.sendFrame(client.ws, {
      t: "command.ack",
      commandId,
      seq: result.seq,
      ...(deliveries ? { deliveries } : {}),
      ok: true,
    });
  } catch (err) {
    const code =
      err instanceof OrchestratorError || err instanceof CommandQueueError
        ? err.code
        : "COMMAND_FAILED";
    const message = err instanceof Error ? err.message : String(err);
    gateway.hooks.sendFrame(client.ws, {
      t: "command.error",
      commandId,
      code,
      message,
      ...(err instanceof OrchestratorError &&
      err.details &&
      ("reason" in err.details || "blockers" in err.details)
        ? { details: err.details }
        : {}),
      ...(err instanceof OrchestratorError && Array.isArray(err.details?.["closeBlockers"])
        ? { closeBlockers: err.details["closeBlockers"] }
        : {}),
    });
  }
}

async function executeSystemCommand(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  commandId: string,
  payload: SystemClientCommandPayload,
): Promise<void> {
  if (!gateway.systemCommandHandler) {
    throw new CommandQueueError(
      "UNSUPPORTED",
      `${payload.type} handler is not configured on this server`,
    );
  }
  const outcome = await gateway.systemCommandHandler.call(
    gateway.owner,
    commandId,
    payload,
    client.authContext,
  );
  if (payload.type === "RevokeDeviceToken") {
    gateway.deviceContextCache.delete(payload.deviceId);
    gateway.mainDb.invalidateDeviceTokenCache?.(payload.deviceId);
  } else if (outcome.issued) {
    gateway.deviceContextCache.delete(outcome.issued.device.id);
  }
  if (outcome.issued) {
    // The raw token goes ONLY to the issuing client, strictly before its ack.
    gateway.hooks.sendFrame(client.ws, {
      t: "device.tokenIssued",
      commandId,
      issued: outcome.issued,
    });
  }
  if (outcome.pairingTicket) {
    // The one-time pairing secret goes ONLY to the issuing local client, strictly before its ack.
    gateway.hooks.sendFrame(client.ws, {
      t: "mobile.pairingTicketIssued",
      commandId,
      qrPayload: outcome.pairingTicket,
    });
  }
  gateway.hooks.sendFrame(client.ws, {
    t: "command.ack",
    commandId,
    seq: client.projectId ? gateway.mainDb.readLatestSeq(client.projectId) : 0,
    ok: true,
  });
}

function lookupDecision(gateway: GatewayState, decisionId: string): Decision | null {
  const dbReader = gateway.mainDb as unknown as MainDbPhase7Reader;
  const fromDb = dbReader.getDecision?.(decisionId);
  if (fromDb) {
    return fromDb;
  }
  const state = gateway.commandQueue.getState() as unknown as OrchestratorPhase7State;
  const fromState = state.decisions?.[decisionId];
  if (fromState) {
    return fromState;
  }
  const listed = dbReader.listDecisions?.();
  if (Array.isArray(listed)) {
    return listed.find((d) => d.id === decisionId) ?? null;
  }
  return null;
}

function lookupVerificationRun(
  gateway: GatewayState,
  runId: string,
  projectId: string | null,
): VerificationRun | null {
  const dbReader = gateway.mainDb as unknown as MainDbPhase7Reader;
  const fromDb = dbReader.getVerificationRun?.(runId);
  if (fromDb) {
    return fromDb;
  }
  const state = gateway.commandQueue.getState() as unknown as OrchestratorPhase7State;
  const fromState = state.verificationRuns?.[runId];
  if (fromState) {
    return fromState;
  }
  const listed =
    dbReader.listVerificationRuns?.(projectId ?? undefined) ?? dbReader.listVerificationRuns?.();
  if (Array.isArray(listed)) {
    return listed.find((r) => r.id === runId) ?? null;
  }
  return null;
}

function lookupExecutionPlan(
  gateway: GatewayState,
  planId: string,
  projectId: string | null,
): ExecutionPlan | null {
  const dbReader = gateway.mainDb as unknown as MainDbPhase7Reader;
  const fromDb = dbReader.getExecutionPlan?.(planId);
  if (fromDb) {
    return fromDb;
  }
  const state = gateway.commandQueue.getState() as unknown as OrchestratorPhase7State;
  const fromState = state.executionPlans?.[planId];
  if (fromState) {
    return fromState;
  }
  const listed = dbReader.listExecutionPlans?.(projectId ?? undefined);
  if (Array.isArray(listed)) {
    return listed.find((p) => p.id === planId) ?? null;
  }
  return null;
}

function lookupIntegrationTrain(
  gateway: GatewayState,
  trainId: string,
  projectId: string | null,
): IntegrationTrain | null {
  const dbReader = gateway.mainDb as unknown as MainDbPhase7Reader;
  const fromDb = dbReader.getIntegrationTrain?.(trainId);
  if (fromDb) {
    return fromDb;
  }
  const state = gateway.commandQueue.getState() as unknown as OrchestratorPhase7State;
  const fromState = state.integrationTrains?.[trainId];
  if (fromState) {
    return fromState;
  }
  const listed = dbReader.listIntegrationTrains?.(projectId ?? undefined);
  if (Array.isArray(listed)) {
    return listed.find((t) => t.id === trainId) ?? null;
  }
  return null;
}

function lookupWorkspaceVerificationRun(
  gateway: GatewayState,
  runId: string,
  projectId: string | null,
): WorkspaceVerificationRun | null {
  const dbReader = gateway.mainDb as unknown as MainDbPhase7Reader;
  const fromDb = dbReader.getWorkspaceVerificationRun?.(runId);
  if (fromDb) {
    return fromDb;
  }
  const state = gateway.commandQueue.getState() as unknown as OrchestratorPhase7State;
  const fromState = state.workspaceVerificationRuns?.[runId];
  if (fromState) {
    return fromState;
  }
  const listed = dbReader.listWorkspaceVerificationRuns?.(projectId ?? undefined);
  if (Array.isArray(listed)) {
    return listed.find((r) => r.id === runId) ?? null;
  }
  return null;
}

async function executeResolveDecision(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
): Promise<ExecutedCommandResult> {
  // Idempotent replay of an already-committed command matches the translated command type
  // stored in command_receipts (e.g. FinalizeArenaAdoption / DiscardArena / RecordPullRequestCreated).
  const existingReceipt = gateway.mainDb.getCommandReceipt(commandId);
  if (existingReceipt) {
    if (existingReceipt.commandType === "ResolveDecision") {
      return gateway.commandQueue.enqueueClientCommand(commandId, payload);
    }
    const decision = lookupDecision(gateway, payload.decisionId);
    const decisionProjectId = decision ? (decision.projectId ?? CHAT_SCOPE) : null;
    if (
      existingReceipt.commandType === "CommitElicitationResolution" &&
      decision &&
      decisionProjectId === payload.projectId &&
      decision.kind === "question" &&
      decision.reason === "elicitation"
    ) {
      const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
      const chosenAction = chosenOption?.action ?? payload.optionId;
      if (chosenAction === "decline" && gateway.resolveElicitationHandler) {
        return gateway.resolveElicitationHandler.call(
          gateway.owner,
          commandId,
          {
            type: "ResolveElicitation",
            projectId: payload.projectId,
            elicitationId: decision.sourceRefId,
            action: "decline",
          },
          client.authContext,
        );
      }
    }
    if (decision && decisionProjectId === payload.projectId && decision.kind === "adopt") {
      const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
      const chosenAction = chosenOption?.action ?? payload.optionId;
      const state = gateway.commandQueue.getState();
      const train = lookupIntegrationTrain(gateway, decision.sourceRefId, decision.projectId);
      if (existingReceipt.commandType === "FinalizeIntegrationTrainAdoption" && train) {
        const strategy = chosenAction === "create_pr" || chosenAction === "pr" ? "pr" : "merge";
        return gateway.commandQueue.enqueue({
          commandId,
          source: "runtime",
          command: {
            type: "FinalizeIntegrationTrainAdoption",
            projectId: payload.projectId,
            trainId: train.id,
            strategy,
          },
        });
      }
      const crossRepoPlan =
        decision.reason === "cross_repo_plan_verified"
          ? lookupExecutionPlan(gateway, decision.sourceRefId, decision.projectId)
          : null;
      if (existingReceipt.commandType === "RecordCrossRepoLinkedPrs" && crossRepoPlan) {
        return gateway.commandQueue.enqueue({
          commandId,
          source: "runtime",
          command: {
            type: "RecordCrossRepoLinkedPrs",
            projectId: payload.projectId,
            planId: crossRepoPlan.id,
            linkedPrUrlsByRepoId: crossRepoPlan.linkedPrUrlsByRepoId ?? {},
          },
        });
      }
      const thread = decision.threadId ? state.threads[decision.threadId] : undefined;
      const arena =
        state.arenas[decision.sourceRefId] ??
        (thread?.arenaGroupId ? state.arenas[thread.arenaGroupId] : undefined);
      if (existingReceipt.commandType === "FinalizeArenaAdoption" && arena) {
        const winnerThreadId = payload.optionId.startsWith("adopt:")
          ? payload.optionId.slice("adopt:".length)
          : chosenAction === "merge_local" ||
              chosenAction === "merge" ||
              chosenAction === "create_pr" ||
              chosenAction === "pr"
            ? decision.threadId
            : null;
        if (winnerThreadId) {
          const strategy = payload.optionId.startsWith("adopt:")
            ? "merge"
            : chosenAction === "create_pr" || chosenAction === "pr"
              ? "pr"
              : "merge";
          return gateway.commandQueue.enqueue({
            commandId,
            source: "runtime",
            command: {
              type: "FinalizeArenaAdoption",
              projectId: payload.projectId,
              arenaGroupId: arena.id,
              winnerThreadId,
              strategy,
            },
          });
        }
      }
      if (existingReceipt.commandType === "DiscardArena" && arena && chosenAction === "discard") {
        return gateway.commandQueue.enqueue({
          commandId,
          source: "runtime",
          command: {
            type: "DiscardArena",
            projectId: payload.projectId,
            arenaGroupId: arena.id,
          },
        });
      }
      if (
        existingReceipt.commandType === "RecordPullRequestCreated" &&
        (chosenAction === "create_pr" || chosenAction === "pr") &&
        decision.threadId &&
        decision.status === "resolved" &&
        decision.chosenOptionId === payload.optionId
      ) {
        const latestPr = state.prs[decision.threadId]?.at(-1);
        return gateway.commandQueue.enqueue({
          commandId,
          source: "external",
          command: {
            type: "RecordPullRequestCreated",
            projectId: payload.projectId,
            pr: latestPr ?? {
              threadId: decision.threadId,
              repoId: thread?.repoId ?? "",
              prUrl: "",
              branchName: "",
              title: "",
              createdAt: 0,
            },
          },
        });
      }
    }
    throw new OrchestratorError(
      "INVALID_STATE",
      `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
    );
  }

  if (gateway.activeDecisionOps.has(payload.decisionId)) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Decision ${payload.decisionId} already has a resolution in progress`,
    );
  }
  gateway.activeDecisionOps.add(payload.decisionId);
  try {
    const decision = lookupDecision(gateway, payload.decisionId);
    if (decision) {
      const decisionProjectId = decision.projectId ?? CHAT_SCOPE;
      if (decisionProjectId !== payload.projectId) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `Decision ${payload.decisionId} not found in project ${payload.projectId}`,
        );
      }

      const scope = client.authContext.mode === "local" ? "local" : client.authContext.scope;
      const hasCustomNote =
        typeof payload.responseNote === "string" && payload.responseNote.trim().length > 0;
      const recordToDecisionsDoc = payload.recordToDecisionsDoc === true;
      let hasExtraCommands =
        Array.isArray(payload.extraAllowedCommands) && payload.extraAllowedCommands.length > 0;
      if (!hasExtraCommands && decision.kind === "plan_approval") {
        const plan = lookupExecutionPlan(gateway, decision.sourceRefId, decision.projectId);
        if (plan && plan.permissionEnvelope.extraAllowedCommands.length > 0) {
          hasExtraCommands = true;
        }
      }

      let serverDerivedSandboxMode: VerificationSandboxMode | null = null;
      if (decision.kind === "permission") {
        const option = decision.options.find((item) => item.id === payload.optionId);
        if (
          scope === "supervisor" &&
          option &&
          option.id !== "deny" &&
          option.action !== "deny" &&
          gateway.commandQueue.getState().permissions[decision.sourceRefId]?.escalationReason
            ?.code === "unassigned_local_folder"
        )
          throw new CommandQueueError(
            REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
            "Folder write access requires full scope",
          );
        const linkedRunId = decision.evidence?.verificationRunId ?? decision.sourceRefId;
        if (linkedRunId) {
          const run = lookupVerificationRun(gateway, linkedRunId, decision.projectId);
          const wsRun = !run
            ? lookupWorkspaceVerificationRun(gateway, linkedRunId, decision.projectId)
            : null;
          serverDerivedSandboxMode = run?.sandboxMode ?? wsRun?.sandboxMode ?? null;
        }
      }

      const authDecision = authorizeDecisionResolution({
        scope,
        kind: decision.kind,
        decisionReason: decision.reason ?? null,
        serverDerivedSandboxMode,
        hasCustomNote,
        recordToDecisionsDoc,
        hasExtraCommands,
      });
      if (!authDecision.allowed) {
        throw new CommandQueueError(authDecision.code, authDecision.reason);
      }

      // Reject stale/invalid status and unknown optionId BEFORE executing any side-effecting Git handler.
      if (decision.status !== "pending") {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Decision ${decision.id} is already ${decision.status}`,
        );
      }
      const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
      if (!chosenOption) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Invalid optionId "${payload.optionId}" for decision ${decision.id}`,
        );
      }
      const chosenAction = chosenOption.action ?? chosenOption.id;

      if (decision.kind === "adopt") {
        const state = gateway.commandQueue.getState();
        const thread = decision.threadId ? state.threads[decision.threadId] : undefined;
        const arena =
          state.arenas[decision.sourceRefId] ??
          (thread?.arenaGroupId ? state.arenas[thread.arenaGroupId] : undefined);
        if (arena && arena.status !== "adopted" && arena.status !== "discarded") {
          if (payload.optionId.startsWith("adopt:")) {
            return await gateway.hooks.executeAdoptArenaWinner(commandId, {
              type: "AdoptArenaWinner",
              projectId: payload.projectId,
              arenaGroupId: arena.id,
              winnerThreadId: payload.optionId.slice("adopt:".length),
              strategy: "merge",
            });
          }
          if (chosenAction === "discard") {
            return await gateway.hooks.executeDiscardArena(commandId, {
              type: "DiscardArena",
              projectId: payload.projectId,
              arenaGroupId: arena.id,
            });
          }
          if ((chosenAction === "merge_local" || chosenAction === "merge") && decision.threadId) {
            return await gateway.hooks.executeAdoptArenaWinner(commandId, {
              type: "AdoptArenaWinner",
              projectId: payload.projectId,
              arenaGroupId: arena.id,
              winnerThreadId: decision.threadId,
              strategy: "merge",
            });
          }
          if ((chosenAction === "create_pr" || chosenAction === "pr") && decision.threadId) {
            return await gateway.hooks.executeAdoptArenaWinner(commandId, {
              type: "AdoptArenaWinner",
              projectId: payload.projectId,
              arenaGroupId: arena.id,
              winnerThreadId: decision.threadId,
              strategy: "pr",
            });
          }
        }

        if (chosenAction === "merge_local" || chosenAction === "merge") {
          if (!gateway.adoptWorktreeHandler) {
            throw new CommandQueueError(
              "UNSUPPORTED",
              "AdoptWorktree handler is not configured on this server",
            );
          }
          return await gateway.adoptWorktreeHandler.call(
            gateway.owner,
            commandId,
            payload,
            decision,
          );
        }
        if (
          chosenAction === "create_pr" ||
          chosenAction === "pr" ||
          chosenAction === "create_linked_prs"
        ) {
          const train = lookupIntegrationTrain(gateway, decision.sourceRefId, decision.projectId);
          if (train) {
            if (!gateway.createIntegrationTrainPullRequestHandler) {
              throw new CommandQueueError(
                "UNSUPPORTED",
                "CreateIntegrationTrainPullRequest handler is not configured on this server",
              );
            }
            return await gateway.createIntegrationTrainPullRequestHandler.call(
              gateway.owner,
              commandId,
              payload,
              decision,
            );
          }
          if (decision.reason === "cross_repo_plan_verified") {
            if (!gateway.createLinkedPullRequestsHandler) {
              throw new CommandQueueError(
                "UNSUPPORTED",
                "CreateLinkedPullRequests handler is not configured on this server",
              );
            }
            return await gateway.createLinkedPullRequestsHandler.call(
              gateway.owner,
              commandId,
              payload,
              decision,
            );
          }
          if (!gateway.createPullRequestHandler || !decision.threadId) {
            throw new CommandQueueError(
              "UNSUPPORTED",
              "CreatePullRequest handler is not configured on this server",
            );
          }
          const { release } = await gateway.commandQueue.reserveDecisionOperation(
            payload.projectId,
            decision.id,
            payload.optionId,
            decision.threadId,
          );
          try {
            const title =
              hasCustomNote && payload.responseNote
                ? payload.responseNote.trim()
                : thread?.title?.trim() || "Adopt verified changes";
            const body = decision.evidence?.summary ?? "";
            return await gateway.createPullRequestHandler.call(
              gateway.owner,
              commandId,
              {
                type: "CreatePullRequest",
                projectId: payload.projectId,
                threadId: decision.threadId,
                title,
                body,
              },
              {
                decisionId: decision.id,
                optionId: payload.optionId,
                ...(payload.responseNote !== undefined
                  ? { responseNote: payload.responseNote }
                  : {}),
                ...(payload.recordToDecisionsDoc !== undefined
                  ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
                  : {}),
              },
            );
          } finally {
            release();
          }
        }
      } else if (decision.kind === "repair_exhausted") {
        if (
          chosenAction === "sync_and_repair" &&
          (decision.reason === "merge_conflict" ||
            decision.reason === "base_advanced_failure" ||
            decision.reason === "merge_conflict_unresolved") &&
          gateway.syncAndRepairDecisionHandler
        ) {
          return await gateway.syncAndRepairDecisionHandler.call(
            gateway.owner,
            commandId,
            payload,
            decision,
          );
        }
        if (chosenAction === "rerun" && gateway.rerunDecisionHandler) {
          return await gateway.rerunDecisionHandler.call(
            gateway.owner,
            commandId,
            payload,
            decision,
          );
        }
      } else if (decision.kind === "question" && decision.reason === "elicitation") {
        if (chosenAction === "decline") {
          if (!gateway.resolveElicitationHandler) {
            throw new CommandQueueError(
              "UNSUPPORTED",
              "ResolveElicitation handler is not configured on this server",
            );
          }
          return await gateway.resolveElicitationHandler.call(
            gateway.owner,
            commandId,
            {
              type: "ResolveElicitation",
              projectId: payload.projectId,
              elicitationId: decision.sourceRefId,
              action: "decline",
            },
            client.authContext,
          );
        }
        throw new OrchestratorError(
          "INVALID_STATE",
          "ELICITATION_FORM_REQUIRED: Open the thread form and submit via ResolveElicitation.",
        );
      }
    }

    return await gateway.commandQueue.enqueueClientCommand(commandId, payload);
  } finally {
    gateway.activeDecisionOps.delete(payload.decisionId);
  }
}

async function executeCreatePullRequest(
  gateway: GatewayState,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
): Promise<ExecutedCommandResult> {
  if (!gateway.createPullRequestHandler) {
    throw new CommandQueueError(
      "UNSUPPORTED",
      "CreatePullRequest handler is not configured on this server",
    );
  }
  return gateway.createPullRequestHandler.call(gateway.owner, commandId, payload);
}

async function executeStartArena(
  gateway: GatewayState,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
): Promise<ExecutedCommandResult> {
  if (!gateway.startArenaHandler) {
    throw new CommandQueueError(
      "UNSUPPORTED",
      "StartArena handler is not configured on this server",
    );
  }
  return gateway.startArenaHandler.call(gateway.owner, commandId, payload);
}

export async function executeAdoptArenaWinner(
  gateway: GatewayState,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
): Promise<ExecutedCommandResult> {
  if (isHidden(gateway.commandQueue.getState().arenas[payload.arenaGroupId]))
    throw new CommandQueueError("INVALID_STATE", "Restore this item before continuing.");
  if (!gateway.adoptArenaWinnerHandler) {
    throw new CommandQueueError(
      "UNSUPPORTED",
      "AdoptArenaWinner handler is not configured on this server",
    );
  }
  return gateway.adoptArenaWinnerHandler.call(gateway.owner, commandId, payload);
}

export async function executeDiscardArena(
  gateway: GatewayState,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
): Promise<ExecutedCommandResult> {
  if (isHidden(gateway.commandQueue.getState().arenas[payload.arenaGroupId]))
    throw new CommandQueueError("INVALID_STATE", "Restore this item before continuing.");
  if (!gateway.discardArenaHandler) {
    throw new CommandQueueError(
      "UNSUPPORTED",
      "DiscardArena handler is not configured on this server",
    );
  }
  return gateway.discardArenaHandler.call(gateway.owner, commandId, payload);
}
