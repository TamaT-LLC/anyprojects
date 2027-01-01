import { summarizeRecentRoutingOutcomes } from "../../orchestrator/routing-recommendations.js";
import { hiddenThread, isClientStillAuthorized, secretOwner } from "./auth.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import {
  CHAT_SCOPE,
  type ClientFrame,
  type EngineAuthResult,
  isHidden,
  isReservedScope,
  type PrivilegedRequestFrame,
  type PrivilegedResult,
  type ReviewGuideRequest,
  type ServerFrame,
  type ThreadDiffPayload,
  type ThreadDiffScope,
} from "./protocol.js";

export async function handlePrivileged(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  { requestId, action }: PrivilegedRequestFrame,
) {
  const owner = secretOwner(gateway, client);
  let result: PrivilegedResult = { ok: false, failure: "forbidden" };
  if (owner && !gateway.safeMode.active) {
    result = gateway.privileged?.supported
      ? await gateway.privileged
          .handle(owner, action, () => secretOwner(gateway, client) === owner)
          .catch((): PrivilegedResult => ({ ok: false, failure: "input_unavailable" }))
      : { ok: false, failure: "unsupported" };
  }
  if (
    gateway.clients.get(client.ws) !== client ||
    (owner && secretOwner(gateway, client) !== owner)
  )
    return;
  gateway.hooks.sendFrame(client.ws, { t: "privileged.result", requestId, ...result });
}

export async function handleEngineAuth(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  { requestId, action }: Extract<ClientFrame, { t: "engineAuth.request" }>,
) {
  const owner = secretOwner(gateway, client);
  const ctx = client.authContext;
  let result: EngineAuthResult = { ok: false, failure: "forbidden" };
  if (owner && !gateway.safeMode.active) {
    result = gateway.engineLogin
      ? await gateway.engineLogin
          .request(owner, ctx.mode === "local" ? "local" : ctx.deviceName, action)
          .catch((): EngineAuthResult => ({ ok: false, failure: "input_unavailable" }))
      : { ok: false, failure: "unsupported" };
  }
  if (gateway.clients.get(client.ws) !== client) return;
  if (owner && secretOwner(gateway, client) !== owner) return;
  gateway.hooks.sendFrame(client.ws, { t: "engineAuth.result", requestId, ...result });
}

export async function handleModelCatalog(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "requestModelCatalog" }>,
) {
  if (!client.subscribed) return;
  const project = client.projectId;
  const threadId = frame.threadId;
  const inScope = () =>
    client.projectId === project &&
    (!threadId ||
      (gateway.commandQueue.getState().threads[threadId]?.projectId === project &&
        !hiddenThread(gateway, threadId)));
  if (!inScope()) return;
  const catalog =
    (await gateway.getModelCatalog
      ?.call(gateway.owner, frame.engine, threadId, frame.forceRefresh)
      .catch(() => ({
        [frame.engine]: { models: [], fetchFailed: true },
      }))) ?? {};
  if (gateway.clients.has(client.ws) && inScope()) {
    gateway.hooks.sendFrame(client.ws, { t: "modelCatalog", requestId: frame.requestId, catalog });
  }
}

export function handleEngineBinaryUpdate(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  { requestId, engine }: Extract<ClientFrame, { t: "requestEngineBinaryUpdate" }>,
) {
  const allowed =
    client.subscribed &&
    (client.authContext.mode === "local" || client.authContext.scope === "full");
  const error = !allowed
    ? "forbidden"
    : gateway.safeMode.active
      ? "safe_mode"
      : !gateway.requestEngineBinaryUpdate
        ? "unsupported"
        : undefined;
  if (!error) gateway.requestEngineBinaryUpdate?.call(gateway.owner, engine);
  gateway.hooks.sendFrame(client.ws, {
    t: "engineBinaryUpdateResult",
    ...(requestId ? { requestId } : {}),
    ok: !error,
    ...(error ? { error } : {}),
  });
}

export async function handleEngineUsage(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "requestEngineUsage" }>,
): Promise<void> {
  if (!client.subscribed) return;
  const allowSubprocessProbe =
    client.authContext.mode === "local" || client.authContext.scope === "full";
  const usage =
    frame.refresh === true && gateway.refreshEngineUsage
      ? await gateway.refreshEngineUsage
          .call(gateway.owner, {
            refresh: true,
            ...(frame.force !== undefined ? { force: frame.force } : {}),
            ...(frame.engine ? { engine: frame.engine } : {}),
            allowSubprocessProbe,
          })
          .catch(() => gateway.getEngineUsageSnapshot?.call(gateway.owner))
      : gateway.getEngineUsageSnapshot?.call(gateway.owner);
  if (!usage || !gateway.clients.has(client.ws)) {
    return;
  }
  gateway.hooks.sendFrame(client.ws, { t: "engineUsage", requestId: frame.requestId, usage });
}

export function handleRoutingOutcomes(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  { requestId, projectId }: Extract<ClientFrame, { t: "requestRoutingOutcomes" }>,
): void {
  const { projects, routingOutcomes } = gateway.commandQueue.getState();
  const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
  const allowed =
    !isReservedScope(projectId) &&
    client.subscribed &&
    client.projectId === projectId &&
    project !== undefined &&
    !isHidden(project);
  gateway.hooks.sendFrame(client.ws, {
    t: "routingOutcomes",
    requestId,
    projectId,
    summary: allowed
      ? summarizeRecentRoutingOutcomes(Object.values(routingOutcomes), projectId)
      : null,
  });
}

export async function handleCommandCatalog(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "requestCommandCatalog" }>,
) {
  if (!client.subscribed) return;
  const project = client.projectId;
  const threadId = frame.threadId;
  const inScope = () =>
    client.projectId === project &&
    (!threadId ||
      (gateway.commandQueue.getState().threads[threadId]?.projectId === project &&
        !hiddenThread(gateway, threadId)));
  if (!inScope()) return;
  const catalog =
    (await gateway.getCommandCatalog
      ?.call(gateway.owner, frame.engine, project, threadId)
      .catch(() => ({}))) ?? {};
  if (gateway.clients.has(client.ws) && inScope()) {
    gateway.hooks.sendFrame(client.ws, {
      t: "commandCatalog",
      requestId: frame.requestId,
      catalog,
    });
  }
}

export async function handleReviewGuide(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: ReviewGuideRequest,
) {
  const { projectId } = client;
  const { repoId, prUrl, requestId } = frame;
  const address = { repoId, prUrl, ...(requestId === undefined ? {} : { requestId }) };
  const service = gateway.reviewGuides;
  const allowed = () =>
    client.subscribed &&
    client.projectId === projectId &&
    projectId !== CHAT_SCOPE &&
    !gateway.safeMode.active;
  let response: ServerFrame =
    frame.t === "requestReviewGuide"
      ? { ...address, t: "reviewGuide", result: null }
      : { ...address, t: "reviewGuideFile", path: frame.path, result: null };
  try {
    if (service && allowed()) {
      const t = service.target(projectId, repoId, prUrl);
      const result: ServerFrame =
        frame.t === "requestReviewGuide"
          ? {
              ...address,
              t: "reviewGuide",
              result: await service.read(t, frame.refresh === true),
            }
          : {
              ...address,
              t: "reviewGuideFile",
              path: frame.path,
              result: await service.file(t, frame.path),
            };
      if (allowed() && service.target(projectId, repoId, prUrl).root === t.root) response = result;
    }
  } catch {
    // 対象の有無や別プロジェクトの情報を返さない。
  }
  gateway.hooks.sendFrame(client.ws, response);
}

export async function handleRequestDiff(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  threadId: string,
  requestId?: string,
  scope: ThreadDiffScope = "all",
): Promise<void> {
  const project = client.projectId;
  const allowed = () =>
    client.subscribed &&
    client.projectId === project &&
    project !== CHAT_SCOPE &&
    gateway.commandQueue.getState().threads[threadId]?.projectId === project &&
    !hiddenThread(gateway, threadId);
  if (!allowed()) return;
  let diff: ThreadDiffPayload;
  if (gateway.getThreadDiffHandler) {
    try {
      diff = await gateway.getThreadDiffHandler.call(gateway.owner, threadId, scope);
    } catch {
      diff = {
        threadId,
        baseCommit: "",
        headRef: "HEAD",
        files: [],
        truncated: false,
      };
    }
  } else {
    diff = {
      threadId,
      baseCommit: "",
      headRef: "HEAD",
      files: [],
      truncated: false,
    };
  }
  if (!allowed() || !isClientStillAuthorized(gateway, client)) return;
  gateway.hooks.sendFrame(client.ws, {
    t: "diff",
    diff: { ...diff, scope },
    ...(requestId !== undefined ? { requestId } : {}),
  });
}
