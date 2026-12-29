import { DEFAULT_WS_FRAGMENT_BYTES } from "../../remote/paced-ws-sender.js";
import { fullDevice, isClientStillAuthorized, resolveActiveRemoteContext } from "./auth.js";
import {
  enforceHardBackpressure,
  getClientBufferedAmount,
  getClientFlushedBytes,
} from "./delivery.js";
import type { GatewayState } from "./gateway-state.js";
import { WebSocket } from "./platform.js";

export function ensureRemoteHeartbeatTimer(gateway: GatewayState): void {
  if (gateway.remoteHeartbeatIntervalMs <= 0 || gateway.heartbeatTimer !== null) {
    return;
  }
  gateway.heartbeatTimer = setInterval(() => {
    for (const client of Array.from(gateway.clients.values())) {
      if (client.authContext.mode !== "remote" || client.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      const flushed = getClientFlushedBytes(gateway, client.ws, client);
      if (!client.alive) {
        // Do not terminate a healthy slow remote client while multi-fragment outbound data
        // (>= 1 fragment) is actively draining through the OS TCP buffer ahead of the pending ping.
        if (flushed - client.heartbeatLastFlushedBytes >= DEFAULT_WS_FRAGMENT_BYTES) {
          client.heartbeatLastFlushedBytes = flushed;
          continue;
        }
        gateway.hooks.removeClient(client);
        try {
          client.ws.terminate();
        } catch {
          // ignore terminate failure
        }
        continue;
      }
      if (typeof client.ws.ping === "function") {
        client.alive = false;
        client.heartbeatLastFlushedBytes = flushed;
        try {
          client.ws.ping();
        } catch {
          gateway.hooks.removeClient(client);
          try {
            client.ws.terminate();
          } catch {
            // ignore terminate failure
          }
        }
      }
    }
  }, gateway.remoteHeartbeatIntervalMs);
  gateway.heartbeatTimer.unref();
}

export function ensureAuthSweepTimer(gateway: GatewayState): void {
  if (gateway.authSweepTimer !== null) {
    return;
  }
  gateway.authSweepTimer = setInterval(() => {
    gateway.sharedFiles.pruneExpired();
    gateway.privileged?.checkOwners(
      (owner) => owner === "local" || fullDevice(gateway, owner.slice("device:".length)),
    );
    gateway.engineLogin?.checkOwners(
      (owner) => owner === "local" || fullDevice(gateway, owner.slice("device:".length)),
    );
    for (const client of Array.from(gateway.clients.values())) {
      if (client.authContext.mode === "remote" && !isClientStillAuthorized(gateway, client)) {
        continue;
      }
      if (
        client.ws.readyState === WebSocket.OPEN &&
        (client.backpressureOverSince !== null ||
          (gateway.maxSocketBufferedBytes > 0 &&
            getClientBufferedAmount(gateway, client.ws, client) > gateway.maxSocketBufferedBytes))
      ) {
        enforceHardBackpressure(gateway, client.ws, client);
      }
    }
    for (const deviceId of Array.from(gateway.mediaStreamsByDeviceId.keys())) {
      if (!resolveActiveRemoteContext(gateway, deviceId)) {
        gateway.owner.disconnectDevice(deviceId);
      }
    }
  }, gateway.authSweepIntervalMs);
  gateway.authSweepTimer.unref();
}
