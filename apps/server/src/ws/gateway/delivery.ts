import type { PacedProgressSocket } from "../../remote/paced-ws-sender.js";
import { isClientStillAuthorized } from "./auth.js";
import type { ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import { WebSocket } from "./platform.js";

function closeStalledClient(
  gateway: GatewayState,
  ws: WebSocket,
  client?: ClientSubscriptionState,
): false {
  const target = client ?? gateway.clients.get(ws);
  if (target && gateway.clients.has(ws)) {
    gateway.hooks.removeClient(target);
  }
  try {
    ws.close(1008, "Slow consumer backpressure limit exceeded");
  } catch {
    try {
      ws.terminate();
    } catch {
      // ignore terminate failure
    }
  }
  return false;
}

export function getClientBufferedAmount(
  gateway: GatewayState,
  ws: WebSocket,
  client?: ClientSubscriptionState,
): number {
  const target = client ?? gateway.clients.get(ws);
  if (target?.pacedSender) {
    return target.pacedSender.bufferedAmount;
  }
  return typeof ws.bufferedAmount === "number" ? ws.bufferedAmount : 0;
}

export function getClientFlushedBytes(
  gateway: GatewayState,
  ws: WebSocket,
  client?: ClientSubscriptionState,
): number {
  const target = client ?? gateway.clients.get(ws);
  if (target?.pacedSender) {
    return target.pacedSender.flushedBytes;
  }
  const progressSocket = ws as unknown as PacedProgressSocket;
  return typeof progressSocket.pacedFlushedBytes === "number"
    ? progressSocket.pacedFlushedBytes
    : 0;
}

export function writeToClientSocket(
  gateway: GatewayState,
  ws: WebSocket,
  serialized: string,
  client?: ClientSubscriptionState,
): void {
  const target = client ?? gateway.clients.get(ws);
  if (target?.pacedSender) {
    target.pacedSender.send(serialized);
  } else {
    ws.send(serialized);
  }
  notePostSendBackpressure(gateway, ws, target);
}

export function enforceHardBackpressure(
  gateway: GatewayState,
  ws: WebSocket,
  client?: ClientSubscriptionState,
): boolean {
  if (gateway.maxSocketBufferedBytes <= 0 || typeof ws.bufferedAmount !== "number") {
    return true;
  }
  const target = client ?? gateway.clients.get(ws);
  const buffered = getClientBufferedAmount(gateway, ws, target);
  const flushed = getClientFlushedBytes(gateway, ws, target);
  if (buffered <= gateway.maxSocketBufferedBytes) {
    if (target) {
      target.backpressureOverSince = null;
      target.backpressureMinBufferedBytes = 0;
      target.backpressureLastFlushedBytes = flushed;
    }
    return true;
  }
  if (gateway.extremeSocketBufferedBytes > 0 && buffered > gateway.extremeSocketBufferedBytes) {
    return closeStalledClient(gateway, ws, target);
  }
  if (!target) {
    return true;
  }
  const nowMs = gateway.now.call(gateway.owner);
  if (target.backpressureOverSince === null) {
    target.backpressureOverSince = nowMs;
    target.backpressureMinBufferedBytes = buffered;
    target.backpressureLastFlushedBytes = flushed;
    return true;
  }
  if (
    flushed > target.backpressureLastFlushedBytes ||
    buffered < target.backpressureMinBufferedBytes
  ) {
    // Socket is actively flushing fragments or draining buffered bytes; reset stall clock.
    target.backpressureOverSince = nowMs;
    target.backpressureMinBufferedBytes = buffered;
    target.backpressureLastFlushedBytes = flushed;
    return true;
  }
  if (nowMs - target.backpressureOverSince >= gateway.backpressureStallGraceMs) {
    return closeStalledClient(gateway, ws, target);
  }
  return true;
}

function notePostSendBackpressure(
  gateway: GatewayState,
  ws: WebSocket,
  client?: ClientSubscriptionState,
): void {
  if (gateway.maxSocketBufferedBytes <= 0 || typeof ws.bufferedAmount !== "number") {
    return;
  }
  const target = client ?? gateway.clients.get(ws);
  if (!target) {
    return;
  }
  const buffered = getClientBufferedAmount(gateway, ws, target);
  if (buffered > gateway.maxSocketBufferedBytes && target.backpressureOverSince === null) {
    target.backpressureOverSince = gateway.now.call(gateway.owner);
    target.backpressureMinBufferedBytes = buffered;
    target.backpressureLastFlushedBytes = getClientFlushedBytes(gateway, ws, target);
  }
}

export function sendSerializedFrame(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  serialized: string,
): boolean {
  if (!isClientStillAuthorized(gateway, client)) {
    return false;
  }
  if (client.ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  if (!enforceHardBackpressure(gateway, client.ws, client)) {
    return false;
  }
  writeToClientSocket(gateway, client.ws, serialized, client);
  return true;
}
