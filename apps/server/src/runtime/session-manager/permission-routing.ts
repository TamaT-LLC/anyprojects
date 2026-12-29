import { isCurrentLocalFolder } from "../../git/worktree.js";
import { isTurnActive, OrchestratorError } from "../../orchestrator/state-machine.js";
import { CommandQueueError, type ExecutedCommandResult } from "../command-queue.js";
import {
  authorizeElicitationResolution,
  type ClientCommandPayload,
  type DomainEvent,
  isElicitationAction,
  type ProjectRepository,
  type RemoteAuthContext,
  redactSecretElicitationContent,
  responseContainsFreeformInput,
  validateElicitationResponse,
} from "./contracts.js";
import type { SessionRuntime } from "./runtime.js";
import type {
  ActiveTurnContext,
  PendingElicitationRoute,
  PendingPermissionRoute,
  SessionHandle,
} from "./types.js";

export function clearPendingPermissionsForTurn(
  runtime: SessionRuntime,
  turnId: string,
  cancelPending = false,
): void {
  for (const [permId, route] of runtime.pendingPermissions.entries()) {
    if (route.turnId === turnId) {
      if (cancelPending && !route.requestSignal.aborted) {
        route.sessionHandle.lastActiveAt = runtime.now();
        route.sessionHandle.client.resolvePermission(route.acpRequestId, {
          outcome: "cancelled",
        });
      }
      runtime.pendingPermissions.delete(permId);
    }
  }
}

export function syncTurnBudgetTimer(turnCtx: ActiveTurnContext): void {
  if (!turnCtx.budgetTimer) {
    return;
  }
  if (
    turnCtx.pendingPermissionIds.size > 0 ||
    turnCtx.pendingSyncElicitationIds.size > 0 ||
    turnCtx.waitingFolderLockCount > 0
  ) {
    turnCtx.budgetTimer.pause();
  } else {
    turnCtx.budgetTimer.resume();
  }
}

export function cleanupElicitationRoute(
  runtime: SessionRuntime,
  elicitationId: string,
): PendingElicitationRoute | undefined {
  const route = runtime.pendingElicitations.get(elicitationId);
  if (!route) {
    return undefined;
  }
  runtime.pendingElicitations.delete(elicitationId);
  if (route.autoResolutionTimer !== null) {
    clearTimeout(route.autoResolutionTimer);
    route.autoResolutionTimer = null;
  }
  if (route.delivery === "sync") {
    const turnCtx = runtime.activeTurns.get(route.threadId);
    if (turnCtx && turnCtx.turnId === route.turnId) {
      turnCtx.pendingSyncElicitationIds.delete(elicitationId);
      syncTurnBudgetTimer(turnCtx);
    }
  }
  return route;
}

export function clearPendingElicitationsForTurn(
  runtime: SessionRuntime,
  turnId: string,
  cancelPending = false,
): void {
  for (const [elicitationId, route] of [...runtime.pendingElicitations.entries()]) {
    if (route.turnId === turnId) {
      runtime.elicitationVault.delete(elicitationId);
      cleanupElicitationRoute(runtime, elicitationId);
      if (cancelPending) {
        route.sessionHandle.client.resolveElicitation(route.acpRequestId, {
          action: "cancel",
        });
      }
    }
  }
}

export function clearAllPendingElicitationsAndVault(runtime: SessionRuntime): void {
  for (const route of runtime.pendingElicitations.values()) {
    if (route.autoResolutionTimer !== null) {
      clearTimeout(route.autoResolutionTimer);
      route.autoResolutionTimer = null;
    }
  }
  runtime.pendingElicitations.clear();
  runtime.elicitationVault.clear();
}

function foldersStillConnected(
  runtime: SessionRuntime,
  folders: readonly ProjectRepository[],
): boolean {
  const { repositories } = runtime.commandQueue.getState();
  return folders.every((folder) => {
    const current = repositories[folder.id];
    return (
      current?.kind === "folder" &&
      current.rootPath === folder.rootPath &&
      current.projectId === folder.projectId &&
      current.checkoutIdentity === folder.checkoutIdentity &&
      isCurrentLocalFolder(folder)
    );
  });
}

export function folderTargetsUnchanged(
  runtime: SessionRuntime,
  previous: readonly ProjectRepository[],
  current: readonly ProjectRepository[],
): boolean {
  return (
    previous.length === current.length &&
    previous.every((folder) => current.some((f) => f.id === folder.id)) &&
    foldersStillConnected(runtime, previous)
  );
}

// ロック待ちだけをイベント列から外す。取得後の再判定と承認カードの登録は、
// 同じ要求の取消通知などと順序が逆転しないよう再びイベント列に戻す。
export function deferFolderPermission(
  runtime: SessionRuntime,
  turnCtx: ActiveTurnContext,
  session: SessionHandle,
  requestId: string,
  requestSignal: AbortSignal,
  keys: readonly string[],
  deliver: () => void | Promise<void>,
): void {
  const { turnId } = turnCtx;
  const signal = AbortSignal.any([turnCtx.folderWait.signal, requestSignal]);
  const cancel = () => {
    runtime.folderWriters.releaseUnusedKeys(turnId, keys);
    // 取消済みの RPC ID は既に別の要求に再利用されていることがある。
    if (!requestSignal.aborted)
      session.client.resolvePermission(requestId, { outcome: "cancelled" });
  };
  const run = async () => {
    while (
      await runtime.folderWriters.acquire(turnId, keys, signal, "permission", turnCtx.threadId)
    ) {
      if (signal.aborted) break;
      let retry = false;
      turnCtx.eventChain = turnCtx.eventChain
        .then(() => {
          if (signal.aborted || folderWaitCancelled(runtime, turnCtx, session)) return cancel();
          // 先行する同一ターンの別要求が仮取得を撤回したら、イベント列の外で再度待つ。
          if (!runtime.folderWriters.tryAcquireAll(turnId, keys, turnCtx.threadId)) {
            retry = true;
            return;
          }
          return deliver();
        })
        .catch(cancel);
      await turnCtx.eventChain;
      if (!retry) return;
    }
    cancel();
  };
  turnCtx.waitingFolderLockCount += 1;
  syncTurnBudgetTimer(turnCtx);
  const task = run()
    .catch(cancel)
    .finally(() => {
      turnCtx.folderPermissionTasks.delete(task);
      turnCtx.waitingFolderLockCount -= 1;
      syncTurnBudgetTimer(turnCtx);
    });
  turnCtx.folderPermissionTasks.add(task);
}

function folderWaitCancelled(
  runtime: SessionRuntime,
  turnCtx: ActiveTurnContext,
  session: SessionHandle,
): boolean {
  return (
    runtime.shuttingDown ||
    turnCtx.cancelled ||
    turnCtx.finished ||
    turnCtx.folderWait.signal.aborted ||
    session.client.isClosed()
  );
}

export function deliverPermission(
  runtime: SessionRuntime,
  route: PendingPermissionRoute,
  decision: "approved" | "denied",
) {
  const { sessionHandle, turnId, acpRequestId, requestSignal, folders } = route;
  const { client } = sessionHandle;
  const keys = folders.map((folder) => folder.rootPath);
  const turnCtx = runtime.activeTurns.get(route.threadId);
  const releaseUnused = () => {
    if (turnCtx?.turnId === turnId && turnCtx.finished) runtime.folderWriters.release(turnId);
    else runtime.folderWriters.releaseUnusedKeys(turnId, keys);
  };
  if (requestSignal.aborted) return releaseUnused();
  if (decision === "denied") {
    releaseUnused();
    sessionHandle.lastActiveAt = runtime.now();
    if (client.resolvePermission(acpRequestId, { decision })) route.recordDecision(decision);
    return;
  }
  if (
    !turnCtx ||
    turnCtx.turnId !== turnId ||
    folderWaitCancelled(runtime, turnCtx, sessionHandle)
  ) {
    releaseUnused();
    client.resolvePermission(acpRequestId, { outcome: "cancelled" });
    return;
  }
  // PermissionResolved の同期通知時点を基準にし、今回限りの承認と共通許可の取消を区別する。
  const sharedAtApproval = sharedWriteIdsAtApproval(runtime, route);
  const deliver = () => {
    const { repositories } = runtime.commandQueue.getState();
    if (
      !folderTargetsUnchanged(runtime, folders, route.resolveFolders()) ||
      sharedAtApproval.some((id) => repositories[id]?.sharedWrite !== true)
    ) {
      releaseUnused();
      if (client.resolvePermission(acpRequestId, { decision: "denied" }))
        route.recordDecision("denied", "policy_denied");
      return;
    }
    sessionHandle.lastActiveAt = runtime.now();
    if (!client.resolvePermission(acpRequestId, { decision })) return releaseUnused();
    runtime.folderWriters.markInUse(turnId, keys);
    route.recordDecision(decision);
  };
  if (runtime.folderWriters.ownsAll(turnId, keys)) return deliver();

  // DB 確定用の予約は待機前に戻し、エージェントの個別取消にすぐ応答できるようにする。
  client.releaseClaimedPermission(acpRequestId);
  deferFolderPermission(
    runtime,
    turnCtx,
    sessionHandle,
    acpRequestId,
    requestSignal,
    keys,
    deliver,
  );
}

function sharedWriteIdsAtApproval(
  runtime: SessionRuntime,
  route: PendingPermissionRoute,
): string[] {
  const { threads, repositories } = runtime.commandQueue.getState();
  const thread = threads[route.threadId];
  const assignedId = thread?.role === "worker" ? thread.repoId : null;
  return route.folders
    .filter((folder) => folder.id !== assignedId && repositories[folder.id]?.sharedWrite === true)
    .map((folder) => folder.id);
}

export function claimPermissionsBeforeCommit(
  runtime: SessionRuntime,
  events: readonly DomainEvent[],
): (() => void) | undefined {
  const rollbacks: (() => void)[] = [];
  const rollback = () => {
    for (const undo of rollbacks.reverse()) undo();
  };
  try {
    for (const event of events) {
      if (event.eventType !== "PermissionResolved") continue;
      const route = runtime.pendingPermissions.get(event.payload.permissionId);
      if (!route) continue;
      if (event.payload.decision === "approved" && route.folders.length) {
        if (!foldersStillConnected(runtime, route.folders))
          throw new OrchestratorError(
            "INVALID_STATE",
            "Local folder is disconnected or has been replaced",
          );
        const keys = route.folders.map((folder) => folder.rootPath);
        rollbacks.push(runtime.folderWriters.claimForApproval(route.turnId, keys, route.threadId));
      }
      const client = route.sessionHandle.client;
      if (route.requestSignal.aborted || !client.claimPendingPermission(route.acpRequestId))
        throw new OrchestratorError(
          "INVALID_STATE",
          `Permission ${event.payload.permissionId} is no longer pending on the active ACP session`,
        );
      rollbacks.push(() => client.releaseClaimedPermission(route.acpRequestId));
    }
    return rollbacks.length ? rollback : undefined;
  } catch (error) {
    rollback();
    throw error;
  }
}

export async function resolveElicitationFromClient(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveElicitation" }>,
  authContext: RemoteAuthContext,
): Promise<ExecutedCommandResult> {
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.projectId !== "string" ||
    payload.projectId.trim().length === 0 ||
    typeof payload.elicitationId !== "string" ||
    payload.elicitationId.trim().length === 0 ||
    !isElicitationAction(payload.action)
  ) {
    throw new CommandQueueError("INVALID_COMMAND", "Invalid ResolveElicitation payload");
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

  const existingReceipt = runtime.mainDb.getCommandReceipt(commandId);
  if (existingReceipt) {
    const expectedKey = `${payload.projectId}:${payload.elicitationId}:${payload.action}`;
    if (
      existingReceipt.commandType !== "CommitElicitationResolution" ||
      existingReceipt.targetKey !== expectedKey
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
      );
    }
    return runtime.commandQueue.enqueue({
      commandId,
      source: "external",
      command: {
        type: "CommitElicitationResolution",
        projectId: payload.projectId,
        elicitationId: payload.elicitationId,
        action: payload.action,
        redactedContent: null,
      },
    });
  }

  const state = runtime.commandQueue.getState();
  const elicitation = state.elicitations[payload.elicitationId];
  const thread = elicitation ? state.threads[elicitation.threadId] : undefined;
  if (!elicitation || !thread || thread.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Elicitation ${payload.elicitationId} not found in project ${payload.projectId}`,
    );
  }
  if (elicitation.status !== "pending") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Elicitation ${elicitation.id} is already ${elicitation.status}`,
    );
  }
  const turn = state.turns[elicitation.turnId];
  if (!turn || !isTurnActive(turn.status)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot resolve elicitation ${elicitation.id} on inactive turn ${elicitation.turnId}`,
    );
  }

  const validated = validateElicitationResponse(
    elicitation.requestedSchema,
    payload.action,
    payload.content,
    { skipSecretFieldValues: false },
  );
  if (!validated.ok) {
    throw new CommandQueueError("INVALID_ELICITATION_RESPONSE", validated.reason);
  }

  const scope = authContext.mode === "local" ? "local" : authContext.scope;
  const containsFreeformInput =
    validated.action === "accept" &&
    responseContainsFreeformInput(elicitation.requestedSchema, validated.content ?? undefined);
  const authRes = authorizeElicitationResolution({
    scope,
    action: validated.action,
    trustLevel: elicitation.trustLevel,
    hasSecretField: elicitation.hasSecretField,
    sourceKind: elicitation.sourceKind,
    containsFreeformInput,
  });
  if (!authRes.allowed) {
    throw new CommandQueueError(authRes.code, authRes.reason);
  }
  if (
    elicitation.trustLevel === "untrusted" &&
    validated.action === "accept" &&
    (elicitation.hasFreeformField ||
      elicitation.hasSecretField ||
      elicitation.sourceKind === "dialog" ||
      containsFreeformInput)
  ) {
    throw new OrchestratorError(
      "FORBIDDEN",
      "Freeform, secret, or dialog elicitation answers are forbidden on untrusted threads",
    );
  }

  const route = runtime.pendingElicitations.get(elicitation.id);
  if (!route?.sessionHandle.client.claimPendingElicitation(route.acpRequestId)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `ELICITATION_NOT_PENDING: Elicitation ${elicitation.id} is no longer awaiting input on the active ACP session`,
    );
  }

  const redactedContent =
    validated.action === "accept"
      ? redactSecretElicitationContent(elicitation.requestedSchema, validated.content ?? undefined)
      : null;
  runtime.elicitationVault.set(elicitation.id, {
    action: validated.action,
    ...(validated.action === "accept" && validated.content
      ? { rawContent: validated.content }
      : {}),
  });

  try {
    return await runtime.commandQueue.enqueue({
      commandId,
      source: "external",
      command: {
        type: "CommitElicitationResolution",
        projectId: payload.projectId,
        elicitationId: elicitation.id,
        action: validated.action,
        redactedContent,
      },
    });
  } catch (err) {
    runtime.elicitationVault.delete(elicitation.id);
    route.sessionHandle.client.releaseClaimedElicitation(route.acpRequestId);
    if (
      !runtime.shuttingDown &&
      elicitation.autoResolutionAt !== null &&
      runtime.now() >= elicitation.autoResolutionAt &&
      runtime.pendingElicitations.get(elicitation.id) === route &&
      route.sessionHandle.client.claimPendingElicitation(route.acpRequestId)
    ) {
      route.sessionHandle.client.resolveElicitation(route.acpRequestId, {
        action: "cancel",
      });
      cleanupElicitationRoute(runtime, elicitation.id);
      void runtime.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "CancelElicitation",
            projectId: payload.projectId,
            elicitationId: elicitation.id,
            reason: "auto_resolution_timeout",
          },
        })
        .catch(() => undefined);
    }
    throw err;
  }
}
