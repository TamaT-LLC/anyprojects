import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import {
  COMPANION_E2EE_PROTOCOL,
  type CompanionRouteEndpoint,
  type E2eeBoxFrame,
  type E2eeClientHelloFrame,
  type E2eePairAuthPayload,
  type E2eeResumeAuthPayload,
  type E2eeServerAuthOkPayload,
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
  deriveSessionKeys,
  E2EE_BOX_AAD,
  E2eeBoxChannel,
  type E2eeCryptoError,
  encodeHandshakeTranscript,
  generateEphemeralEcdhKeyPair,
  type HostIdentity,
  signTranscript,
  verifyTranscript,
} from "./e2ee-crypto.js";
import type { DevicePairingService } from "./pairing.js";

const DEFAULT_LAN_PORT = 43121;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_ATTEMPTS = 30;
const MAX_RATE_LIMIT_IPS = 4_096;
const MIN_NONCE_BYTES = 16;
const MAX_NONCE_BYTES = 64;
const SERVER_NONCE_BYTES = 32;

export type ExternalClientAttacher = (ws: WebSocket, authContext: RemoteAuthContext) => () => void;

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

class VirtualE2eeWebSocket extends EventEmitter {
  private readonly rawWs: WebSocket;
  private readonly channel: E2eeBoxChannel;
  private readonly hostId: string;
  private readonly deviceId: string;

  constructor(rawWs: WebSocket, channel: E2eeBoxChannel, hostId: string, deviceId: string) {
    super();
    this.rawWs = rawWs;
    this.channel = channel;
    this.hostId = hostId;
    this.deviceId = deviceId;
  }

  get readyState(): number {
    return this.rawWs.readyState;
  }

  get bufferedAmount(): number {
    return this.rawWs.bufferedAmount;
  }

  send(data: string | Uint8Array): void {
    if (this.rawWs.readyState !== 1) {
      return;
    }
    const plaintext = typeof data === "string" ? data : Buffer.from(data);
    const box = this.channel.seal(plaintext, E2EE_BOX_AAD);
    const frame: E2eeBoxFrame = {
      t: "e2ee.box",
      seq: box.seq,
      iv: box.iv,
      ct: box.ct,
    };
    this.rawWs.send(JSON.stringify(frame));
  }

  close(code?: number, reason?: string): void {
    if (code === WS_CLOSE_DEVICE_TOKEN_REVOKED && this.rawWs.readyState === 1) {
      const revokedPayload: E2eeServerRevokedPayload = {
        t: "e2ee.revoked",
        hostId: this.hostId,
        deviceId: this.deviceId,
        reason: reason ?? WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
      };
      try {
        this.send(JSON.stringify(revokedPayload));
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

function parseClientHello(value: unknown): E2eeClientHelloFrame | null {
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
  const nonceBytes = Buffer.from(value["clientNonce"], "base64url");
  if (nonceBytes.length < MIN_NONCE_BYTES || nonceBytes.length > MAX_NONCE_BYTES) {
    return null;
  }
  return {
    t: "e2ee.clientHello",
    protocol: COMPANION_E2EE_PROTOCOL,
    clientNonce: value["clientNonce"],
    clientEphPubKey: value["clientEphPubKey"],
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
  private readonly lanHost: string;
  private readonly defaultLanPort: number;
  private readonly requestedTunnelPort: number;

  private readonly rateBuckets = new Map<string, RateLimitBucket>();
  private readonly activeSockets = new Set<WebSocket>();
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
    this.lanHost = options.lanHost ?? "0.0.0.0";
    this.defaultLanPort = options.defaultLanPort ?? DEFAULT_LAN_PORT;
    this.requestedTunnelPort = options.tunnelPort ?? 0;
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
    const wss = new WebSocketServer({ noServer: true });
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
      const ip = extractClientIp(req);
      if (!this.allowHandshakeAttempt(ip)) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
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

    const handshakeTimer = setTimeout(() => {
      if (state.phase !== "authenticated") {
        closing = true;
        rawWs.close(WS_CLOSE_REMOTE_AUTH_REQUIRED, "E2EE handshake timeout");
      }
    }, this.handshakeTimeoutMs);
    handshakeTimer.unref();

    const failAndClose = (code: number, reason: string) => {
      closing = true;
      clearTimeout(handshakeTimer);
      try {
        rawWs.close(code, reason);
      } catch {
        rawWs.terminate();
      }
    };

    rawWs.on("pong", () => {
      if (state.phase === "authenticated") {
        state.virtualWs.emit("pong");
      }
    });

    rawWs.on("close", (code, reason) => {
      closing = true;
      clearTimeout(handshakeTimer);
      this.activeSockets.delete(rawWs);
      if (state.phase === "authenticated") {
        state.virtualWs.emit("close", code, reason);
      }
      detachGatewayClient?.();
      detachGatewayClient = null;
    });

    rawWs.on("error", (err) => {
      closing = true;
      clearTimeout(handshakeTimer);
      this.activeSockets.delete(rawWs);
      if (state.phase === "authenticated") {
        state.virtualWs.emit("error", err);
      }
      detachGatewayClient?.();
      detachGatewayClient = null;
    });

    rawWs.on("message", (raw) => {
      if (closing) {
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
          const serverEcdh = generateEphemeralEcdhKeyPair();
          const sharedSecret = serverEcdh.computeSharedSecret(hello.clientEphPubKey);
          const serverNonce = randomBytes(SERVER_NONCE_BYTES).toString("base64url");
          const transcript = encodeHandshakeTranscript({
            protocol: COMPANION_E2EE_PROTOCOL,
            clientNonce: hello.clientNonce,
            serverNonce,
            clientEphPubKey: hello.clientEphPubKey,
            serverEphPubKey: serverEcdh.publicKeyBase64Url,
          });
          const signature = signTranscript(
            this.options.hostIdentity.hostPrivateKeyPkcs8Base64Url,
            transcript,
          );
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
          const row = this.options.devicePairing.getActiveE2eeDevice(auth.deviceId, nowMs);
          if (!row?.publicKeySpki) {
            if (this.options.devicePairing.isDeviceRevokedOrExpired(auth.deviceId, nowMs)) {
              if (rawWs.readyState === 1) {
                const revokedPayload: E2eeServerRevokedPayload = {
                  t: "e2ee.revoked",
                  hostId: this.options.hostIdentity.hostId,
                  deviceId: auth.deviceId,
                  reason: WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
                };
                try {
                  const box = state.channel.seal(JSON.stringify(revokedPayload), E2EE_BOX_AAD);
                  const frame: E2eeBoxFrame = {
                    t: "e2ee.box",
                    seq: box.seq,
                    iv: box.iv,
                    ct: box.ct,
                  };
                  rawWs.send(JSON.stringify(frame));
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
          if (!verifyTranscript(row.publicKeySpki, state.transcript, auth.signature)) {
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
      detachGatewayClient = this.options.attachClient(virtualWs as unknown as WebSocket, {
        mode: "remote",
        scope: device.scope,
        deviceId: device.id,
        deviceName: device.deviceName,
      });
      if (pairedTicketId !== undefined) {
        this.options.onDevicePaired?.(device, pairedTicketId);
      }
    });
  }
}
