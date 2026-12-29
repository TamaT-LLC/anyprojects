import type { OrchestratorState } from "../../orchestrator/state-machine.js";
import { isMediaTargetHidden, type MediaResolvedTarget } from "../media-ticket.js";
import { resolveActiveRemoteContext } from "./auth.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import type { MediaErrorCode, MediaTicketTarget } from "./protocol.js";

export const MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT = 4;

export function resolveTranscodeStatus(
  resolved: MediaResolvedTarget,
  preferMp4: boolean,
): "native" | "transcoded" | "transcode_unavailable" {
  if (resolved.transcodeStatus !== undefined) {
    return resolved.transcodeStatus;
  }
  if (resolved.transcoded === true) {
    return "transcoded";
  }
  if (resolved.transcoded === false && preferMp4 && resolved.mimeType === "video/webm") {
    return "transcode_unavailable";
  }
  return "native";
}

export function isTargetHiddenInState(
  gateway: GatewayState,
  kind: MediaTicketTarget["kind"],
  projectId: string | null,
  threadId: string,
  state: OrchestratorState = gateway.commandQueue.getState(),
): boolean {
  return isMediaTargetHidden(state, kind, projectId, threadId);
}

export async function isTargetHidden(
  gateway: GatewayState,
  kind: MediaTicketTarget["kind"],
  projectId: string | null,
  threadId: string,
): Promise<boolean> {
  if (isTargetHiddenInState(gateway, kind, projectId, threadId)) {
    return true;
  }
  if (gateway.mediaBackend?.isHiddenTarget) {
    return await gateway.mediaBackend.isHiddenTarget(projectId, threadId);
  }
  return false;
}

export function sendMediaError(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  requestId: string,
  code: MediaErrorCode,
  message: string,
): void {
  gateway.hooks.sendFrame(client.ws, {
    t: "mediaError",
    requestId,
    code,
    message,
  });
}

export function canReadProjectMedia(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  projectId: string,
): boolean {
  const ctx = client.authContext;
  return (
    client.subscribed &&
    client.projectId === projectId &&
    (ctx.mode === "local"
      ? client.deliveryTransport === "local"
      : client.deliveryTransport === "e2ee" &&
        client.foreground &&
        ctx.scope === "full" &&
        resolveActiveRemoteContext(gateway, ctx.deviceId)?.scope === "full")
  );
}
