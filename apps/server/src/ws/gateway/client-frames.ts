import { lookupGroupDispatch } from "../../orchestrator/state-machine/dispatch-receipts.js";
import { fullDevice, hiddenThread, isClientStillAuthorized } from "./auth.js";
import { releasePreview } from "./client-index.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import {
  handleHtmlArtifact,
  handleRequestBody,
  handleRequestThreadHistory,
  handleRequestTimelinePage,
} from "./history-rpc.js";
import {
  handleMediaClose,
  handleMediaListHistory,
  handleMediaOpen,
  handleMediaReadChunk,
} from "./media-e2ee.js";
import { handleMediaIssueTicket } from "./media-http.js";
import type { WebSocket } from "./platform.js";
import {
  handleFilePreview,
  handlePickRepositoryDirectories,
  handlePreview,
  handleProjectInstructions,
  handleVerification,
  listDirectory,
} from "./preview-rpc.js";
import {
  isClientFrameAllowedForAuthContext,
  REMOTE_COMMAND_ACCESS,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
} from "./protocol.js";
import {
  handleCommandCatalog,
  handleEngineAuth,
  handleEngineBinaryUpdate,
  handleEngineUsage,
  handleModelCatalog,
  handlePrivileged,
  handleRequestDiff,
  handleReviewGuide,
  handleRoutingOutcomes,
} from "./service-rpc.js";
import { setGroupView } from "./subscriptions.js";
import { isClientFrame } from "./validation.js";

export function handleClientRawMessage(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  raw: WebSocket.RawData,
): void {
  const text =
    typeof raw === "string"
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }

  if (!isClientFrame(parsed)) {
    return;
  }

  if (!isClientStillAuthorized(gateway, client)) {
    return;
  }

  if (parsed.t === "command") {
    const payload = (parsed as { readonly payload?: unknown }).payload;
    if (
      typeof payload !== "object" ||
      payload === null ||
      Array.isArray(payload) ||
      typeof (payload as { readonly type?: unknown }).type !== "string"
    ) {
      gateway.hooks.sendFrame(client.ws, {
        t: "command.error",
        commandId: parsed.commandId,
        code: "INVALID_COMMAND",
        message: "Malformed command frame: payload must be an object with a string type",
      });
      return;
    }
    if (!Object.hasOwn(REMOTE_COMMAND_ACCESS, parsed.payload.type)) {
      gateway.hooks.sendFrame(client.ws, {
        t: "command.error",
        commandId: parsed.commandId,
        code: "UNSUPPORTED_COMMAND",
        message: `Unsupported command "${parsed.payload.type}". Restart the AnyProjects daemon to finish updating.`,
      });
      return;
    }
  }

  if (!isClientFrameAllowedForAuthContext(parsed, client.authContext, client.deliveryTransport)) {
    if (parsed.t === "command") {
      gateway.hooks.sendFrame(client.ws, {
        t: "command.error",
        commandId: parsed.commandId,
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        message: `Command ${parsed.payload.type} is not allowed for remote scope "${client.authContext.scope}"`,
      });
    } else if (parsed.t === "requestGroupDispatchReceipt") {
      gateway.hooks.sendFrame(client.ws, {
        t: "groupDispatchReceipt",
        requestId: parsed.requestId,
        ok: false,
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      });
    } else if (parsed.t === "saveSurfaceDraft") {
      gateway.hooks.sendFrame(client.ws, {
        t: "surfaceDraft",
        requestId: parsed.requestId,
        ok: false,
        code: "FORBIDDEN",
      });
    } else if (parsed.t === "attachment") {
      gateway.hooks.sendFrame(client.ws, {
        t: "attachment.result",
        requestId: parsed.requestId,
        error: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      });
    } else if (parsed.t === "privileged.request") {
      gateway.hooks.sendFrame(client.ws, {
        t: "privileged.result",
        requestId: parsed.requestId,
        ok: false,
        failure: "forbidden",
      });
    } else if (parsed.t === "requestEngineBinaryUpdate") {
      handleEngineBinaryUpdate(gateway, client, parsed);
    } else if (parsed.t === "engineAuth.request") {
      gateway.hooks.sendFrame(client.ws, {
        t: "engineAuth.result",
        requestId: parsed.requestId,
        ok: false,
        failure: "forbidden",
      });
    } else if (parsed.t === "filePreview.request") {
      gateway.hooks.sendFrame(client.ws, {
        t: "filePreview.result",
        requestId: parsed.requestId,
        result:
          parsed.action.kind === "open"
            ? { kind: "unavailable", reason: "forbidden" }
            : { kind: "unavailable" },
      });
    } else if (parsed.t === "requestPickRepositoryDirectories") {
      gateway.hooks.sendFrame(client.ws, {
        t: "repositoryDirectoryPickResult",
        requestId: parsed.requestId,
        supported: false,
        cancelled: true,
        paths: [],
      });
    } else if (parsed.t === "requestProjectInstructions") {
      gateway.hooks.sendFrame(client.ws, {
        t: "projectInstructions",
        requestId: parsed.requestId,
        ok: false,
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      });
    }
    return;
  }

  switch (parsed.t) {
    case "attachment":
      if (gateway.attachments)
        void gateway.attachments.request(client, parsed).then((reply) => {
          if (isClientStillAuthorized(gateway, client)) gateway.hooks.sendFrame(client.ws, reply);
        });
      break;
    case "resolveMcpReadiness": {
      const pending = gateway.readiness.get(parsed.threadId);
      if (
        pending?.frame.turnId === parsed.turnId &&
        pending.frame.phase === "timed_out" &&
        pending.frame.attempt === parsed.attempt &&
        pending.choose &&
        client.liveThreads.has(parsed.threadId) &&
        client.projectId === pending.projectId
      ) {
        gateway.readiness.delete(parsed.threadId);
        pending.choose(parsed.action);
      }
      return;
    }
    case "requestAntigravityMcpStatus":
    case "updateAntigravityMcpInheritance": {
      const service = gateway.antigravityMcp;
      if (!service) return;
      const { requestId } = parsed;
      void service
        .request(parsed.t === "updateAntigravityMcpInheritance" ? parsed : undefined)
        .then(
          (status) => {
            if (isClientStillAuthorized(gateway, client))
              gateway.hooks.sendFrame(client.ws, { t: "antigravityMcpStatus", requestId, status });
          },
          () => {
            if (isClientStillAuthorized(gateway, client))
              gateway.hooks.sendFrame(client.ws, {
                t: "antigravityMcpStatus",
                requestId,
                error: "PROFILE_UNAVAILABLE",
                status: {
                  mode: "default_user",
                  sourceState: "invalid",
                  profileState: "invalid",
                  customConfigProtected: true,
                  canUnlink: false,
                  inheritedServerNames: [],
                  sourceServers: [],
                },
              });
          },
        );
      return;
    }
    case "privileged.request":
      void handlePrivileged(gateway, client, parsed);
      return;
    case "engineAuth.request":
      void handleEngineAuth(gateway, client, parsed);
      return;
    case "filePreview.request":
      handleFilePreview(gateway, client, parsed);
      break;
    case "requestRepositoryDirectory": {
      void listDirectory(gateway, client, parsed);
      break;
    }
    case "requestPickRepositoryDirectories": {
      void handlePickRepositoryDirectories(gateway, client, parsed);
      break;
    }
    case "requestModelCatalog":
      void handleModelCatalog(gateway, client, parsed);
      break;
    case "requestCommandCatalog":
      void handleCommandCatalog(gateway, client, parsed);
      break;
    case "requestGroupDispatchReceipt": {
      const frame = { t: "groupDispatchReceipt", requestId: parsed.requestId } as const;
      if (
        client.authContext.mode === "remote" &&
        !fullDevice(gateway, client.authContext.deviceId)
      ) {
        gateway.hooks.sendFrame(client.ws, {
          ...frame,
          ok: false,
          code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        });
        return;
      }
      const result = lookupGroupDispatch(gateway.commandQueue.getState(), parsed.request);
      gateway.hooks.sendFrame(
        client.ws,
        result === "DISPATCH_ID_CONFLICT"
          ? { ...frame, ok: false, code: result }
          : { ...frame, ok: true, deliveries: result },
      );
      return;
    }
    case "requestGroupDetails":
      setGroupView(gateway, client, parsed);
      return;
    case "requestEngineBinaryUpdate":
      handleEngineBinaryUpdate(gateway, client, parsed);
      return;
    case "requestEngineUsage":
      void handleEngineUsage(gateway, client, parsed);
      break;
    case "requestRoutingOutcomes":
      handleRoutingOutcomes(gateway, client, parsed);
      break;
    case "subscribe":
      gateway.hooks.handleSubscribe(client, parsed);
      break;
    case "requestBody":
      handleRequestBody(gateway, client, parsed.mid);
      break;
    case "requestSurfaceDraft":
    case "saveSurfaceDraft": {
      const { projectId, threadId, requestId } = parsed;
      const failure = { t: "surfaceDraft", requestId, ok: false } as const;
      const thread = gateway.commandQueue.getState().threads[threadId];
      if (
        !client.subscribed ||
        client.projectId !== projectId ||
        thread?.projectId !== projectId ||
        !gateway.clients.has(client.ws) ||
        !isClientStillAuthorized(gateway, client) ||
        hiddenThread(gateway, threadId)
      ) {
        gateway.hooks.sendFrame(client.ws, { ...failure, code: "NOT_FOUND" });
      } else if (
        parsed.t === "saveSurfaceDraft" &&
        gateway.commandQueue.getLatestTurnForThread(threadId)?.trustLevel === "untrusted"
      ) {
        gateway.hooks.sendFrame(client.ws, { ...failure, code: "FORBIDDEN" });
      } else {
        gateway.hooks.sendFrame(client.ws, gateway.mainDb.surfaceDraft(parsed));
      }
      break;
    }
    case "requestHtmlArtifact":
      void handleHtmlArtifact(gateway, client, parsed);
      break;
    case "requestThreadHistory":
      handleRequestThreadHistory(gateway, client, parsed);
      break;
    case "requestTimelinePage":
      handleRequestTimelinePage(gateway, client, parsed);
      break;
    case "requestVerificationCatalog":
    case "requestVerificationArtifact":
      void handleVerification(gateway, client, parsed);
      break;
    case "requestProjectInstructions":
      void handleProjectInstructions(gateway, client, parsed);
      break;
    case "requestArenaPreview":
      void handlePreview(gateway, client, parsed);
      break;
    case "releaseArenaPreview":
      if (client.preview?.requestId === parsed.requestId) releasePreview(gateway, client);
      break;
    case "requestReviewGuide":
    case "requestReviewGuideFile":
      void handleReviewGuide(gateway, client, parsed);
      return;
    case "requestDiff":
      void handleRequestDiff(gateway, client, parsed.threadId, parsed.requestId, parsed.scope);
      break;
    case "clientPresence":
      client.foreground = parsed.foreground;
      break;
    case "media.issueTicket":
      void handleMediaIssueTicket(gateway, client, parsed);
      break;
    case "media.open":
      void handleMediaOpen(gateway, client, parsed);
      break;
    case "media.readChunk":
      handleMediaReadChunk(gateway, client, parsed);
      break;
    case "media.close":
      handleMediaClose(gateway, client, parsed);
      break;
    case "media.listHistory":
      void handleMediaListHistory(gateway, client, parsed);
      break;
    case "command":
      void gateway.hooks.handleClientCommand(client, parsed.commandId, parsed.payload);
      break;
  }
}
