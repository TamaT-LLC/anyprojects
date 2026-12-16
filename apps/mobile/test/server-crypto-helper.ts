import {
  COMPANION_E2EE_PROTOCOL,
  type CompanionRouteEndpoint,
  type E2eeBoxFrame,
  type E2eeClientHelloFrame,
  type E2eePairAuthPayload,
  type E2eeResumeAuthPayload,
  type E2eeServerAuthOkPayload,
  type E2eeServerAuthRejectedPayload,
  type E2eeServerHelloFrame,
  type EncryptedRouteHintEnvelope,
} from "@anyprojects/contracts";
import {
  buildSequenceIv,
  bytesToHex,
  decodeBase64Url,
  encodeBase64Url,
  encodeHandshakeTranscript,
  hexToBytes,
  type WebSocketLike,
} from "../src/e2ee-transport.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const E2EE_BOX_AAD = TEXT_ENCODER.encode("ap-e2ee-v1:box");
const ROUTE_HINT_AAD = TEXT_ENCODER.encode("ap-e2ee-v1:route-hint");
const INFO_C2S = TEXT_ENCODER.encode("ap-e2ee-v1:c2s");
const INFO_S2C = TEXT_ENCODER.encode("ap-e2ee-v1:s2c");
const INFO_ROUTE_HINT = TEXT_ENCODER.encode("ap-e2ee-v1:route-hint");

export interface TestHostIdentity {
  readonly hostId: string;
  readonly hostName: string;
  readonly hostPubKey: string;
  readonly hostKeyFingerprint: string;
  readonly signingPrivateKey: CryptoKey;
}

export async function createTestHostIdentity(
  hostId = "01JABCDEF0123456789ABCDEFG",
  hostName = "Test Mac Studio",
): Promise<TestHostIdentity> {
  const subtle = globalThis.crypto.subtle;
  const kp = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const spki = new Uint8Array(await subtle.exportKey("spki", kp.publicKey));
  const fp = new Uint8Array(await subtle.digest("SHA-256", spki));
  return {
    hostId,
    hostName,
    hostPubKey: encodeBase64Url(spki),
    hostKeyFingerprint: bytesToHex(fp),
    signingPrivateKey: kp.privateKey,
  };
}

export async function sealRouteHintWithWebCrypto(
  routeHintKeyHex: string,
  hostId: string,
  payload: unknown,
): Promise<EncryptedRouteHintEnvelope> {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey("raw", hexToBytes(routeHintKeyHex), "AES-GCM", false, [
    "encrypt",
  ]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: ROUTE_HINT_AAD },
      key,
      TEXT_ENCODER.encode(JSON.stringify(payload)),
    ),
  );
  return {
    v: 1,
    hostId,
    iv: encodeBase64Url(iv),
    ct: encodeBase64Url(ct),
  };
}

export interface TestE2eeServerBehavior {
  readonly overrideServerHello?: (hello: E2eeServerHelloFrame) => E2eeServerHelloFrame;
  readonly onAppMessage?: (
    plaintext: string,
    serverSend: (text: string) => Promise<void>,
    rawSend: (rawFrame: string) => void,
    closeSocket: (code: number, reason: string) => void,
  ) => Promise<void> | void;
  readonly expectedTicketId?: string;
  readonly expectedTicketSecret?: string;
  readonly routes?: readonly CompanionRouteEndpoint[];
}

export interface TestE2eeServerSession {
  readonly socket: WebSocketLike;
  readonly getRecordedDevicePubKey: () => string | null;
  readonly getRecordedAuthModes: () => readonly string[];
  readonly getSentRawFrames: () => readonly string[];
  readonly getClientCloseCalls: () => readonly {
    readonly code?: number;
    readonly reason?: string;
  }[];
  readonly closeFromServer: (code: number, reason: string) => void;
  readonly sendRawFromServer: (raw: string) => void;
  readonly sendEncryptedFromServer: (plaintext: string) => Promise<void>;
}

/**
 * Self-contained WebCrypto E2EE server simulator matching `apps/server/src/remote/e2ee-crypto.ts`
 * byte-for-byte for testing `apps/mobile` without importing `apps/server/**`.
 */
export function createMockE2eeServerSocketFactory(
  identity: TestHostIdentity,
  behavior: TestE2eeServerBehavior = {},
): {
  readonly createRawSocket: (url: string) => WebSocketLike;
  readonly sessions: TestE2eeServerSession[];
  readonly connectedUrls: string[];
  readonly registeredDevices: Map<string, string>;
} {
  const sessions: TestE2eeServerSession[] = [];
  const connectedUrls: string[] = [];
  const registeredDevices = new Map<string, string>();
  const routeHintKeyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const routeHintKeyHex = bytesToHex(routeHintKeyBytes);
  const routes: readonly CompanionRouteEndpoint[] = behavior.routes ?? [
    { kind: "lan", wsUrl: "ws://192.168.1.50:39810/ws", label: "Home Wi-Fi" },
    { kind: "tailscale", wsUrl: "wss://mac.tail1234.ts.net/ws", label: "Tailscale" },
  ];

  const createRawSocket = (url: string): WebSocketLike => {
    connectedUrls.push(url);
    let readyState = 0;
    let c2sKey: CryptoKey | null = null;
    let s2cKey: CryptoKey | null = null;
    let expectedClientSeq = 0n;
    let nextServerSeq = 0n;
    let lastClientNonce = "";
    let lastServerNonce = "";
    let lastClientEphPubKey = "";
    let lastServerEphPubKey = "";
    let recordedDevicePubKey: string | null = null;
    const recordedAuthModes: string[] = [];
    const sentRawFrames: string[] = [];
    const clientCloseCalls: { readonly code?: number; readonly reason?: string }[] = [];
    let chain: Promise<void> = Promise.resolve();

    const sendRaw = (raw: string): void => {
      if (readyState !== 1) {
        return;
      }
      sentRawFrames.push(raw);
      rawSocket.onmessage?.({ data: raw } as MessageEvent);
    };

    const sendEncrypted = async (plaintext: string): Promise<void> => {
      if (!s2cKey || readyState !== 1) {
        return;
      }
      const subtle = globalThis.crypto.subtle;
      const seq = nextServerSeq;
      const iv = buildSequenceIv(seq);
      const ct = new Uint8Array(
        await subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: E2EE_BOX_AAD },
          s2cKey,
          TEXT_ENCODER.encode(plaintext),
        ),
      );
      nextServerSeq = seq + 1n;
      const frame: E2eeBoxFrame = {
        t: "e2ee.box",
        seq: Number(seq),
        iv: encodeBase64Url(iv),
        ct: encodeBase64Url(ct),
      };
      sendRaw(JSON.stringify(frame));
    };

    const closeFromServer = (code: number, reason: string): void => {
      if (readyState === 3) {
        return;
      }
      readyState = 3;
      rawSocket.onclose?.({ code, reason, wasClean: true } as CloseEvent);
    };

    const openBox = async (box: E2eeBoxFrame): Promise<string> => {
      if (!c2sKey) {
        throw new Error("missing c2sKey");
      }
      const seqBig = BigInt(box.seq);
      if (seqBig !== expectedClientSeq) {
        throw new Error(`unexpected client seq ${box.seq}, expected ${expectedClientSeq}`);
      }
      const iv = buildSequenceIv(seqBig);
      if (box.iv !== encodeBase64Url(iv)) {
        throw new Error(`unexpected client iv for seq ${box.seq}`);
      }
      const plaintextBuf = await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: E2EE_BOX_AAD },
        c2sKey,
        decodeBase64Url(box.ct),
      );
      expectedClientSeq = seqBig + 1n;
      return TEXT_DECODER.decode(new Uint8Array(plaintextBuf));
    };

    const handleClientMessage = async (data: string): Promise<void> => {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      if (parsed["t"] === "e2ee.clientHello") {
        const clientHello = parsed as unknown as E2eeClientHelloFrame;
        const subtle = globalThis.crypto.subtle;
        const serverNonce = globalThis.crypto.getRandomValues(new Uint8Array(32));
        const serverEcdh = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
          "deriveBits",
        ]);
        const serverEphRaw = new Uint8Array(await subtle.exportKey("raw", serverEcdh.publicKey));
        lastClientNonce = clientHello.clientNonce;
        lastServerNonce = encodeBase64Url(serverNonce);
        lastClientEphPubKey = clientHello.clientEphPubKey;
        lastServerEphPubKey = encodeBase64Url(serverEphRaw);

        const transcript = encodeHandshakeTranscript({
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce: lastClientNonce,
          serverNonce: lastServerNonce,
          clientEphPubKey: lastClientEphPubKey,
          serverEphPubKey: lastServerEphPubKey,
        });

        const sig = new Uint8Array(
          await subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            identity.signingPrivateKey,
            transcript,
          ),
        );

        const clientEphKey = await subtle.importKey(
          "raw",
          decodeBase64Url(clientHello.clientEphPubKey),
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const sharedBits = new Uint8Array(
          await subtle.deriveBits(
            { name: "ECDH", public: clientEphKey },
            serverEcdh.privateKey,
            256,
          ),
        );
        const salt = await subtle.digest("SHA-256", transcript);
        const baseKey = await subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
        c2sKey = await subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt, info: INFO_C2S },
          baseKey,
          { name: "AES-GCM", length: 256 },
          false,
          ["decrypt"],
        );
        s2cKey = await subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt, info: INFO_S2C },
          baseKey,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt"],
        );
        // Derive route-hint key too to assert parity if needed.
        await subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt, info: INFO_ROUTE_HINT },
          baseKey,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt"],
        );

        let hello: E2eeServerHelloFrame = {
          t: "e2ee.serverHello",
          protocol: COMPANION_E2EE_PROTOCOL,
          hostId: identity.hostId,
          serverNonce: lastServerNonce,
          serverEphPubKey: lastServerEphPubKey,
          hostPubKey: identity.hostPubKey,
          signature: encodeBase64Url(sig),
        };
        if (behavior.overrideServerHello) {
          hello = behavior.overrideServerHello(hello);
        }
        sendRaw(JSON.stringify(hello));
        return;
      }

      if (parsed["t"] === "e2ee.box") {
        const box = parsed as unknown as E2eeBoxFrame;
        const isAuthFrame = box.seq === 0 && expectedClientSeq === 0n;
        const plaintext = await openBox(box);
        if (isAuthFrame) {
          const auth = JSON.parse(plaintext) as E2eePairAuthPayload | E2eeResumeAuthPayload;
          recordedAuthModes.push(auth.t);
          if (auth.t === "e2ee.auth.pair") {
            if (
              behavior.expectedTicketId !== undefined &&
              auth.ticketId !== behavior.expectedTicketId
            ) {
              const rejected: E2eeServerAuthRejectedPayload = {
                t: "e2ee.auth.rejected",
                hostId: identity.hostId,
                reason: "invalid ticket",
              };
              await sendEncrypted(JSON.stringify(rejected));
              closeFromServer(4401, "invalid ticket");
              return;
            }
            if (
              behavior.expectedTicketSecret !== undefined &&
              auth.ticketSecret !== behavior.expectedTicketSecret
            ) {
              const rejected: E2eeServerAuthRejectedPayload = {
                t: "e2ee.auth.rejected",
                hostId: identity.hostId,
                reason: "invalid ticket secret",
              };
              await sendEncrypted(JSON.stringify(rejected));
              closeFromServer(4401, "invalid ticket secret");
              return;
            }
            const deviceId = "dev_test_01";
            recordedDevicePubKey = auth.devicePubKey;
            registeredDevices.set(deviceId, auth.devicePubKey);
            const ok: E2eeServerAuthOkPayload = {
              t: "e2ee.auth.ok",
              hostId: identity.hostId,
              hostName: identity.hostName,
              deviceId,
              deviceName: auth.deviceName,
              scope: "supervisor",
              publicKeyFingerprint: identity.hostKeyFingerprint,
              routeHintKeyHex,
              routes,
            };
            await sendEncrypted(JSON.stringify(ok));
            return;
          }

          if (auth.t === "e2ee.auth.resume") {
            const devPubSpki = registeredDevices.get(auth.deviceId);
            if (!devPubSpki) {
              closeFromServer(4403, "device revoked");
              return;
            }
            const subtle = globalThis.crypto.subtle;
            const verifyKey = await subtle.importKey(
              "spki",
              decodeBase64Url(devPubSpki),
              { name: "ECDSA", namedCurve: "P-256" },
              false,
              ["verify"],
            );
            const transcript = encodeHandshakeTranscript({
              protocol: COMPANION_E2EE_PROTOCOL,
              clientNonce: lastClientNonce,
              serverNonce: lastServerNonce,
              clientEphPubKey: lastClientEphPubKey,
              serverEphPubKey: lastServerEphPubKey,
            });
            const valid = await subtle.verify(
              { name: "ECDSA", hash: "SHA-256" },
              verifyKey,
              decodeBase64Url(auth.signature),
              transcript,
            );
            if (!valid) {
              closeFromServer(4401, "invalid device signature");
              return;
            }
            const ok: E2eeServerAuthOkPayload = {
              t: "e2ee.auth.ok",
              hostId: identity.hostId,
              hostName: identity.hostName,
              deviceId: auth.deviceId,
              deviceName: "Test iPhone",
              scope: "supervisor",
              publicKeyFingerprint: identity.hostKeyFingerprint,
              routes,
            };
            await sendEncrypted(JSON.stringify(ok));
            return;
          }
        }

        await behavior.onAppMessage?.(plaintext, sendEncrypted, sendRaw, closeFromServer);
      }
    };

    const rawSocket: WebSocketLike = {
      get readyState() {
        return readyState;
      },
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(data: string) {
        chain = chain
          .then(() => handleClientMessage(data))
          .catch(() => closeFromServer(1008, "server protocol error"));
      },
      close(code?: number, reason?: string) {
        clientCloseCalls.push({
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
        if (readyState === 3) {
          return;
        }
        readyState = 3;
        rawSocket.onclose?.({
          code: code ?? 1000,
          reason: reason ?? "",
          wasClean: true,
        } as CloseEvent);
      },
    };

    sessions.push({
      socket: rawSocket,
      getRecordedDevicePubKey: () => recordedDevicePubKey,
      getRecordedAuthModes: () => recordedAuthModes,
      getSentRawFrames: () => sentRawFrames,
      getClientCloseCalls: () => clientCloseCalls,
      closeFromServer,
      sendRawFromServer: sendRaw,
      sendEncryptedFromServer: sendEncrypted,
    });

    queueMicrotask(() => {
      if (readyState === 0) {
        readyState = 1;
        rawSocket.onopen?.({ type: "open" } as Event);
      }
    });

    return rawSocket;
  };

  return {
    createRawSocket,
    sessions,
    connectedUrls,
    registeredDevices,
  };
}
