import {
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeClientHelloFrame,
  type E2eePairAuthPayload,
  type E2eeResumeAuthPayload,
  type E2eeServerAuthOkPayload,
  type E2eeServerAuthRejectedPayload,
  type E2eeServerHelloFrame,
  type E2eeServerRevokedPayload,
  type EncryptedRouteHintEnvelope,
  type PushPlatform,
} from "@anyprojects/contracts";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export const E2EE_PROTOCOL_ID = COMPANION_E2EE_PROTOCOL;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

const INFO_C2S = TEXT_ENCODER.encode("ap-e2ee-v1:c2s");
const INFO_S2C = TEXT_ENCODER.encode("ap-e2ee-v1:s2c");
const INFO_ROUTE_HINT = TEXT_ENCODER.encode("ap-e2ee-v1:route-hint");
const E2EE_BOX_AAD = TEXT_ENCODER.encode("ap-e2ee-v1:box");
const ROUTE_HINT_AAD = TEXT_ENCODER.encode("ap-e2ee-v1:route-hint");

const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const P256_RAW_PUBKEY_BYTES = 65;
const P256_SPKI_PUBKEY_BYTES = 91;
const P256_ECDSA_RAW_SIG_BYTES = 64;
const NONCE_BYTES = 32;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;
const WS_CLOSE_E2EE_PROTOCOL_ERROR = 4400;
const WS_CLOSE_REMOTE_REVOKED = 4403;
export const WS_CLOSE_LOCAL_BIOMETRIC_REQUIRED = 4404;
const WS_CLOSE_REASON_MAX_BYTES = 123;

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();
const HEX_LUT: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);
const PRE_PARSED_FRAME_SYMBOL = Symbol.for("anyprojects.ws.preParsedFrame");

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const P256_SPKI_PREFIX = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

export type E2eeTransportErrorCode =
  | "INVALID_KEY"
  | "INVALID_INPUT"
  | "HOST_KEY_MISMATCH"
  | "HOST_ID_MISMATCH"
  | "SIGNATURE_INVALID"
  | "REPLAY_DETECTED"
  | "IV_MISMATCH"
  | "DECRYPTION_FAILED"
  | "HANDSHAKE_FAILED"
  | "HANDSHAKE_TIMEOUT";

export class E2eeTransportError extends Error {
  readonly code: E2eeTransportErrorCode;
  readonly closeCode?: number;
  readonly authPhaseRejected?: boolean;
  readonly afterAuthOk?: boolean;

  constructor(
    code: E2eeTransportErrorCode,
    message: string,
    meta?: {
      readonly closeCode?: number;
      readonly authPhaseRejected?: boolean;
      readonly afterAuthOk?: boolean;
    },
  ) {
    super(message);
    this.name = "E2eeTransportError";
    this.code = code;
    if (meta?.closeCode !== undefined) {
      this.closeCode = meta.closeCode;
    }
    if (meta?.authPhaseRejected !== undefined) {
      this.authPhaseRejected = meta.authPhaseRejected;
    }
    if (meta?.afterAuthOk !== undefined) {
      this.afterAuthOk = meta.afterAuthOk;
    }
  }
}

export interface DeviceSigningIdentity {
  readonly keyPair: CryptoKeyPair;
  readonly publicKeySpkiBase64Url: string;
  readonly publicKeyFingerprintHex: string;
}

export interface HandshakeTranscriptInput {
  readonly protocol?: string;
  readonly clientNonce: Uint8Array | string;
  readonly serverNonce: Uint8Array | string;
  readonly clientEphPubKey: Uint8Array | string;
  readonly serverEphPubKey: Uint8Array | string;
}

export interface DerivedWebCryptoSessionKeys {
  readonly c2sKey: CryptoKey;
  readonly s2cKey: CryptoKey;
  readonly routeHintKeyBytes: Uint8Array<ArrayBuffer>;
  readonly routeHintKeyHex: string;
}

export type E2eeAuthMode =
  | {
      readonly kind: "pair";
      readonly ticketId: string;
      readonly ticketSecret: string;
      readonly deviceName: string;
      readonly devicePubKey: string;
      readonly platform?: PushPlatform;
    }
  | {
      readonly kind: "resume";
      readonly deviceId: string;
      readonly devicePrivateKey: CryptoKey;
    };

export interface E2eeSessionTarget {
  readonly hostId: string;
  readonly pinnedHostPubKey: string;
  readonly auth: E2eeAuthMode;
  readonly wsUrlOverride?: string;
  /** Optional tighter timeout (in ms) applied once the target socket starts connecting. */
  readonly handshakeTimeoutMs?: number;
}

export interface E2eeSocketFactoryOptions {
  readonly getSessionTarget: (
    requestedUrl: string,
  ) => E2eeSessionTarget | null | Promise<E2eeSessionTarget | null>;
  readonly createRawSocket?: (url: string) => WebSocketLike;
  readonly handshakeTimeoutMs?: number;
  readonly onAuthOk?:
    | ((payload: E2eeServerAuthOkPayload, target: E2eeSessionTarget, socketId?: number) => void)
    | ((
        payload: E2eeServerAuthOkPayload,
        target: E2eeSessionTarget,
        socketId?: number,
      ) => Promise<boolean | undefined>)
    | ((
        payload: E2eeServerAuthOkPayload,
        target: E2eeSessionTarget,
        socketId?: number,
      ) => Promise<void>);
  readonly onDecryptedMessage?: (
    plaintext: string,
    target: E2eeSessionTarget,
    socketId?: number,
    preParsed?: unknown,
  ) => unknown;
  readonly onSocketReady?: (
    sendPlaintext: (data: string) => void,
    forceReconnect: () => void,
    target: E2eeSessionTarget,
    socketId?: number,
  ) => void;
  readonly onSocketClosed?: (target: E2eeSessionTarget, socketId?: number) => void;
  readonly onRemoteRevoked?: (hostId: string, reason: string) => void;
  readonly onHandshakeError?: (
    err: Error,
    target: E2eeSessionTarget | null,
    socketId?: number,
  ) => void;
}

export type RouteHintEnvelopeInput =
  | EncryptedRouteHintEnvelope
  | {
      readonly v?: 1;
      readonly hostId?: string;
      readonly iv: string;
      readonly ct: string;
      readonly tag?: string;
    };

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new E2eeTransportError(
      "HANDSHAKE_FAILED",
      "WebCrypto SubtleCrypto is unavailable (requires a secure context)",
    );
  }
  return subtle;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) {
    return "";
  }
  const chunkSize = 0x6000; // multiple of 3 (24,576 bytes -> 32,768 chars)
  let out = "";
  for (let start = 0; start < len; start += chunkSize) {
    const end = Math.min(len, start + chunkSize);
    const charCodes: number[] = [];
    for (let i = start; i < end; i += 3) {
      const b0 = bytes[i] ?? 0;
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const n1 = b1 ?? 0;
      const n2 = b2 ?? 0;
      charCodes.push(
        BASE64URL_ALPHABET.charCodeAt(b0 >> 2),
        BASE64URL_ALPHABET.charCodeAt(((b0 & 0x03) << 4) | (n1 >> 4)),
      );
      if (b1 !== undefined) {
        charCodes.push(BASE64URL_ALPHABET.charCodeAt(((n1 & 0x0f) << 2) | (n2 >> 6)));
      }
      if (b2 !== undefined) {
        charCodes.push(BASE64URL_ALPHABET.charCodeAt(n2 & 0x3f));
      }
    }
    out += String.fromCharCode(...charCodes);
  }
  return out;
}

export function decodeBase64Url(input: string, label = "base64url"): Uint8Array<ArrayBuffer> {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  let end = input.length;
  if (input.endsWith("==")) {
    if (input.length % 4 !== 0) {
      throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
    }
    end -= 2;
  } else if (input.endsWith("=")) {
    if (input.length % 4 !== 0) {
      throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
    }
    end -= 1;
  }
  if (end === 0 || end % 4 === 1) {
    throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
  }

  const outLen = (end >> 2) * 3 + (end % 4 === 0 ? 0 : (end % 4) - 1);
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  let i = 0;
  for (; i + 4 <= end; i += 4) {
    const k0 = input.charCodeAt(i);
    const k1 = input.charCodeAt(i + 1);
    const k2 = input.charCodeAt(i + 2);
    const k3 = input.charCodeAt(i + 3);
    if ((k0 | k1 | k2 | k3) >= 128) {
      throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
    }
    const c0 = BASE64URL_LOOKUP[k0] ?? -1;
    const c1 = BASE64URL_LOOKUP[k1] ?? -1;
    const c2 = BASE64URL_LOOKUP[k2] ?? -1;
    const c3 = BASE64URL_LOOKUP[k3] ?? -1;
    if ((c0 | c1 | c2 | c3) < 0) {
      throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
    out[outIdx + 1] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    out[outIdx + 2] = ((c2 & 0x03) << 6) | c3;
    outIdx += 3;
  }

  const rem = end - i;
  if (rem === 2) {
    const k0 = input.charCodeAt(i);
    const k1 = input.charCodeAt(i + 1);
    const c0 = k0 < 128 ? (BASE64URL_LOOKUP[k0] ?? -1) : -1;
    const c1 = k1 < 128 ? (BASE64URL_LOOKUP[k1] ?? -1) : -1;
    if (c0 < 0 || c1 < 0 || (c1 & 0x0f) !== 0) {
      throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
  } else if (rem === 3) {
    const k0 = input.charCodeAt(i);
    const k1 = input.charCodeAt(i + 1);
    const k2 = input.charCodeAt(i + 2);
    const c0 = k0 < 128 ? (BASE64URL_LOOKUP[k0] ?? -1) : -1;
    const c1 = k1 < 128 ? (BASE64URL_LOOKUP[k1] ?? -1) : -1;
    const c2 = k2 < 128 ? (BASE64URL_LOOKUP[k2] ?? -1) : -1;
    if (c0 < 0 || c1 < 0 || c2 < 0 || (c2 & 0x03) !== 0) {
      throw new E2eeTransportError("INVALID_INPUT", `${label} must be valid base64url`);
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
    out[outIdx + 1] = ((c1 & 0x0f) << 4) | (c2 >> 2);
  }

  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_LUT[bytes[i] ?? 0];
  }
  return out;
}

export function hexToBytes(hex: string, label = "hex"): Uint8Array<ArrayBuffer> {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new E2eeTransportError("INVALID_KEY", `${label} must be valid even-length hex`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function constantTimeEqualStrings(a: string, b: string): boolean {
  return constantTimeEqual(TEXT_ENCODER.encode(a), TEXT_ENCODER.encode(b));
}

function copyToBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}

function resolveBytes(value: Uint8Array | string, label: string): Uint8Array<ArrayBuffer> {
  if (typeof value === "string") {
    return decodeBase64Url(value, label);
  }
  return copyToBuffer(value);
}

/**
 * Generates a non-extractable (`privateKey.extractable === false`) P-256 ECDSA device signing keypair.
 */
export async function generateDeviceSigningKeyPair(): Promise<DeviceSigningIdentity> {
  const subtle = getSubtle();
  const keyPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const spkiBytes = new Uint8Array(await subtle.exportKey("spki", keyPair.publicKey));
  const digest = new Uint8Array(await subtle.digest("SHA-256", spkiBytes));
  return {
    keyPair,
    publicKeySpkiBase64Url: encodeBase64Url(spkiBytes),
    publicKeyFingerprintHex: bytesToHex(digest),
  };
}

export async function computeSpkiFingerprintHex(spkiBase64Url: string): Promise<string> {
  const subtle = getSubtle();
  const spkiBytes = decodeBase64Url(spkiBase64Url, "publicKeySpki");
  const digest = new Uint8Array(await subtle.digest("SHA-256", spkiBytes));
  return bytesToHex(digest);
}

/**
 * Deterministic length-prefixed transcript encoding matching `apps/server/src/remote/e2ee-crypto.ts`
 * byte-for-byte: `uint32BE(len) || field` for `(protocol, clientNonce, serverNonce, clientEphPubKey, serverEphPubKey)`.
 */
export function encodeHandshakeTranscript(
  input: HandshakeTranscriptInput,
): Uint8Array<ArrayBuffer> {
  const parts: readonly Uint8Array[] = [
    TEXT_ENCODER.encode(input.protocol ?? E2EE_PROTOCOL_ID),
    resolveBytes(input.clientNonce, "clientNonce"),
    resolveBytes(input.serverNonce, "serverNonce"),
    resolveBytes(input.clientEphPubKey, "clientEphPubKey"),
    resolveBytes(input.serverEphPubKey, "serverEphPubKey"),
  ];
  let totalLength = 0;
  for (const part of parts) {
    totalLength += 4 + part.byteLength;
  }
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.byteLength, false);
    offset += 4;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function normalizePeerEcdhRawKey(peerPubKeyBase64Url: string): Uint8Array<ArrayBuffer> {
  const bytes = decodeBase64Url(peerPubKeyBase64Url, "serverEphPubKey");
  if (bytes.byteLength === P256_RAW_PUBKEY_BYTES && bytes[0] === 0x04) {
    return bytes;
  }
  if (
    bytes.byteLength === P256_SPKI_PUBKEY_BYTES &&
    constantTimeEqual(bytes.subarray(0, P256_SPKI_PREFIX.byteLength), P256_SPKI_PREFIX) &&
    bytes[P256_SPKI_PREFIX.byteLength] === 0x04
  ) {
    return copyToBuffer(bytes.subarray(P256_SPKI_PREFIX.byteLength));
  }
  throw new E2eeTransportError(
    "INVALID_KEY",
    "Peer ephemeral P-256 public key must be a 65-byte uncompressed point or 91-byte SPKI",
  );
}

export async function verifyHostTranscriptSignature(input: {
  readonly hostPubKeyBase64Url: string;
  readonly transcript: Uint8Array<ArrayBuffer>;
  readonly signatureBase64Url: string;
}): Promise<boolean> {
  const subtle = getSubtle();
  try {
    const spkiBytes = decodeBase64Url(input.hostPubKeyBase64Url, "hostPubKey");
    const sigBytes = decodeBase64Url(input.signatureBase64Url, "signature");
    if (sigBytes.byteLength !== P256_ECDSA_RAW_SIG_BYTES) {
      return false;
    }
    const verifyKey = await subtle.importKey(
      "spki",
      spkiBytes,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      sigBytes,
      input.transcript,
    );
  } catch {
    return false;
  }
}

export async function signTranscriptWithDeviceKey(
  devicePrivateKey: CryptoKey,
  transcript: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const subtle = getSubtle();
  const sig = new Uint8Array(
    await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, devicePrivateKey, transcript),
  );
  if (sig.byteLength !== P256_ECDSA_RAW_SIG_BYTES) {
    throw new E2eeTransportError(
      "INVALID_KEY",
      `Expected ${P256_ECDSA_RAW_SIG_BYTES}-byte P1363 signature, got ${sig.byteLength}`,
    );
  }
  return encodeBase64Url(sig);
}

export async function deriveE2eeSessionKeys(
  sharedSecretBits: Uint8Array<ArrayBuffer>,
  transcript: Uint8Array<ArrayBuffer>,
): Promise<DerivedWebCryptoSessionKeys> {
  const subtle = getSubtle();
  if (sharedSecretBits.byteLength !== 32) {
    throw new E2eeTransportError(
      "INVALID_KEY",
      `ECDH shared secret must be 32 bytes, got ${sharedSecretBits.byteLength}`,
    );
  }
  const salt = await subtle.digest("SHA-256", transcript);
  const baseKey = await subtle.importKey("raw", sharedSecretBits, "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  const [c2sKey, s2cKey, routeHintBits] = await Promise.all([
    subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: INFO_C2S },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    ),
    subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: INFO_S2C },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    ),
    subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: INFO_ROUTE_HINT }, baseKey, 256),
  ]);
  const routeHintKeyBytes = new Uint8Array(routeHintBits);
  return {
    c2sKey,
    s2cKey,
    routeHintKeyBytes,
    routeHintKeyHex: bytesToHex(routeHintKeyBytes),
  };
}

export function buildSequenceIv(seq: number | bigint): Uint8Array<ArrayBuffer> {
  const seqBig = typeof seq === "bigint" ? seq : BigInt(seq);
  if (seqBig < 0n || seqBig > 0xffff_ffff_ffff_ffffn) {
    throw new E2eeTransportError("INVALID_INPUT", "Sequence counter out of uint64 range");
  }
  const iv = new Uint8Array(GCM_IV_BYTES);
  const view = new DataView(iv.buffer);
  view.setBigUint64(4, seqBig, false);
  return iv;
}

/**
 * Bidirectional WebCrypto AES-256-GCM box channel enforcing strict monotonic sequence counters,
 * deterministic 12-byte IV binding, and serialized async crypto operations.
 */
export class E2eeWebCryptoBoxChannel {
  private readonly sendKey: CryptoKey;
  private readonly recvKey: CryptoKey;
  private readonly requireExactSeq: boolean;
  private nextSendSeq = 0n;
  private expectedRecvSeq = 0n;
  private sendQueue: Promise<unknown> = Promise.resolve();
  private recvQueue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    readonly sendKey: CryptoKey;
    readonly recvKey: CryptoKey;
    readonly requireExactSeq?: boolean;
  }) {
    this.sendKey = options.sendKey;
    this.recvKey = options.recvKey;
    this.requireExactSeq = options.requireExactSeq ?? true;
  }

  sealText(plaintext: string): Promise<E2eeBoxFrame> {
    const task = this.sendQueue.then(async (): Promise<E2eeBoxFrame> => {
      const subtle = getSubtle();
      const seq = this.nextSendSeq;
      if (seq > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new E2eeTransportError("INVALID_INPUT", "Sequence counter exceeds MAX_SAFE_INTEGER");
      }
      const iv = buildSequenceIv(seq);
      const encrypted = new Uint8Array(
        await subtle.encrypt(
          {
            name: "AES-GCM",
            iv,
            additionalData: E2EE_BOX_AAD,
          },
          this.sendKey,
          TEXT_ENCODER.encode(plaintext),
        ),
      );
      this.nextSendSeq = seq + 1n;
      return {
        t: "e2ee.box",
        seq: Number(seq),
        iv: encodeBase64Url(iv),
        ct: encodeBase64Url(encrypted),
      };
    });
    this.sendQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  openText(box: E2eeBoxFrame): Promise<string> {
    const task = this.recvQueue.then(async (): Promise<string> => {
      const subtle = getSubtle();
      if (typeof box.seq !== "number" || !Number.isSafeInteger(box.seq) || box.seq < 0) {
        throw new E2eeTransportError(
          "INVALID_INPUT",
          "Box seq must be a non-negative safe integer",
        );
      }
      const seqBig = BigInt(box.seq);
      if (
        seqBig < this.expectedRecvSeq ||
        (this.requireExactSeq && seqBig !== this.expectedRecvSeq)
      ) {
        throw new E2eeTransportError(
          "REPLAY_DETECTED",
          `Box sequence ${seqBig} rejected (expected ${this.requireExactSeq ? "exactly" : ">="} ${this.expectedRecvSeq})`,
        );
      }

      const expectedIv = buildSequenceIv(seqBig);
      const actualIv = decodeBase64Url(box.iv, "box.iv");
      if (actualIv.byteLength !== GCM_IV_BYTES || !constantTimeEqual(actualIv, expectedIv)) {
        throw new E2eeTransportError("IV_MISMATCH", "Box IV does not match expected sequence IV");
      }

      const ctAndTag = decodeBase64Url(box.ct, "box.ct");
      if (ctAndTag.byteLength < GCM_TAG_BYTES) {
        throw new E2eeTransportError(
          "DECRYPTION_FAILED",
          "Box ciphertext too short to contain GCM tag",
        );
      }

      let plaintextBytes: ArrayBuffer;
      try {
        plaintextBytes = await subtle.decrypt(
          {
            name: "AES-GCM",
            iv: expectedIv,
            additionalData: E2EE_BOX_AAD,
          },
          this.recvKey,
          ctAndTag,
        );
      } catch {
        throw new E2eeTransportError("DECRYPTION_FAILED", "AES-GCM authentication failed");
      }

      this.expectedRecvSeq = seqBig + 1n;
      try {
        return TEXT_DECODER.decode(new Uint8Array(plaintextBytes));
      } catch {
        throw new E2eeTransportError("INVALID_INPUT", "Decrypted box payload is not valid UTF-8");
      }
    });
    this.recvQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  getNextSendSeq(): bigint {
    return this.nextSendSeq;
  }

  getExpectedRecvSeq(): bigint {
    return this.expectedRecvSeq;
  }
}

/**
 * Decrypts `encryptedRoutesHint` from a push notification payload using `routeHintKeyHex`,
 * matching `sealRouteHint` / `openRouteHint` in `apps/server/src/remote/e2ee-crypto.ts` byte-for-byte.
 */
export async function openRouteHint<T = unknown>(
  routeHintKeyHex: string,
  envelope: RouteHintEnvelopeInput,
): Promise<T> {
  if (!HEX_64_RE.test(routeHintKeyHex)) {
    throw new E2eeTransportError("INVALID_KEY", "routeHintKeyHex must be 64 hex characters");
  }
  if (envelope.v !== undefined && envelope.v !== 1) {
    throw new E2eeTransportError(
      "INVALID_INPUT",
      `Unsupported route hint envelope version: ${String(envelope.v)}`,
    );
  }
  const iv = decodeBase64Url(envelope.iv, "envelope.iv");
  if (iv.byteLength !== GCM_IV_BYTES) {
    throw new E2eeTransportError(
      "INVALID_INPUT",
      `Route hint IV must be ${GCM_IV_BYTES} bytes, got ${iv.byteLength}`,
    );
  }

  const ctBytes = decodeBase64Url(envelope.ct, "envelope.ct");
  let combinedCtAndTag: Uint8Array<ArrayBuffer>;
  if ("tag" in envelope && envelope.tag !== undefined) {
    const tagBytes = decodeBase64Url(envelope.tag, "envelope.tag");
    if (tagBytes.byteLength !== GCM_TAG_BYTES) {
      throw new E2eeTransportError("DECRYPTION_FAILED", "Route hint tag must be 16 bytes");
    }
    combinedCtAndTag = new Uint8Array(ctBytes.byteLength + tagBytes.byteLength);
    combinedCtAndTag.set(ctBytes, 0);
    combinedCtAndTag.set(tagBytes, ctBytes.byteLength);
  } else {
    if (ctBytes.byteLength < GCM_TAG_BYTES) {
      throw new E2eeTransportError("DECRYPTION_FAILED", "Route hint ciphertext too short");
    }
    combinedCtAndTag = ctBytes;
  }

  const subtle = getSubtle();
  const key = await subtle.importKey(
    "raw",
    hexToBytes(routeHintKeyHex, "routeHintKeyHex"),
    "AES-GCM",
    false,
    ["decrypt"],
  );

  let decrypted: ArrayBuffer;
  try {
    decrypted = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: ROUTE_HINT_AAD,
      },
      key,
      combinedCtAndTag,
    );
  } catch {
    throw new E2eeTransportError("DECRYPTION_FAILED", "Route hint authentication failed");
  }

  let text: string;
  try {
    text = TEXT_DECODER.decode(new Uint8Array(decrypted));
  } catch {
    throw new E2eeTransportError(
      "INVALID_INPUT",
      "Decrypted route hint payload is not valid UTF-8",
    );
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new E2eeTransportError("INVALID_INPUT", "Decrypted route hint payload is not valid JSON");
  }
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseServerHelloFrame(value: unknown): E2eeServerHelloFrame | null {
  if (!isPlainRecord(value) || value["t"] !== "e2ee.serverHello") {
    return null;
  }
  const protocol = value["protocol"];
  const hostId = value["hostId"];
  const serverNonce = value["serverNonce"];
  const serverEphPubKey = value["serverEphPubKey"];
  const hostPubKey = value["hostPubKey"];
  const signature = value["signature"];
  if (
    protocol !== E2EE_PROTOCOL_ID ||
    typeof hostId !== "string" ||
    typeof serverNonce !== "string" ||
    typeof serverEphPubKey !== "string" ||
    typeof hostPubKey !== "string" ||
    typeof signature !== "string"
  ) {
    return null;
  }
  return {
    t: "e2ee.serverHello",
    protocol: E2EE_PROTOCOL_ID,
    hostId,
    serverNonce,
    serverEphPubKey,
    hostPubKey,
    signature,
  };
}

function parseBoxFrame(value: unknown): E2eeBoxFrame | null {
  if (!isPlainRecord(value) || value["t"] !== "e2ee.box") {
    return null;
  }
  const seq = value["seq"];
  const iv = value["iv"];
  const ct = value["ct"];
  if (typeof seq !== "number" || typeof iv !== "string" || typeof ct !== "string") {
    return null;
  }
  return { t: "e2ee.box", seq, iv, ct };
}

function parseServerAuthOkPayload(value: unknown): E2eeServerAuthOkPayload | null {
  if (!isPlainRecord(value) || value["t"] !== "e2ee.auth.ok") {
    return null;
  }
  const hostId = value["hostId"];
  const hostName = value["hostName"];
  const deviceId = value["deviceId"];
  const deviceName = value["deviceName"];
  const scope = value["scope"];
  const publicKeyFingerprint = value["publicKeyFingerprint"];
  const routeHintKeyHex = value["routeHintKeyHex"];
  const routes = value["routes"];
  if (
    typeof hostId !== "string" ||
    typeof hostName !== "string" ||
    typeof deviceId !== "string" ||
    typeof deviceName !== "string" ||
    (scope !== "supervisor" && scope !== "full") ||
    typeof publicKeyFingerprint !== "string" ||
    (routeHintKeyHex !== undefined && typeof routeHintKeyHex !== "string") ||
    !Array.isArray(routes)
  ) {
    return null;
  }
  return value as unknown as E2eeServerAuthOkPayload;
}

function parseServerAuthRejectedPayload(value: unknown): E2eeServerAuthRejectedPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  if (
    rec["t"] !== "e2ee.auth.rejected" ||
    typeof rec["hostId"] !== "string" ||
    typeof rec["reason"] !== "string"
  ) {
    return null;
  }
  return value as unknown as E2eeServerAuthRejectedPayload;
}

function parseServerRevokedPayload(value: unknown): E2eeServerRevokedPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  if (
    rec["t"] !== "e2ee.revoked" ||
    typeof rec["hostId"] !== "string" ||
    typeof rec["deviceId"] !== "string" ||
    typeof rec["reason"] !== "string"
  ) {
    return null;
  }
  return value as unknown as E2eeServerRevokedPayload;
}

function createCloseEvent(code: number, reason: string, wasClean: boolean): CloseEvent {
  if (typeof CloseEvent === "function") {
    return new CloseEvent("close", { code, reason, wasClean });
  }
  return { code, reason, wasClean } as unknown as CloseEvent;
}

function createMessageEvent(data: string, preParsed?: unknown): MessageEvent {
  const ev =
    typeof MessageEvent === "function"
      ? new MessageEvent("message", { data })
      : ({ data } as unknown as MessageEvent);
  if (preParsed !== undefined) {
    (ev as unknown as Record<symbol, unknown>)[PRE_PARSED_FRAME_SYMBOL] = preParsed;
  }
  return ev;
}

function createBasicEvent(type: string): Event {
  if (typeof Event === "function") {
    return new Event(type);
  }
  return { type } as unknown as Event;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (input.length === 0 || maxBytes <= 0) {
    return "";
  }
  let usedBytes = 0;
  let endIndex = 0;
  for (const ch of input) {
    const chBytes = TEXT_ENCODER.encode(ch).byteLength;
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    usedBytes += chBytes;
    endIndex += ch.length;
  }
  return input.slice(0, endIndex);
}

function safeCloseRawSocket(raw: WebSocketLike, code?: number, reason?: string): void {
  const validCode =
    code === 1000 ||
    (typeof code === "number" && Number.isInteger(code) && code >= 3000 && code <= 4999)
      ? code
      : undefined;
  const safeReason =
    validCode !== undefined && reason !== undefined
      ? truncateUtf8Bytes(reason, WS_CLOSE_REASON_MAX_BYTES)
      : undefined;
  try {
    if (validCode !== undefined) {
      raw.close(validCode, safeReason);
    } else {
      raw.close();
    }
  } catch {
    try {
      raw.close();
    } catch {
      // ignore fallback close error
    }
  }
}

/**
 * Creates a `WebSocketLike` factory implementing the `ap-e2ee-v1` E2EE handshake and
 * frame encryption/decryption transparently for `@anyprojects/web`'s `WorkspaceWsClient`.
 */
export function createE2eeSocketFactory(
  options: E2eeSocketFactoryOptions,
): (url: string) => WebSocketLike {
  const createRawSocket =
    options.createRawSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  let nextSocketId = 1;

  return (requestedUrl: string): WebSocketLike => {
    const socketId = nextSocketId;
    nextSocketId += 1;

    let targetOrPromise: E2eeSessionTarget | null | Promise<E2eeSessionTarget | null>;
    try {
      targetOrPromise = options.getSessionTarget(requestedUrl);
    } catch (syncErr: unknown) {
      targetOrPromise = Promise.reject(syncErr);
    }

    if (!isPromiseLike(targetOrPromise) && !targetOrPromise) {
      return createNoTargetClosedSocket();
    }

    const isAsyncTarget = isPromiseLike(targetOrPromise);
    let target: E2eeSessionTarget | null = isPromiseLike(targetOrPromise) ? null : targetOrPromise;
    let raw: WebSocketLike | null = null;
    let readyState = WS_CONNECTING;
    let handshakePhase: "hello" | "auth" | "draining" | "established" | "closed" = "hello";
    let established = false;
    let closedNotified = false;
    let handshakeErrorNotified = false;
    let revokedNotified = false;
    let authRejectedNotified = false;
    let rawCloseReceived = false;
    let authenticatedDeviceId: string | null = null;
    let wrapperCloseEmitted = false;
    let clientNonceBytes: Uint8Array<ArrayBuffer> | null = null;
    let clientNonceBase64Url = "";
    let clientEphPair: CryptoKeyPair | null = null;
    let clientEphPubBase64Url = "";
    let channel: E2eeWebCryptoBoxChannel | null = null;
    const handshakeAbort = new AbortController();
    const initialHandshakeDeadlineMs: number | null =
      handshakeTimeoutMs > 0 ? Date.now() + handshakeTimeoutMs : null;
    let timeoutSignal: AbortSignal | null = null;
    let handshakeDeadlineMs: number | null = null;
    let timerTightened = false;
    let pendingMessageChain: Promise<void> = Promise.resolve();

    const notifySocketClosedOnce = (): void => {
      if (!established || closedNotified || !target) {
        return;
      }
      closedNotified = true;
      options.onSocketClosed?.(target, socketId);
    };

    const notifyHandshakeErrorOnce = (err: Error): void => {
      if (handshakeErrorNotified) {
        return;
      }
      handshakeErrorNotified = true;
      options.onHandshakeError?.(err, target, socketId);
    };

    const emitWrapperCloseOnce = (code: number, reason: string, wasClean: boolean): void => {
      if (wrapperCloseEmitted) {
        return;
      }
      wrapperCloseEmitted = true;
      wrapper.onclose?.(createCloseEvent(code, reason, wasClean));
    };

    const clearHandshakeTimer = (): void => {
      handshakeAbort.abort();
      if (timeoutSignal) {
        timeoutSignal.removeEventListener("abort", onHandshakeTimeout);
        timeoutSignal = null;
      }
      handshakeDeadlineMs = null;
    };

    const armHandshakeTimer = (ms: number): void => {
      if (ms <= 0 || handshakeAbort.signal.aborted || typeof AbortSignal.timeout !== "function") {
        return;
      }
      if (timeoutSignal) {
        timeoutSignal.removeEventListener("abort", onHandshakeTimeout);
        timeoutSignal = null;
      }
      const nextSignal = AbortSignal.timeout(ms);
      timeoutSignal = nextSignal;
      handshakeDeadlineMs = Date.now() + ms;
      nextSignal.addEventListener("abort", onHandshakeTimeout, { once: true });
    };

    const failHandshake = (err: Error, closeCode = WS_CLOSE_E2EE_PROTOCOL_ERROR): void => {
      if (handshakePhase === "closed") {
        return;
      }
      handshakePhase = "closed";
      readyState = WS_CLOSED;
      clearHandshakeTimer();
      notifySocketClosedOnce();
      notifyHandshakeErrorOnce(err);
      if (raw) {
        safeCloseRawSocket(raw, closeCode, err.message);
      }
      wrapper.onerror?.(createBasicEvent("error"));
      emitWrapperCloseOnce(
        closeCode,
        truncateUtf8Bytes(err.message, WS_CLOSE_REASON_MAX_BYTES),
        false,
      );
    };

    const onHandshakeTimeout = (ev?: Event): void => {
      if (handshakeAbort.signal.aborted) {
        return;
      }
      if (ev?.target !== undefined && timeoutSignal !== null && ev.target !== timeoutSignal) {
        return;
      }
      if (handshakePhase !== "established" && handshakePhase !== "closed") {
        failHandshake(
          new E2eeTransportError("HANDSHAKE_TIMEOUT", "E2EE handshake timed out", {
            afterAuthOk: authenticatedDeviceId !== null,
          }),
          WS_CLOSE_E2EE_PROTOCOL_ERROR,
        );
      }
    };

    const wrapper: WebSocketLike = {
      get readyState() {
        return readyState;
      },
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(data: string) {
        if (!raw || readyState !== WS_OPEN || handshakePhase !== "established" || !channel) {
          return;
        }
        const activeChannel = channel;
        const activeRaw = raw;
        void activeChannel
          .sealText(data)
          .then((box) => {
            if (handshakePhase !== "established" || readyState !== WS_OPEN) {
              return;
            }
            activeRaw.send(JSON.stringify(box));
          })
          .catch((err: unknown) => {
            failHandshake(
              err instanceof Error ? err : new Error(String(err)),
              WS_CLOSE_E2EE_PROTOCOL_ERROR,
            );
          });
      },
      close(code?: number, reason?: string) {
        if (readyState === WS_CLOSED || readyState === WS_CLOSING) {
          return;
        }
        clearHandshakeTimer();
        handshakePhase = "closed";
        notifySocketClosedOnce();
        if (!raw) {
          readyState = WS_CLOSED;
          queueMicrotask(() => {
            emitWrapperCloseOnce(code ?? 1000, reason ?? "", true);
          });
          return;
        }
        readyState = WS_CLOSING;
        safeCloseRawSocket(raw, code, reason);
      },
    };

    if (handshakeTimeoutMs > 0) {
      armHandshakeTimer(handshakeTimeoutMs);
    }

    const handleRawMessage = async (
      activeTarget: E2eeSessionTarget,
      activeRaw: WebSocketLike,
      rawData: unknown,
    ): Promise<void> => {
      if (handshakePhase === "closed") {
        return;
      }
      if (typeof rawData !== "string") {
        throw new E2eeTransportError("HANDSHAKE_FAILED", "Expected UTF-8 JSON WebSocket frame");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        throw new E2eeTransportError("HANDSHAKE_FAILED", "Received malformed JSON frame");
      }

      if (handshakePhase === "hello") {
        const serverHello = parseServerHelloFrame(parsed);
        if (!serverHello) {
          throw new E2eeTransportError(
            "HANDSHAKE_FAILED",
            "Expected e2ee.serverHello frame during handshake",
          );
        }
        if (serverHello.hostId !== activeTarget.hostId) {
          throw new E2eeTransportError(
            "HOST_ID_MISMATCH",
            `Expected hostId ${activeTarget.hostId}, got ${serverHello.hostId}`,
          );
        }
        if (!constantTimeEqualStrings(serverHello.hostPubKey, activeTarget.pinnedHostPubKey)) {
          throw new E2eeTransportError(
            "HOST_KEY_MISMATCH",
            "Server public key does not match pinned host identity",
          );
        }
        if (!clientNonceBytes || !clientEphPair) {
          throw new E2eeTransportError(
            "HANDSHAKE_FAILED",
            "Received serverHello before clientHello initialized",
          );
        }

        const transcript = encodeHandshakeTranscript({
          protocol: serverHello.protocol,
          clientNonce: clientNonceBytes,
          serverNonce: serverHello.serverNonce,
          clientEphPubKey: clientEphPubBase64Url,
          serverEphPubKey: serverHello.serverEphPubKey,
        });

        const validSig = await verifyHostTranscriptSignature({
          hostPubKeyBase64Url: activeTarget.pinnedHostPubKey,
          transcript,
          signatureBase64Url: serverHello.signature,
        });
        if (!validSig) {
          throw new E2eeTransportError("SIGNATURE_INVALID", "Host handshake signature invalid");
        }

        const subtle = getSubtle();
        const serverEphRaw = normalizePeerEcdhRawKey(serverHello.serverEphPubKey);
        const serverEphKey = await subtle.importKey(
          "raw",
          serverEphRaw,
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const sharedSecret = new Uint8Array(
          await subtle.deriveBits(
            { name: "ECDH", public: serverEphKey },
            clientEphPair.privateKey,
            256,
          ),
        );
        const keys = await deriveE2eeSessionKeys(sharedSecret, transcript);
        channel = new E2eeWebCryptoBoxChannel({
          sendKey: keys.c2sKey,
          recvKey: keys.s2cKey,
          requireExactSeq: true,
        });

        let authPayload: E2eePairAuthPayload | E2eeResumeAuthPayload;
        if (activeTarget.auth.kind === "pair") {
          authPayload = {
            t: "e2ee.auth.pair",
            ticketId: activeTarget.auth.ticketId,
            ticketSecret: activeTarget.auth.ticketSecret,
            deviceName: activeTarget.auth.deviceName,
            devicePubKey: activeTarget.auth.devicePubKey,
            ...(activeTarget.auth.platform !== undefined
              ? { platform: activeTarget.auth.platform }
              : {}),
          };
        } else {
          const deviceSignature = await signTranscriptWithDeviceKey(
            activeTarget.auth.devicePrivateKey,
            transcript,
          );
          authPayload = {
            t: "e2ee.auth.resume",
            deviceId: activeTarget.auth.deviceId,
            hostId: activeTarget.hostId,
            clientNonce: clientNonceBase64Url,
            serverNonce: serverHello.serverNonce,
            signature: deviceSignature,
          };
        }

        const authBox = await channel.sealText(JSON.stringify(authPayload));
        if (handshakePhase !== "hello") {
          return;
        }
        // Tight per-target timeouts (e.g. LAN failover) cover reachability up through verified
        // `serverHello`. Restore the remaining factory deadline BEFORE sending `e2ee.auth.*` so a
        // slow pairing registration (which spends the single-use ticket on the server) or `onAuthOk`
        // vault write cannot abort an already-reachable host.
        if (timerTightened && initialHandshakeDeadlineMs !== null) {
          timerTightened = false;
          armHandshakeTimer(Math.max(1, initialHandshakeDeadlineMs - Date.now()));
        }
        handshakePhase = "auth";
        activeRaw.send(JSON.stringify(authBox));
        return;
      }

      const box = parseBoxFrame(parsed);
      if (!box || !channel) {
        throw new E2eeTransportError("HANDSHAKE_FAILED", "Expected encrypted e2ee.box frame");
      }

      const plaintext = await channel.openText(box);
      const tryHandleAuthenticatedRevocation = (decodedJson: unknown): boolean => {
        const revoked = parseServerRevokedPayload(decodedJson);
        if (!revoked) {
          return false;
        }
        const expectedDeviceId =
          authenticatedDeviceId ??
          (activeTarget.auth.kind === "resume" ? activeTarget.auth.deviceId : null);
        if (
          expectedDeviceId === null ||
          revoked.hostId !== activeTarget.hostId ||
          revoked.deviceId !== expectedDeviceId
        ) {
          throw new E2eeTransportError(
            "HANDSHAKE_FAILED",
            "Revocation notice does not match active host/device session",
          );
        }
        handshakePhase = "closed";
        readyState = WS_CLOSED;
        clearHandshakeTimer();
        notifySocketClosedOnce();
        if (!revokedNotified) {
          revokedNotified = true;
          options.onRemoteRevoked?.(activeTarget.hostId, revoked.reason);
        }
        safeCloseRawSocket(activeRaw, WS_CLOSE_REMOTE_REVOKED, revoked.reason);
        emitWrapperCloseOnce(
          WS_CLOSE_REMOTE_REVOKED,
          truncateUtf8Bytes(revoked.reason, WS_CLOSE_REASON_MAX_BYTES),
          true,
        );
        return true;
      };

      if (handshakePhase === "auth") {
        let authUnknown: unknown;
        try {
          authUnknown = JSON.parse(plaintext);
        } catch {
          throw new E2eeTransportError("HANDSHAKE_FAILED", "Auth response is not valid JSON");
        }
        if (tryHandleAuthenticatedRevocation(authUnknown)) {
          return;
        }
        const authRejected = parseServerAuthRejectedPayload(authUnknown);
        if (authRejected) {
          if (authRejected.hostId !== activeTarget.hostId) {
            throw new E2eeTransportError(
              "HANDSHAKE_FAILED",
              "Auth rejection notice does not match active host session",
            );
          }
          handshakePhase = "closed";
          readyState = WS_CLOSED;
          clearHandshakeTimer();
          notifySocketClosedOnce();
          if (!authRejectedNotified) {
            authRejectedNotified = true;
            notifyHandshakeErrorOnce(
              new E2eeTransportError("HANDSHAKE_FAILED", authRejected.reason, {
                closeCode: 4401,
                authPhaseRejected: true,
              }),
            );
          }
          safeCloseRawSocket(activeRaw, 4401, authRejected.reason);
          emitWrapperCloseOnce(
            4401,
            truncateUtf8Bytes(authRejected.reason, WS_CLOSE_REASON_MAX_BYTES),
            true,
          );
          return;
        }
        const authOk = parseServerAuthOkPayload(authUnknown);
        if (!authOk || authOk.hostId !== activeTarget.hostId) {
          throw new E2eeTransportError("HANDSHAKE_FAILED", "Expected e2ee.auth.ok payload");
        }
        authenticatedDeviceId = authOk.deviceId;
        const shouldContinue = await options.onAuthOk?.(authOk, activeTarget, socketId);
        if ((handshakePhase as string) === "closed") {
          return;
        }
        if (shouldContinue === false) {
          handshakePhase = "closed";
          readyState = WS_CLOSED;
          clearHandshakeTimer();
          safeCloseRawSocket(activeRaw, 1000, "Host selection changed");
          emitWrapperCloseOnce(1000, "Host selection changed", true);
          return;
        }
        if (
          rawCloseReceived ||
          (handshakePhase as string) !== "auth" ||
          activeRaw.readyState !== WS_OPEN
        ) {
          // Raw close already arrived during async persistence: keep draining already-received
          // frames so queued e2ee.revoked notices still execute, without ever opening the socket.
          handshakePhase = "draining";
          return;
        }
        clearHandshakeTimer();
        handshakePhase = "established";
        readyState = WS_OPEN;
        established = true;
        options.onSocketReady?.(
          (msg) => wrapper.send(msg),
          () => {
            wrapper.close(4000, "route-changed");
          },
          activeTarget,
          socketId,
        );
        if ((handshakePhase as string) === "established" && readyState === WS_OPEN) {
          wrapper.onopen?.(createBasicEvent("open"));
        }
        return;
      }

      if (handshakePhase === "draining") {
        let parsedPlaintext: unknown;
        try {
          parsedPlaintext = JSON.parse(plaintext);
        } catch {
          return;
        }
        tryHandleAuthenticatedRevocation(parsedPlaintext);
        return;
      }

      if (handshakePhase === "established") {
        let parsedPlaintext: unknown;
        // Fast-path: skip JSON.parse on normal stream/delta/snapshot frames that cannot carry
        // an `e2ee.revoked` payload (also guarding against \uXXXX Unicode escapes).
        if (plaintext.includes("e2ee.revoked") || plaintext.includes("\\u")) {
          try {
            parsedPlaintext = JSON.parse(plaintext);
          } catch {
            parsedPlaintext = undefined;
          }
          if (parsedPlaintext !== undefined && tryHandleAuthenticatedRevocation(parsedPlaintext)) {
            return;
          }
        }
        const callbackParsed = options.onDecryptedMessage?.(
          plaintext,
          activeTarget,
          socketId,
          parsedPlaintext,
        );
        const sharedParsed = callbackParsed !== undefined ? callbackParsed : parsedPlaintext;
        wrapper.onmessage?.(createMessageEvent(plaintext, sharedParsed));
      }
    };

    const attachTarget = (resolvedTarget: E2eeSessionTarget): void => {
      if (handshakePhase === "closed") {
        return;
      }
      rawCloseReceived = false;
      target = resolvedTarget;
      if (
        resolvedTarget.handshakeTimeoutMs !== undefined &&
        resolvedTarget.handshakeTimeoutMs > 0 &&
        handshakeDeadlineMs !== null &&
        Date.now() + resolvedTarget.handshakeTimeoutMs < handshakeDeadlineMs
      ) {
        timerTightened = true;
        armHandshakeTimer(resolvedTarget.handshakeTimeoutMs);
      }
      const connectUrl = resolvedTarget.wsUrlOverride ?? requestedUrl;
      let activeRaw: WebSocketLike;
      try {
        activeRaw = createRawSocket(connectUrl);
      } catch (err: unknown) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        if (isAsyncTarget) {
          failHandshake(normalized, WS_CLOSE_E2EE_PROTOCOL_ERROR);
        } else {
          queueMicrotask(() => {
            failHandshake(normalized, WS_CLOSE_E2EE_PROTOCOL_ERROR);
          });
        }
        return;
      }
      raw = activeRaw;

      activeRaw.onopen = () => {
        if (handshakePhase !== "hello") {
          return;
        }
        void (async () => {
          const subtle = getSubtle();
          clientNonceBytes = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
          clientNonceBase64Url = encodeBase64Url(clientNonceBytes);
          clientEphPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
            "deriveBits",
          ]);
          const rawEphPub = new Uint8Array(await subtle.exportKey("raw", clientEphPair.publicKey));
          clientEphPubBase64Url = encodeBase64Url(rawEphPub);

          if (handshakePhase !== "hello") {
            return;
          }
          const hello: E2eeClientHelloFrame = {
            t: "e2ee.clientHello",
            protocol: E2EE_PROTOCOL_ID,
            clientNonce: clientNonceBase64Url,
            clientEphPubKey: clientEphPubBase64Url,
          };
          activeRaw.send(JSON.stringify(hello));
        })().catch((err: unknown) => {
          failHandshake(
            err instanceof Error ? err : new Error(String(err)),
            WS_CLOSE_E2EE_PROTOCOL_ERROR,
          );
        });
      };

      let inFlightMessageCount = 0;

      activeRaw.onmessage = (ev: MessageEvent) => {
        if (rawCloseReceived || handshakePhase === "closed") {
          return;
        }
        inFlightMessageCount += 1;
        pendingMessageChain = pendingMessageChain
          .then(() => handleRawMessage(resolvedTarget, activeRaw, ev.data))
          .catch((err: unknown) => {
            failHandshake(
              err instanceof Error ? err : new Error(String(err)),
              WS_CLOSE_E2EE_PROTOCOL_ERROR,
            );
          })
          .finally(() => {
            inFlightMessageCount = Math.max(0, inFlightMessageCount - 1);
          });
      };

      activeRaw.onerror = () => {
        if (handshakePhase === "closed") {
          return;
        }
        wrapper.onerror?.(createBasicEvent("error"));
      };

      const finalizeRawClose = (ev?: CloseEvent) => {
        if (wrapperCloseEmitted) {
          return;
        }
        const wasClosingByWrapper = handshakePhase === "closed";
        const wasHandshakeIncomplete =
          handshakePhase === "hello" || handshakePhase === "auth" || handshakePhase === "draining";
        clearHandshakeTimer();
        handshakePhase = "closed";
        readyState = WS_CLOSED;
        const rawCode = ev?.code ?? 1006;
        // Raw 4403 without an authenticated e2ee.revoked payload must not permanently purge credentials,
        // raw 4401 during pairing without an authenticated e2ee.auth.rejected payload must not discard
        // an unused pairing ticket, and a remote server must never spoof local biometric lock (4404).
        const code =
          (rawCode === WS_CLOSE_REMOTE_REVOKED && !revokedNotified) ||
          (rawCode === 4401 && target?.auth.kind === "pair" && !authRejectedNotified) ||
          rawCode === WS_CLOSE_LOCAL_BIOMETRIC_REQUIRED
            ? 1006
            : rawCode;
        const reason = ev?.reason ?? "";
        notifySocketClosedOnce();
        if (!wasClosingByWrapper && wasHandshakeIncomplete) {
          notifyHandshakeErrorOnce(
            new E2eeTransportError(
              "HANDSHAKE_FAILED",
              reason || `WebSocket closed during E2EE handshake (${code})`,
              { closeCode: code, authPhaseRejected: false },
            ),
          );
        }
        if (wasClosingByWrapper) {
          emitWrapperCloseOnce(code, reason, ev?.wasClean ?? true);
          return;
        }
        emitWrapperCloseOnce(code, reason, ev?.wasClean ?? false);
      };

      activeRaw.onclose = (ev?: CloseEvent) => {
        rawCloseReceived = true;
        if (inFlightMessageCount > 0 && handshakePhase !== "closed") {
          void pendingMessageChain.finally(() => finalizeRawClose(ev));
          return;
        }
        finalizeRawClose(ev);
      };

      if (activeRaw.readyState === WS_OPEN) {
        queueMicrotask(() => {
          if (handshakePhase === "hello") {
            activeRaw.onopen?.(createBasicEvent("open"));
          }
        });
      }
    };

    if (!isPromiseLike(targetOrPromise)) {
      if (targetOrPromise) {
        attachTarget(targetOrPromise);
      }
    } else {
      void targetOrPromise.then(
        (resolved) => {
          if (handshakePhase === "closed") {
            return;
          }
          if (!resolved) {
            handshakePhase = "closed";
            readyState = WS_CLOSED;
            clearHandshakeTimer();
            emitWrapperCloseOnce(4401, "No paired host selected", false);
            return;
          }
          attachTarget(resolved);
        },
        (err: unknown) => {
          if (handshakePhase === "closed") {
            return;
          }
          const normalized = err instanceof Error ? err : new Error(String(err));
          const closeCode =
            normalized.name === "BiometricAuthError"
              ? WS_CLOSE_LOCAL_BIOMETRIC_REQUIRED
              : WS_CLOSE_E2EE_PROTOCOL_ERROR;
          failHandshake(normalized, closeCode);
        },
      );
    }

    return wrapper;
  };
}

function createNoTargetClosedSocket(): WebSocketLike {
  let readyState = WS_CONNECTING;
  const socket: WebSocketLike = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send() {},
    close() {
      readyState = WS_CLOSED;
    },
  };
  queueMicrotask(() => {
    if (readyState === WS_CLOSED) {
      return;
    }
    readyState = WS_CLOSED;
    socket.onclose?.(createCloseEvent(4401, "No paired host selected", false));
  });
  return socket;
}
