import { type KeyObject, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  COMPANION_E2EE_PROTOCOL,
  type CompanionRouteEndpoint,
  type DeliveryTransport,
  type E2eeBoxFrame,
  type E2eeClientHelloFrame,
  type E2eePairAuthPayload,
  type E2eeResumeAuthPayload,
  type E2eeServerAuthOkPayload,
  type E2eeServerAuthRejectedPayload,
  type E2eeServerHelloFrame,
  type E2eeServerRevokedPayload,
  type PairedDeviceRecord,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import { type WebSocket, WebSocketServer } from "ws";
import {
  extractRequestToken,
  isLoopbackAddress,
  WS_CLOSE_DEVICE_TOKEN_REVOKED,
  WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
  WS_CLOSE_REMOTE_AUTH_REQUIRED,
  WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
} from "../ws/remote-auth.js";
import {
  decodeBase64UrlStrict,
  deriveSessionKeys,
  E2EE_BOX_AAD,
  E2eeBoxChannel,
  type E2eeCryptoError,
  encodeHandshakeTranscript,
  generateEphemeralEcdhKeyPair,
  type HostIdentity,
  importHostPrivateKey,
  importHostPublicKey,
  normalizeP256PublicKeyRaw,
  signTranscript,
  verifyTranscript,
} from "./e2ee-crypto.js";
import { type PacedProgressSocket, PacedWebSocketSender } from "./paced-ws-sender.js";
import type { DevicePairingService } from "./pairing.js";

const DEFAULT_LAN_PORT = 43121;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_ATTEMPTS = 30;
const MAX_RATE_LIMIT_IPS = 4_096;
const MIN_NONCE_BYTES = 16;
const MAX_NONCE_BYTES = 64;
const SERVER_NONCE_BYTES = 32;
const MAX_PRE_AUTH_FRAME_BYTES = 16_384;
const MAX_PRE_AUTH_TOTAL_BYTES = 33_792;
const DEFAULT_MAX_PRE_AUTH_CONNECTIONS = 32;
const MAX_AUTHENTICATED_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_DEVICE_KEYS = 256;

export type ExternalClientAttacher = (
  ws: WebSocket,
  authContext: RemoteAuthContext,
  options?: { readonly deliveryTransport?: DeliveryTransport },
) => () => void;

export interface E2eeCompanionGatewayOptions {
  readonly hostIdentity: HostIdentity;
  readonly getHostName: () => string;
  readonly getActiveRoutes: () => readonly CompanionRouteEndpoint[];
  readonly devicePairing: DevicePairingService;
  readonly attachClient: ExternalClientAttacher;
  readonly onDevicePaired?: (device: PairedDeviceRecord, consumedTicketId: string) => void;
  readonly lanHost?: string;
  readonly defaultLanPort?: number;
  readonly tunnelPort?: number;
  readonly handshakeTimeoutMs?: number;
  readonly rateLimitWindowMs?: number;
  readonly rateLimitMaxAttempts?: number;
  readonly maxPreAuthConnections?: number;
  readonly now?: () => number;
}

export interface E2eeListenerReconfigureInput {
  readonly lanEnabled?: boolean;
  readonly tunnelListenerEnabled?: boolean;
  readonly lanPort?: number;
  readonly tunnelPort?: number;
}

interface RateLimitBucket {
  count: number;
  windowStart: number;
}

function serializeBoxFrame(seq: number, iv: string, ct: string): string {
  // `seq` is a non-negative safe integer and `iv`/`ct` are base64url ([A-Za-z0-9_-]),
  // so no JSON string escaping is ever needed; avoids scanning multi-MB snapshots.
  return `{"t":"e2ee.box","seq":${seq},"iv":"${iv}","ct":"${ct}"}`;
}

function measureRawDataBytes(raw: WebSocket.RawData): number {
  if (typeof raw === "string") {
    return Buffer.byteLength(raw, "utf8");
  }
  if (Buffer.isBuffer(raw)) {
    return raw.byteLength;
  }
  if (Array.isArray(raw)) {
    let total = 0;
    for (const part of raw) {
      total += part.byteLength;
    }
    return total;
  }
  return raw.byteLength;
}

class VirtualE2eeWebSocket extends EventEmitter implements PacedProgressSocket {
  private readonly rawWs: WebSocket;
  private readonly pacedSender: PacedWebSocketSender;
  private readonly channel: E2eeBoxChannel;
  private readonly hostId: string;
  private readonly deviceId: string;

  constructor(rawWs: WebSocket, channel: E2eeBoxChannel, hostId: string, deviceId: string) {
    super();
    this.rawWs = rawWs;
    this.pacedSender = new PacedWebSocketSender(rawWs);
    this.channel = channel;
    this.hostId = hostId;
    this.deviceId = deviceId;
  }

  get readyState(): number {
    return this.rawWs.readyState;
  }

  get bufferedAmount(): number {
    return this.pacedSender.bufferedAmount;
  }

  get pacedFlushedBytes(): number {
    return this.pacedSender.flushedBytes;
  }

  setOnPacedProgress(listener: (() => void) | null): void {
    this.pacedSender.setOnProgress(listener);
  }

  clearPendingSends(): void {
    this.pacedSender.clear();
  }

  send(data: string | Uint8Array): void {
    if (this.rawWs.readyState !== 1) {
      return;
    }
    const box = this.channel.seal(data, E2EE_BOX_AAD);
    this.pacedSender.send(serializeBoxFrame(box.seq, box.iv, box.ct));
  }

  close(code?: number, reason?: string): void {
    const canSendRevoked =
      code === WS_CLOSE_DEVICE_TOKEN_REVOKED &&
      this.rawWs.readyState === 1 &&
      !this.pacedSender.isMidFragment &&
      !this.pacedSender.hasQueuedMessages;
    this.pacedSender.clear();
    if (canSendRevoked) {
      const revokedPayload: E2eeServerRevokedPayload = {
        t: "e2ee.revoked",
        hostId: this.hostId,
        deviceId: this.deviceId,
        reason: reason ?? WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
      };
      try {
        const box = this.channel.seal(JSON.stringify(revokedPayload), E2EE_BOX_AAD);
        this.rawWs.send(serializeBoxFrame(box.seq, box.iv, box.ct));
      } catch {
        // Best-effort encrypted revocation notice before closing the WebSocket.
      }
    }
    this.rawWs.close(code, reason);
  }

  ping(): void {
    if (this.rawWs.readyState === 1) {
      this.rawWs.ping();
    }
  }

  terminate(): void {
    this.pacedSender.clear();
    this.rawWs.terminate();
  }
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRawMessageJson(raw: WebSocket.RawData): unknown {
  const text =
    typeof raw === "string"
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

interface ParsedClientHello extends E2eeClientHelloFrame {
  readonly clientNonceBytes: Buffer;
}

function parseClientHello(value: unknown): ParsedClientHello | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (
    value["t"] !== "e2ee.clientHello" ||
    value["protocol"] !== COMPANION_E2EE_PROTOCOL ||
    typeof value["clientNonce"] !== "string" ||
    typeof value["clientEphPubKey"] !== "string"
  ) {
    return null;
  }
  let nonceBytes: Buffer;
  try {
    nonceBytes = decodeBase64UrlStrict(value["clientNonce"], "clientNonce");
  } catch {
    return null;
  }
  if (nonceBytes.length < MIN_NONCE_BYTES || nonceBytes.length > MAX_NONCE_BYTES) {
    return null;
  }
  return {
    t: "e2ee.clientHello",
    protocol: COMPANION_E2EE_PROTOCOL,
    clientNonce: value["clientNonce"],
    clientEphPubKey: value["clientEphPubKey"],
    clientNonceBytes: nonceBytes,
  };
}

function parseBoxFrame(value: unknown): E2eeBoxFrame | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (
    value["t"] !== "e2ee.box" ||
    typeof value["seq"] !== "number" ||
    !Number.isSafeInteger(value["seq"]) ||
    value["seq"] < 0 ||
    typeof value["iv"] !== "string" ||
    typeof value["ct"] !== "string"
  ) {
    return null;
  }
  return {
    t: "e2ee.box",
    seq: value["seq"],
    iv: value["iv"],
    ct: value["ct"],
  };
}

function parseAuthPayload(value: unknown): E2eePairAuthPayload | E2eeResumeAuthPayload | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if (value["t"] === "e2ee.auth.pair") {
    const platform = value["platform"];
    if (
      typeof value["ticketId"] !== "string" ||
      typeof value["ticketSecret"] !== "string" ||
      typeof value["deviceName"] !== "string" ||
      typeof value["devicePubKey"] !== "string" ||
      (platform !== undefined && platform !== "ios" && platform !== "android")
    ) {
      return null;
    }
    return {
      t: "e2ee.auth.pair",
      ticketId: value["ticketId"],
      ticketSecret: value["ticketSecret"],
      deviceName: value["deviceName"],
      devicePubKey: value["devicePubKey"],
      ...(platform !== undefined ? { platform } : {}),
    };
  }
  if (value["t"] === "e2ee.auth.resume") {
    if (
      typeof value["deviceId"] !== "string" ||
      typeof value["hostId"] !== "string" ||
      typeof value["clientNonce"] !== "string" ||
      typeof value["serverNonce"] !== "string" ||
      typeof value["signature"] !== "string"
    ) {
      return null;
    }
    return {
      t: "e2ee.auth.resume",
      deviceId: value["deviceId"],
      hostId: value["hostId"],
      clientNonce: value["clientNonce"],
      serverNonce: value["serverNonce"],
      signature: value["signature"],
    };
  }
  return null;
}

function extractClientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (isLoopbackAddress(remote)) {
    const cfIp = req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim().length > 0) {
      return cfIp.trim();
    }
    const xff = req.headers["x-forwarded-for"];
    const firstXff = Array.isArray(xff) ? xff[0] : xff;
    if (typeof firstXff === "string" && firstXff.trim().length > 0) {
      return firstXff.split(",")[0]?.trim() || remote;
    }
  }
  return remote;
}

/**
 * Physically separate E2EE-only WebSocket listener(s) for Mobile Companion traffic:
 * - Loopback tunnel listener (`127.0.0.1:0`) for `cloudflared` and `tailscale serve`.
 * - LAN listener (`0.0.0.0:<port>`) active only while `lanEnabled === true`.
 * Rejects `?token=`, `Bearer apd_`, plaintext `ClientFrame`, and `/health` leaks.
 */
export class E2eeCompanionGateway {
  private readonly options: E2eeCompanionGatewayOptions;
  private readonly now: () => number;
  private readonly handshakeTimeoutMs: number;
  private readonly rateLimitWindowMs: number;
  private readonly rateLimitMaxAttempts: number;
  private readonly maxPreAuthConnections: number;
  private readonly lanHost: string;
  private readonly defaultLanPort: number;
  private readonly requestedTunnelPort: number;

  private readonly rateBuckets = new Map<string, RateLimitBucket>();
  private readonly activeSockets = new Set<WebSocket>();
  private readonly preAuthSockets = new Set<WebSocket>();
  private readonly preAuthSocketInfo = new WeakMap<
    WebSocket,
    { readonly socket: Duplex; readonly initialBytes: number }
  >();
  private readonly hostPrivateKey: KeyObject;
  private readonly devicePublicKeyCache = new Map<string, KeyObject>();
  private queue: Promise<unknown> = Promise.resolve();

  private tunnelServer: {
    server: HttpServer;
    wss: WebSocketServer;
    port: number;
    sockets: Set<WebSocket>;
  } | null = null;
  private lanServer: {
    server: HttpServer;
    wss: WebSocketServer;
    port: number;
    sockets: Set<WebSocket>;
  } | null = null;
  private closed = false;

  constructor(options: E2eeCompanionGatewayOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.rateLimitMaxAttempts = options.rateLimitMaxAttempts ?? DEFAULT_RATE_LIMIT_MAX_ATTEMPTS;
    this.maxPreAuthConnections = options.maxPreAuthConnections ?? DEFAULT_MAX_PRE_AUTH_CONNECTIONS;
    this.lanHost = options.lanHost ?? "0.0.0.0";
    this.defaultLanPort = options.defaultLanPort ?? DEFAULT_LAN_PORT;
    this.requestedTunnelPort = options.tunnelPort ?? 0;
    this.hostPrivateKey = importHostPrivateKey(options.hostIdentity.hostPrivateKeyPkcs8Base64Url);
  }

  private getCachedDevicePublicKey(spkiBase64Url: string): KeyObject {
    const existing = this.devicePublicKeyCache.get(spkiBase64Url);
    if (existing) {
      this.devicePublicKeyCache.delete(spkiBase64Url);
      this.devicePublicKeyCache.set(spkiBase64Url, existing);
      return existing;
    }
    const key = importHostPublicKey(spkiBase64Url);
    if (this.devicePublicKeyCache.size >= MAX_CACHED_DEVICE_KEYS) {
      const oldest = this.devicePublicKeyCache.keys().next().value;
      if (oldest !== undefined) {
        this.devicePublicKeyCache.delete(oldest);
      }
    }
    this.devicePublicKeyCache.set(spkiBase64Url, key);
    return key;
  }

  getTunnelPort(): number | null {
    return this.tunnelServer?.port ?? null;
  }

  getLanPort(): number | null {
    return this.lanServer?.port ?? null;
  }

  reconfigure(input: E2eeListenerReconfigureInput): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      if (input.tunnelListenerEnabled === false && this.tunnelServer) {
        const prev = this.tunnelServer;
        this.tunnelServer = null;
        await this.stopListener(prev);
      }
      if (input.lanEnabled === false && this.lanServer) {
        const prev = this.lanServer;
        this.lanServer = null;
        await this.stopListener(prev);
      }

      if (input.tunnelListenerEnabled === true) {
        const desiredTunnelPort = input.tunnelPort ?? this.requestedTunnelPort;
        if (
          this.tunnelServer &&
          desiredTunnelPort !== 0 &&
          this.tunnelServer.port !== desiredTunnelPort
        ) {
          const prev = this.tunnelServer;
          this.tunnelServer = null;
          await this.stopListener(prev);
        }
        if (!this.tunnelServer) {
          this.tunnelServer = await this.startListener("127.0.0.1", desiredTunnelPort);
        }
      }

      if (input.lanEnabled === true) {
        const desiredPort = input.lanPort ?? this.defaultLanPort;
        if (this.lanServer && desiredPort !== 0 && this.lanServer.port !== desiredPort) {
          const prev = this.lanServer;
          this.lanServer = null;
          await this.stopListener(prev);
        }
        if (!this.lanServer) {
          this.lanServer = await this.startListener(this.lanHost, desiredPort);
        }
      }
    });
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      for (const ws of Array.from(this.activeSockets)) {
        try {
          ws.close(1001, "server shutting down");
        } catch {
          ws.terminate();
        }
      }
      this.activeSockets.clear();
      if (this.tunnelServer) {
        const prev = this.tunnelServer;
        this.tunnelServer = null;
        await this.stopListener(prev);
      }
      if (this.lanServer) {
        const prev = this.lanServer;
        this.lanServer = null;
        await this.stopListener(prev);
      }
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private allowHandshakeAttempt(ip: string): boolean {
    const nowMs = this.now();
    const existing = this.rateBuckets.get(ip);
    if (!existing || nowMs - existing.windowStart >= this.rateLimitWindowMs) {
      if (!existing && this.rateBuckets.size >= MAX_RATE_LIMIT_IPS) {
        const oldestKey = this.rateBuckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.rateBuckets.delete(oldestKey);
        }
      }
      this.rateBuckets.set(ip, { count: 1, windowStart: nowMs });
      return true;
    }
    if (existing.count >= this.rateLimitMaxAttempts) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  private async startListener(
    host: string,
    port: number,
  ): Promise<{ server: HttpServer; wss: WebSocketServer; port: number; sockets: Set<WebSocket> }> {
    const server = createServer((_req, res) => {
      // Strictly no /health or metadata endpoints on E2EE listeners.
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not Found" }));
    });
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_AUTHENTICATED_FRAME_BYTES,
      // E2EE boxes carry high-entropy AES-256-GCM ciphertext; keep deflate disabled.
      perMessageDeflate: false,
    });
    const sockets = new Set<WebSocket>();

    server.on("upgrade", (req, socket, head) => {
      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      if (pathname !== "/ws" && pathname !== "/") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      if (extractRequestToken(req) !== null) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      if (head.length > MAX_PRE_AUTH_TOTAL_BYTES) {
        socket.write("HTTP/1.1 413 Payload Too Large\r\n\r\n");
        socket.destroy();
        return;
      }
      if (this.preAuthSockets.size >= this.maxPreAuthConnections) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        socket.destroy();
        return;
      }
      const ip = extractClientIp(req);
      if (!this.allowHandshakeAttempt(ip)) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.preAuthSocketInfo.set(ws, { socket, initialBytes: head.length });
        wss.emit("connection", ws, req);
      });
    });

    wss.on("connection", (rawWs) => {
      sockets.add(rawWs);
      rawWs.once("close", () => {
        sockets.delete(rawWs);
      });
      this.handleRawConnection(rawWs);
    });

    const boundPort = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        resolve(addr?.port ?? port);
      });
    });

    return { server, wss, port: boundPort, sockets };
  }

  private async stopListener(entry: {
    server: HttpServer;
    wss: WebSocketServer;
    sockets: Set<WebSocket>;
  }): Promise<void> {
    const closePromise = new Promise<void>((resolve) => {
      entry.wss.close(() => resolve());
    });
    for (const ws of Array.from(entry.sockets)) {
      this.activeSockets.delete(ws);
      this.preAuthSockets.delete(ws);
      ws.terminate();
    }
    entry.sockets.clear();
    await closePromise;
    entry.server.closeIdleConnections?.();
    entry.server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      entry.server.close(() => resolve());
    });
  }

  private handleRawConnection(rawWs: WebSocket): void {
    this.activeSockets.add(rawWs);
    this.preAuthSockets.add(rawWs);
    const preAuthInfo = this.preAuthSocketInfo.get(rawWs);
    let preAuthBytes = preAuthInfo?.initialBytes ?? 0;
    let preAuthGuardAttached = false;

    type HandshakeState =
      | { readonly phase: "await_hello" }
      | {
          readonly phase: "await_auth";
          readonly clientNonce: string;
          readonly serverNonce: string;
          readonly clientEphPubKey: string;
          readonly serverEphPubKey: string;
          readonly transcript: Buffer;
          readonly channel: E2eeBoxChannel;
          readonly routeHintKeyHex: string;
        }
      | {
          readonly phase: "authenticated";
          readonly virtualWs: VirtualE2eeWebSocket;
          readonly channel: E2eeBoxChannel;
        };

    let state: HandshakeState = { phase: "await_hello" };
    let closing = false;
    let detachGatewayClient: (() => void) | null = null;

    let preAuthCloseKillTimer: ReturnType<typeof setTimeout> | null = null;

    const clearPreAuthCloseKillTimer = () => {
      if (preAuthCloseKillTimer !== null) {
        clearTimeout(preAuthCloseKillTimer);
        preAuthCloseKillTimer = null;
      }
    };

    const detachPreAuthGuard = () => {
      clearPreAuthCloseKillTimer();
      this.preAuthSockets.delete(rawWs);
      if (preAuthGuardAttached && preAuthInfo) {
        preAuthInfo.socket.off("data", onPreAuthData);
        preAuthGuardAttached = false;
      }
    };

    const onPreAuthData = (chunk: Buffer | string) => {
      const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      preAuthBytes += len;
      if (preAuthBytes > MAX_PRE_AUTH_TOTAL_BYTES) {
        detachPreAuthGuard();
        closing = true;
        clearTimeout(handshakeTimer);
        this.activeSockets.delete(rawWs);
        rawWs.terminate();
        preAuthInfo?.socket.destroy();
      }
    };

    if (preAuthInfo) {
      preAuthInfo.socket.prependListener("data", onPreAuthData);
      preAuthGuardAttached = true;
    }

    const failAndClose = (code: number, reason: string) => {
      if (closing) {
        return;
      }
      closing = true;
      clearTimeout(handshakeTimer);
      // Keep the pre-auth byte guard and slot accounting attached until the socket actually closes,
      // and force-terminate if the unauthenticated peer stalls the close handshake beyond 1s.
      try {
        rawWs.close(code, reason);
      } catch {
        detachPreAuthGuard();
        rawWs.terminate();
        preAuthInfo?.socket.destroy();
        return;
      }
      preAuthCloseKillTimer = setTimeout(() => {
        preAuthCloseKillTimer = null;
        detachPreAuthGuard();
        rawWs.terminate();
        preAuthInfo?.socket.destroy();
      }, 1_000);
      preAuthCloseKillTimer.unref();
    };

    const handshakeTimer = setTimeout(() => {
      if (state.phase !== "authenticated") {
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, "E2EE handshake timeout");
      }
    }, this.handshakeTimeoutMs);
    handshakeTimer.unref();

    rawWs.on("pong", () => {
      if (state.phase === "authenticated") {
        state.virtualWs.emit("pong");
      }
    });

    rawWs.on("close", (code, reason) => {
      detachPreAuthGuard();
      closing = true;
      clearTimeout(handshakeTimer);
      this.activeSockets.delete(rawWs);
      if (state.phase === "authenticated") {
        state.virtualWs.clearPendingSends();
        state.virtualWs.emit("close", code, reason);
      }
      detachGatewayClient?.();
      detachGatewayClient = null;
    });

    rawWs.on("error", (err) => {
      detachPreAuthGuard();
      closing = true;
      clearTimeout(handshakeTimer);
      this.activeSockets.delete(rawWs);
      if (state.phase === "authenticated") {
        state.virtualWs.clearPendingSends();
        state.virtualWs.emit("error", err);
      }
      detachGatewayClient?.();
      detachGatewayClient = null;
    });

    rawWs.on("message", (raw) => {
      if (closing) {
        return;
      }
      if (state.phase !== "authenticated" && measureRawDataBytes(raw) > MAX_PRE_AUTH_FRAME_BYTES) {
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        return;
      }
      const parsed = parseRawMessageJson(raw);
      if (parsed === null) {
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        return;
      }

      if (state.phase === "await_hello") {
        const hello = parseClientHello(parsed);
        if (!hello) {
          failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, "E2EE clientHello required");
          return;
        }
        try {
          // Validate client ephemeral public key BEFORE generating a server ECDH keypair.
          const clientEphWireBytes = decodeBase64UrlStrict(
            hello.clientEphPubKey,
            "clientEphPubKey",
          );
          const clientEphRaw = normalizeP256PublicKeyRaw(clientEphWireBytes);
          const serverEcdh = generateEphemeralEcdhKeyPair();
          const sharedSecret = serverEcdh.computeSharedSecretFromRaw
            ? serverEcdh.computeSharedSecretFromRaw(clientEphRaw)
            : serverEcdh.computeSharedSecret(clientEphRaw);
          const serverNonceBytes = randomBytes(SERVER_NONCE_BYTES);
          const serverNonce = serverNonceBytes.toString("base64url");
          const transcript = encodeHandshakeTranscript({
            protocol: COMPANION_E2EE_PROTOCOL,
            clientNonce: hello.clientNonceBytes,
            serverNonce: serverNonceBytes,
            clientEphPubKey: clientEphWireBytes,
            serverEphPubKey: serverEcdh.publicKeyRaw,
          });
          const signature = signTranscript(this.hostPrivateKey, transcript);
          const keys = deriveSessionKeys(sharedSecret, transcript);
          const channel = new E2eeBoxChannel({
            sendKey: keys.s2cKey,
            recvKey: keys.c2sKey,
            requireExactSeq: true,
          });

          const serverHello: E2eeServerHelloFrame = {
            t: "e2ee.serverHello",
            protocol: COMPANION_E2EE_PROTOCOL,
            hostId: this.options.hostIdentity.hostId,
            serverNonce,
            serverEphPubKey: serverEcdh.publicKeyBase64Url,
            hostPubKey: this.options.hostIdentity.hostPublicKeyBase64Url,
            signature: signature.toString("base64url"),
          };
          rawWs.send(JSON.stringify(serverHello));
          state = {
            phase: "await_auth",
            clientNonce: hello.clientNonce,
            serverNonce,
            clientEphPubKey: hello.clientEphPubKey,
            serverEphPubKey: serverEcdh.publicKeyBase64Url,
            transcript,
            channel,
            routeHintKeyHex: keys.routeHintKeyHex,
          };
        } catch {
          failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        }
        return;
      }

      const boxFrame = parseBoxFrame(parsed);
      if (!boxFrame) {
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, "Encrypted e2ee.box frame required");
        return;
      }

      let plaintext: Buffer;
      try {
        plaintext = state.channel.open(
          { seq: boxFrame.seq, iv: boxFrame.iv, ct: boxFrame.ct },
          E2EE_BOX_AAD,
        );
      } catch (err) {
        const reason =
          (err as E2eeCryptoError | undefined)?.code === "REPLAY_DETECTED"
            ? "E2EE replay detected"
            : "E2EE frame authentication failed";
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, reason);
        return;
      }

      if (state.phase === "authenticated") {
        state.virtualWs.emit("message", plaintext);
        return;
      }

      let authJson: unknown;
      try {
        authJson = JSON.parse(plaintext.toString("utf8"));
      } catch {
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        return;
      }
      const auth = parseAuthPayload(authJson);
      if (!auth) {
        failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        return;
      }

      const nowMs = this.now();
      let device: PairedDeviceRecord;
      let routeHintKeyHex: string | undefined;
      let pairedTicketId: string | undefined;

      if (auth.t === "e2ee.auth.pair") {
        const result = this.options.devicePairing.redeemAndRegisterE2eeDevice({
          ticketId: auth.ticketId,
          ticketSecret: auth.ticketSecret,
          deviceName: auth.deviceName,
          publicKeySpkiBase64Url: auth.devicePubKey,
          routeHintKeyHex: state.routeHintKeyHex,
          nowMs,
        });
        if (!result.ok) {
          if (result.reason === "storage_error") {
            failAndClose(1011, "Temporary storage error");
          } else {
            if (rawWs.readyState === 1) {
              const rejectedPayload: E2eeServerAuthRejectedPayload = {
                t: "e2ee.auth.rejected",
                hostId: this.options.hostIdentity.hostId,
                reason: result.message,
              };
              try {
                const box = state.channel.seal(JSON.stringify(rejectedPayload), E2EE_BOX_AAD);
                rawWs.send(serializeBoxFrame(box.seq, box.iv, box.ct));
              } catch {
                // Best-effort encrypted rejection notice before closing the WebSocket.
              }
            }
            failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, result.message);
          }
          return;
        }
        device = result.device;
        routeHintKeyHex = result.routeHintKeyHex;
        pairedTicketId = result.ticketId;
      } else {
        if (
          auth.hostId !== this.options.hostIdentity.hostId ||
          auth.clientNonce !== state.clientNonce ||
          auth.serverNonce !== state.serverNonce
        ) {
          failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
          return;
        }
        try {
          const inspected = this.options.devicePairing.inspectE2eeDeviceForResume(
            auth.deviceId,
            nowMs,
          );
          if (inspected.status !== "active") {
            if (inspected.status === "revoked_or_expired") {
              if (rawWs.readyState === 1) {
                const revokedPayload: E2eeServerRevokedPayload = {
                  t: "e2ee.revoked",
                  hostId: this.options.hostIdentity.hostId,
                  deviceId: auth.deviceId,
                  reason: WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
                };
                try {
                  const box = state.channel.seal(JSON.stringify(revokedPayload), E2EE_BOX_AAD);
                  rawWs.send(serializeBoxFrame(box.seq, box.iv, box.ct));
                } catch {
                  // Best-effort encrypted revocation notice before closing the WebSocket.
                }
              }
              failAndClose(WS_CLOSE_DEVICE_TOKEN_REVOKED, WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON);
            } else {
              failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
            }
            return;
          }
          const row = inspected.row;
          if (!row.publicKeySpki) {
            failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
            return;
          }
          const devicePublicKey = this.getCachedDevicePublicKey(row.publicKeySpki);
          if (!verifyTranscript(devicePublicKey, state.transcript, auth.signature)) {
            failAndClose(WS_CLOSE_REMOTE_AUTH_REQUIRED, "Invalid device signature");
            return;
          }
          this.options.devicePairing.touchDevice(row.id, nowMs);
          device = {
            id: row.id,
            deviceName: row.deviceName,
            scope: row.scope,
            tokenPrefix: row.tokenPrefix,
            authMethod: "e2ee_key",
            ...(row.publicKeyFingerprint ? { publicKeyFingerprint: row.publicKeyFingerprint } : {}),
            createdAt: row.createdAt,
            expiresAt: row.expiresAt,
            lastUsedAt: nowMs,
            revokedAt: row.revokedAt,
          };
        } catch {
          failAndClose(1011, "Temporary storage error");
          return;
        }
      }

      clearTimeout(handshakeTimer);
      detachPreAuthGuard();
      const authOk: E2eeServerAuthOkPayload = {
        t: "e2ee.auth.ok",
        hostId: this.options.hostIdentity.hostId,
        hostName: this.options.getHostName(),
        deviceId: device.id,
        deviceName: device.deviceName,
        scope: device.scope,
        publicKeyFingerprint: device.publicKeyFingerprint ?? "",
        ...(routeHintKeyHex !== undefined ? { routeHintKeyHex } : {}),
        routes: this.options.getActiveRoutes(),
      };
      const virtualWs = new VirtualE2eeWebSocket(
        rawWs,
        state.channel,
        this.options.hostIdentity.hostId,
        device.id,
      );
      state = {
        phase: "authenticated",
        virtualWs,
        channel: state.channel,
      };
      virtualWs.send(JSON.stringify(authOk));
      detachGatewayClient = this.options.attachClient(
        virtualWs as unknown as WebSocket,
        {
          mode: "remote",
          scope: device.scope,
          deviceId: device.id,
          deviceName: device.deviceName,
        },
        { deliveryTransport: "e2ee" },
      );
      if (pairedTicketId !== undefined) {
        this.options.onDevicePaired?.(device, pairedTicketId);
      }
    });
  }
}
