import {
  authenticateConnection,
  classifyConnection,
  isAllowedLocalOrigin,
} from "../remote-auth.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import type { IncomingMessage } from "./platform.js";
import { isHidden, type RemoteAuthContext } from "./protocol.js";

const DEVICE_CONTEXT_CACHE_TTL_MS = 5_000;
const MAX_DEVICE_CONTEXT_CACHE_ENTRIES = 256;

export function fullDevice(gateway: GatewayState, deviceId: string) {
  gateway.deviceContextCache.delete(deviceId);
  return resolveActiveRemoteContext(gateway, deviceId)?.scope === "full";
}

export function secretOwner(gateway: GatewayState, client: ClientSubscriptionState) {
  const ctx = client.authContext;
  if (ctx.mode === "local") return client.deliveryTransport === "local" ? "local" : null;
  if (client.deliveryTransport !== "e2ee" || ctx.scope !== "full") return null;
  if (!fullDevice(gateway, ctx.deviceId)) {
    gateway.privileged?.revoke(`device:${ctx.deviceId}`);
    gateway.engineLogin?.revoke(`device:${ctx.deviceId}`);
    return null;
  }
  return `device:${ctx.deviceId}`;
}

export function hiddenThread(gateway: GatewayState, id: string): boolean {
  const state = gateway.commandQueue.getState();
  const thread = state.threads[id];
  return (
    Object.values(state.repoGroups ?? {}).some((g) => g.coordinatorThreadId === id) ||
    isHidden(thread) ||
    (!!thread && isHidden(state.projects[thread.projectId]))
  );
}

export function authenticateRequest(
  gateway: GatewayState,
  req: IncomingMessage,
): { readonly ok: true; readonly context: RemoteAuthContext } | { readonly ok: false } {
  const classification = classifyConnection(req);
  if (classification.kind === "local" && !isAllowedLocalOrigin(req.headers.origin)) {
    return { ok: false };
  }
  const outcome = authenticateConnection(
    classification,
    gateway.remoteAuthenticator,
    gateway.localWsToken,
  );
  return outcome.ok ? { ok: true, context: outcome.context } : { ok: false };
}

/** Remote devices are re-validated on every frame so expiry/revocation is enforced live. */
export function isClientStillAuthorized(
  gateway: GatewayState,
  client: ClientSubscriptionState,
): boolean {
  const ctx = client.authContext;
  if (ctx.mode === "local") {
    return true;
  }
  if (gateway.remoteAuthenticator?.isDeviceActive(ctx.deviceId)) {
    return true;
  }
  gateway.owner.disconnectDevice(ctx.deviceId);
  return false;
}

export function resolveActiveRemoteContext(
  gateway: GatewayState,
  deviceId: string,
): RemoteAuthContext | null {
  if (!gateway.remoteAuthenticator?.isDeviceActive(deviceId)) {
    gateway.deviceContextCache.delete(deviceId);
    return null;
  }
  const nowMs = gateway.now.call(gateway.owner);
  const cached = gateway.deviceContextCache.get(deviceId);
  if (
    cached &&
    nowMs - cached.cachedAt < DEVICE_CONTEXT_CACHE_TTL_MS &&
    (cached.expiresAt === null || nowMs < cached.expiresAt)
  ) {
    return {
      mode: "remote",
      scope: cached.scope,
      deviceId,
      deviceName: cached.deviceName,
    };
  }
  const row = gateway.mainDb.getDeviceToken?.(deviceId);
  if (row) {
    if (row.revokedAt !== null || (row.expiresAt !== null && nowMs >= row.expiresAt)) {
      gateway.deviceContextCache.delete(deviceId);
      return null;
    }
    if (gateway.deviceContextCache.has(deviceId)) {
      gateway.deviceContextCache.delete(deviceId);
    } else if (gateway.deviceContextCache.size >= MAX_DEVICE_CONTEXT_CACHE_ENTRIES) {
      const oldest = gateway.deviceContextCache.keys().next().value;
      if (oldest !== undefined) {
        gateway.deviceContextCache.delete(oldest);
      }
    }
    gateway.deviceContextCache.set(deviceId, {
      scope: row.scope,
      deviceName: row.deviceName,
      expiresAt: row.expiresAt,
      cachedAt: nowMs,
    });
    return {
      mode: "remote",
      scope: row.scope,
      deviceId: row.id,
      deviceName: row.deviceName,
    };
  }
  return {
    mode: "remote",
    scope: "supervisor",
    deviceId,
    deviceName: deviceId,
  };
}
