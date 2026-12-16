import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ulid } from "ulid";

export const E2EE_PROTOCOL_ID = "ap-e2ee-v1";
export const E2EE_BOX_AAD = "ap-e2ee-v1:box";
export const HOST_IDENTITY_FILENAME = "host-identity.json";

const HOST_IDENTITY_VERSION = 1;
const IDENTITY_FILE_MODE = 0o600;
const IDENTITY_DIR_MODE = 0o700;
const AES_256_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const GCM_IV_PREFIX_BYTES = 4;
const P256_RAW_PUBKEY_BYTES = 65;
const P256_SPKI_PUBKEY_BYTES = 91;
const P256_ECDSA_RAW_SIG_BYTES = 64;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Fixed 26-byte ASN.1 DER prefix for uncompressed P-256 SPKI public keys. */
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

const INFO_C2S = Buffer.from("ap-e2ee-v1:c2s", "utf8");
const INFO_S2C = Buffer.from("ap-e2ee-v1:s2c", "utf8");
const INFO_ROUTE_HINT = Buffer.from("ap-e2ee-v1:route-hint", "utf8");
const ROUTE_HINT_AAD = Buffer.from("ap-e2ee-v1:route-hint", "utf8");
const E2EE_BOX_AAD_BUF = Buffer.from(E2EE_BOX_AAD, "utf8");
const E2EE_PROTOCOL_ID_BUF = Buffer.from(E2EE_PROTOCOL_ID, "utf8");

export type E2eeCryptoErrorCode =
  | "INVALID_KEY"
  | "INVALID_INPUT"
  | "INVALID_IDENTITY"
  | "REPLAY_DETECTED"
  | "IV_MISMATCH"
  | "DECRYPTION_FAILED";

export class E2eeCryptoError extends Error {
  readonly code: E2eeCryptoErrorCode;

  constructor(code: E2eeCryptoErrorCode, message: string) {
    super(message);
    this.name = "E2eeCryptoError";
    this.code = code;
  }
}

export interface HostIdentity {
  readonly version: 1;
  readonly hostId: string;
  /** P-256 ECDSA public key in SPKI DER format, base64url-encoded (compatible with WebCrypto `spki`). */
  readonly hostPublicKeyBase64Url: string;
  /** P-256 ECDSA private key in PKCS#8 DER format, base64url-encoded (compatible with WebCrypto `pkcs8`). */
  readonly hostPrivateKeyPkcs8Base64Url: string;
  /** Lowercase hex SHA-256 digest of the SPKI DER bytes. */
  readonly hostKeyFingerprint: string;
  /** Base64url SHA-256 digest of the SPKI DER bytes. */
  readonly hostKeyFingerprintBase64Url: string;
  readonly createdAt: number;
}

export interface HostPublicIdentity {
  readonly hostId: string;
  readonly hostPublicKeyBase64Url: string;
  readonly hostKeyFingerprint: string;
  readonly hostKeyFingerprintBase64Url: string;
}

export interface LoadHostIdentityOptions {
  readonly now?: () => number;
  readonly nextId?: () => string;
}

export interface EphemeralEcdhKeyPair {
  /** Uncompressed 65-byte P-256 point (`0x04 || x || y`). */
  readonly publicKeyRaw: Buffer;
  readonly publicKeyBase64Url: string;
  computeSharedSecret(peerPublicKey: Uint8Array | string): Buffer;
  /** Computes ECDH shared secret from an already curve-validated 65-byte uncompressed P-256 point. */
  computeSharedSecretFromRaw?(validatedPeerPublicKeyRaw: Uint8Array): Buffer;
}

export interface HandshakeTranscriptInput {
  readonly protocol?: string;
  readonly clientNonce: Uint8Array | string;
  readonly serverNonce: Uint8Array | string;
  readonly clientEphPubKey: Uint8Array | string;
  readonly serverEphPubKey: Uint8Array | string;
}

export interface DerivedSessionKeys {
  readonly c2sKey: Buffer;
  readonly s2cKey: Buffer;
  readonly routeHintKey: Buffer;
  readonly routeHintKeyHex: string;
}

export interface SealedBox {
  readonly seq: number;
  readonly iv: string;
  /** Base64url of `ciphertext || 16-byte GCM auth tag` (native WebCrypto AES-GCM layout). */
  readonly ct: string;
}

export interface SealBoxInput {
  readonly key: Uint8Array;
  readonly seq: number | bigint;
  readonly plaintext: Uint8Array | string;
  readonly aad?: Uint8Array | string;
  readonly ivPrefix?: Uint8Array;
}

export interface OpenBoxInput {
  readonly key: Uint8Array;
  readonly box: SealedBox;
  readonly expectedMinSeq: number | bigint;
  readonly requireExactSeq?: boolean;
  readonly aad?: Uint8Array | string;
  readonly ivPrefix?: Uint8Array;
}

export interface OpenedBox {
  readonly plaintext: Buffer;
  readonly seq: bigint;
  readonly nextExpectedSeq: bigint;
}

export interface EncryptedRouteHintEnvelope {
  readonly v?: 1;
  readonly iv: string;
  /** Base64url of `ciphertext || 16-byte GCM auth tag` (or ciphertext only when `tag` is given). */
  readonly ct: string;
  readonly tag?: string;
}

const pendingIdentityLoads = new Map<string, Promise<HostIdentity>>();

function asBufferView(value: Uint8Array): Buffer {
  return Buffer.isBuffer(value)
    ? value
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

export function decodeBase64UrlStrict(encoded: string, label: string): Buffer {
  if (!BASE64URL_RE.test(encoded)) {
    throw new E2eeCryptoError("INVALID_INPUT", `${label} must be valid base64url`);
  }
  return Buffer.from(encoded, "base64url");
}

function decodeBase64Url(encoded: string, label: string): Buffer {
  return decodeBase64UrlStrict(encoded, label);
}

function resolveBytesView(value: Uint8Array | string, label: string): Buffer {
  if (typeof value === "string") {
    return decodeBase64UrlStrict(value, label);
  }
  return asBufferView(value);
}

function resolveAadView(value: Uint8Array | string): Buffer {
  if (typeof value === "string") {
    return value === E2EE_BOX_AAD ? E2EE_BOX_AAD_BUF : Buffer.from(value, "utf8");
  }
  return asBufferView(value);
}

function assertAes256KeyCopy(key: Uint8Array): Buffer {
  if (key.byteLength !== AES_256_KEY_BYTES) {
    throw new E2eeCryptoError(
      "INVALID_KEY",
      `AES-256 key must be ${AES_256_KEY_BYTES} bytes, got ${key.byteLength}`,
    );
  }
  return Buffer.from(key);
}

function assertAes256KeyView(key: Uint8Array): Buffer {
  if (key.byteLength !== AES_256_KEY_BYTES) {
    throw new E2eeCryptoError(
      "INVALID_KEY",
      `AES-256 key must be ${AES_256_KEY_BYTES} bytes, got ${key.byteLength}`,
    );
  }
  return asBufferView(key);
}

function toSeqBigInt(seq: number | bigint): bigint {
  if (typeof seq === "bigint") {
    if (seq < 0n || seq > MAX_UINT64) {
      throw new E2eeCryptoError("INVALID_INPUT", "Sequence counter out of uint64 range");
    }
    return seq;
  }
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new E2eeCryptoError(
      "INVALID_INPUT",
      "Sequence counter must be a non-negative safe integer",
    );
  }
  return BigInt(seq);
}

function toSafeJsonSeq(seq: bigint): number {
  if (seq > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new E2eeCryptoError("INVALID_INPUT", "Sequence counter exceeds MAX_SAFE_INTEGER");
  }
  return Number(seq);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function computeSpkiFingerprintHex(spkiBase64Url: string): string {
  const spkiDer = decodeBase64Url(spkiBase64Url, "hostPublicKeyBase64Url");
  return createHash("sha256").update(spkiDer).digest("hex");
}

export function computeSpkiFingerprintBase64Url(spkiBase64Url: string): string {
  const spkiDer = decodeBase64Url(spkiBase64Url, "hostPublicKeyBase64Url");
  return createHash("sha256").update(spkiDer).digest("base64url");
}

export function toHostPublicIdentity(identity: HostIdentity): HostPublicIdentity {
  return {
    hostId: identity.hostId,
    hostPublicKeyBase64Url: identity.hostPublicKeyBase64Url,
    hostKeyFingerprint: identity.hostKeyFingerprint,
    hostKeyFingerprintBase64Url: identity.hostKeyFingerprintBase64Url,
  };
}

/** Generates a fresh P-256 ECDSA host identity keypair and ULID hostId. */
export function generateHostIdentity(
  now: () => number = Date.now,
  nextId: () => string = () => ulid(),
): HostIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const pkcs8Der = privateKey.export({ format: "der", type: "pkcs8" });
  const digest = createHash("sha256").update(spkiDer).digest();
  return {
    version: HOST_IDENTITY_VERSION,
    hostId: nextId(),
    hostPublicKeyBase64Url: spkiDer.toString("base64url"),
    hostPrivateKeyPkcs8Base64Url: pkcs8Der.toString("base64url"),
    hostKeyFingerprint: digest.toString("hex"),
    hostKeyFingerprintBase64Url: digest.toString("base64url"),
    createdAt: now(),
  };
}

function parseAndValidateHostIdentity(raw: string): HostIdentity {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new E2eeCryptoError("INVALID_IDENTITY", "host-identity.json is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new E2eeCryptoError("INVALID_IDENTITY", "host-identity.json must be a JSON object");
  }
  const version = parsed["version"];
  const hostId = parsed["hostId"];
  const pubB64 = parsed["hostPublicKeyBase64Url"];
  const privB64 = parsed["hostPrivateKeyPkcs8Base64Url"];
  const fpHex = parsed["hostKeyFingerprint"];
  const createdAt = parsed["createdAt"];
  if (
    version !== HOST_IDENTITY_VERSION ||
    typeof hostId !== "string" ||
    hostId.length === 0 ||
    typeof pubB64 !== "string" ||
    typeof privB64 !== "string" ||
    typeof fpHex !== "string" ||
    typeof createdAt !== "number"
  ) {
    throw new E2eeCryptoError("INVALID_IDENTITY", "host-identity.json is missing required fields");
  }

  const spkiDer = decodeBase64Url(pubB64, "hostPublicKeyBase64Url");
  const pkcs8Der = decodeBase64Url(privB64, "hostPrivateKeyPkcs8Base64Url");
  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
    publicKey = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  } catch {
    throw new E2eeCryptoError("INVALID_IDENTITY", "host-identity.json contains invalid DER keys");
  }

  if (
    privateKey.asymmetricKeyType !== "ec" ||
    privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
    publicKey.asymmetricKeyType !== "ec" ||
    publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    throw new E2eeCryptoError(
      "INVALID_IDENTITY",
      "host-identity.json keys must use P-256 (prime256v1)",
    );
  }

  const derivedSpki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const providedSpki = publicKey.export({ format: "der", type: "spki" });
  if (derivedSpki.length !== providedSpki.length || !timingSafeEqual(derivedSpki, providedSpki)) {
    throw new E2eeCryptoError(
      "INVALID_IDENTITY",
      "host-identity.json public key does not match private key",
    );
  }

  const digest = createHash("sha256").update(providedSpki).digest();
  const expectedHex = digest.toString("hex");
  const expectedB64Url = digest.toString("base64url");
  if (fpHex.toLowerCase() !== expectedHex) {
    throw new E2eeCryptoError(
      "INVALID_IDENTITY",
      "host-identity.json fingerprint does not match public key",
    );
  }

  return {
    version: HOST_IDENTITY_VERSION,
    hostId,
    hostPublicKeyBase64Url: pubB64,
    hostPrivateKeyPkcs8Base64Url: privB64,
    hostKeyFingerprint: expectedHex,
    hostKeyFingerprintBase64Url: expectedB64Url,
    createdAt,
  };
}

async function writeIdentityAtomically(
  dataDir: string,
  targetPath: string,
  identity: HostIdentity,
): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: IDENTITY_DIR_MODE });
  const tmpPath = join(
    dataDir,
    `.${HOST_IDENTITY_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const content = `${JSON.stringify(identity, null, 2)}\n`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: IDENTITY_FILE_MODE, flag: "wx" });
    await chmod(tmpPath, IDENTITY_FILE_MODE);
    await rename(tmpPath, targetPath);
    await chmod(targetPath, IDENTITY_FILE_MODE);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Loads `<dataDir>/host-identity.json` or creates it atomically with `0o600` permissions.
 * Concurrent calls for the same `dataDir` in-process coalesce onto the same operation.
 */
export async function loadOrCreateHostIdentity(
  dataDir: string,
  options: LoadHostIdentityOptions = {},
): Promise<HostIdentity> {
  const resolvedDir = resolve(dataDir);
  const existingLoad = pendingIdentityLoads.get(resolvedDir);
  if (existingLoad) {
    return existingLoad;
  }

  const loadPromise = (async () => {
    const targetPath = join(resolvedDir, HOST_IDENTITY_FILENAME);
    try {
      const raw = await readFile(targetPath, "utf8");
      const identity = parseAndValidateHostIdentity(raw);
      await chmod(targetPath, IDENTITY_FILE_MODE);
      return identity;
    } catch (err) {
      const code =
        err instanceof Error && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    const created = generateHostIdentity(options.now, options.nextId);
    await writeIdentityAtomically(resolvedDir, targetPath, created);
    return created;
  })();

  pendingIdentityLoads.set(resolvedDir, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (pendingIdentityLoads.get(resolvedDir) === loadPromise) {
      pendingIdentityLoads.delete(resolvedDir);
    }
  }
}

/**
 * Validates and normalizes a P-256 ECDH public key (65-byte raw `0x04||x||y` or 91-byte SPKI)
 * into the 65-byte uncompressed point required by `node:crypto` ECDH.
 */
export function normalizeP256PublicKeyRaw(publicKey: Uint8Array | string): Buffer {
  const bytes = resolveBytesView(publicKey, "peerPublicKey");
  let raw: Buffer;
  let spki: Buffer;
  if (bytes.length === P256_RAW_PUBKEY_BYTES && bytes[0] === 0x04) {
    raw = bytes;
    spki = Buffer.concat([P256_SPKI_PREFIX, raw], P256_SPKI_PUBKEY_BYTES);
  } else if (
    bytes.length === P256_SPKI_PUBKEY_BYTES &&
    bytes.subarray(0, P256_SPKI_PREFIX.length).equals(P256_SPKI_PREFIX) &&
    bytes[P256_SPKI_PREFIX.length] === 0x04
  ) {
    raw = bytes.subarray(P256_SPKI_PREFIX.length);
    spki = bytes;
  } else {
    throw new E2eeCryptoError(
      "INVALID_KEY",
      "P-256 public key must be a 65-byte uncompressed point or 91-byte SPKI",
    );
  }

  // Validate that the point lies on P-256 to reject invalid-curve inputs.
  try {
    createPublicKey({ key: spki, format: "der", type: "spki" });
  } catch {
    throw new E2eeCryptoError("INVALID_KEY", "Public key is not a valid P-256 curve point");
  }
  return Buffer.from(raw);
}

/** Generates a fresh ephemeral P-256 ECDH keypair. */
export function generateEphemeralEcdhKeyPair(): EphemeralEcdhKeyPair {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const publicKeyRaw = Buffer.from(ecdh.getPublicKey());
  return {
    publicKeyRaw,
    publicKeyBase64Url: publicKeyRaw.toString("base64url"),
    computeSharedSecret(peerPublicKey: Uint8Array | string): Buffer {
      const peerRaw = normalizeP256PublicKeyRaw(peerPublicKey);
      return Buffer.from(ecdh.computeSecret(peerRaw));
    },
    computeSharedSecretFromRaw(validatedPeerPublicKeyRaw: Uint8Array): Buffer {
      return Buffer.from(ecdh.computeSecret(asBufferView(validatedPeerPublicKeyRaw)));
    },
  };
}

/**
 * Deterministic length-prefixed transcript encoding:
 * `len(protocol) || protocol || len(cNonce) || cNonce || len(sNonce) || sNonce || len(cEph) || cEph || len(sEph) || sEph`
 * where each length is a 4-byte big-endian unsigned integer.
 */
export function encodeHandshakeTranscript(input: HandshakeTranscriptInput): Buffer {
  const protocolBuf =
    input.protocol === undefined || input.protocol === E2EE_PROTOCOL_ID
      ? E2EE_PROTOCOL_ID_BUF
      : Buffer.from(input.protocol, "utf8");
  const parts: readonly Buffer[] = [
    protocolBuf,
    resolveBytesView(input.clientNonce, "clientNonce"),
    resolveBytesView(input.serverNonce, "serverNonce"),
    resolveBytesView(input.clientEphPubKey, "clientEphPubKey"),
    resolveBytesView(input.serverEphPubKey, "serverEphPubKey"),
  ];
  let totalLength = 0;
  for (const part of parts) {
    totalLength += 4 + part.length;
  }
  const out = Buffer.allocUnsafe(totalLength);
  let offset = 0;
  for (const part of parts) {
    out.writeUInt32BE(part.length, offset);
    offset += 4;
    part.copy(out, offset);
    offset += part.length;
  }
  return out;
}

export function importHostPrivateKey(privateKeyPkcs8: KeyObject | Uint8Array | string): KeyObject {
  if (typeof privateKeyPkcs8 === "object" && "type" in privateKeyPkcs8) {
    return privateKeyPkcs8;
  }
  const der = resolveBytesView(privateKeyPkcs8, "hostPrivateKey");
  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } catch {
    throw new E2eeCryptoError("INVALID_KEY", "Invalid PKCS#8 P-256 private key");
  }
}

export function importHostPublicKey(publicKeySpki: KeyObject | Uint8Array | string): KeyObject {
  if (typeof publicKeySpki === "object" && "type" in publicKeySpki) {
    return publicKeySpki;
  }
  const der = resolveBytesView(publicKeySpki, "hostPublicKey");
  try {
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new E2eeCryptoError("INVALID_KEY", "Invalid SPKI P-256 public key");
  }
}

function resolveTranscriptBuffer(transcript: Uint8Array | HandshakeTranscriptInput): Buffer {
  return transcript instanceof Uint8Array
    ? asBufferView(transcript)
    : encodeHandshakeTranscript(transcript);
}

/**
 * Signs the handshake transcript with ECDSA P-256 SHA-256 in IEEE P1363 raw 64-byte (`r || s`)
 * format so WebCrypto `subtle.verify("ECDSA", ...)` verifies it directly.
 */
export function signTranscript(
  privateKeyPkcs8: KeyObject | Uint8Array | string,
  transcript: Uint8Array | HandshakeTranscriptInput,
): Buffer {
  const key = importHostPrivateKey(privateKeyPkcs8);
  const payload = resolveTranscriptBuffer(transcript);
  const sig = sign("sha256", payload, { key, dsaEncoding: "ieee-p1363" });
  if (sig.length !== P256_ECDSA_RAW_SIG_BYTES) {
    throw new E2eeCryptoError(
      "INVALID_KEY",
      `Expected ${P256_ECDSA_RAW_SIG_BYTES}-byte P1363 signature, got ${sig.length}`,
    );
  }
  return sig;
}

/**
 * Verifies an IEEE P1363 raw 64-byte (`r || s`) ECDSA P-256 SHA-256 transcript signature.
 */
export function verifyTranscript(
  publicKeySpki: KeyObject | Uint8Array | string,
  transcript: Uint8Array | HandshakeTranscriptInput,
  signature: Uint8Array | string,
): boolean {
  try {
    const key = importHostPublicKey(publicKeySpki);
    const sig = resolveBytesView(signature, "signature");
    if (sig.length !== P256_ECDSA_RAW_SIG_BYTES) {
      return false;
    }
    const payload = resolveTranscriptBuffer(transcript);
    return verify("sha256", payload, { key, dsaEncoding: "ieee-p1363" }, sig);
  } catch {
    return false;
  }
}

/**
 * Derives directional 256-bit session keys (`c2sKey`, `s2cKey`) and per-device `routeHintKey`
 * from an ECDH shared secret using HKDF-SHA256 salted with `SHA-256(transcript)`.
 */
export function deriveSessionKeys(
  sharedSecret: Uint8Array,
  transcript: Uint8Array | HandshakeTranscriptInput,
): DerivedSessionKeys {
  if (sharedSecret.byteLength !== AES_256_KEY_BYTES) {
    throw new E2eeCryptoError(
      "INVALID_KEY",
      `ECDH shared secret must be ${AES_256_KEY_BYTES} bytes, got ${sharedSecret.byteLength}`,
    );
  }
  const transcriptBytes = resolveTranscriptBuffer(transcript);
  const salt = createHash("sha256").update(transcriptBytes).digest();
  const c2sKey = Buffer.from(hkdfSync("sha256", sharedSecret, salt, INFO_C2S, AES_256_KEY_BYTES));
  const s2cKey = Buffer.from(hkdfSync("sha256", sharedSecret, salt, INFO_S2C, AES_256_KEY_BYTES));
  const routeHintKey = Buffer.from(
    hkdfSync("sha256", sharedSecret, salt, INFO_ROUTE_HINT, AES_256_KEY_BYTES),
  );
  return {
    c2sKey,
    s2cKey,
    routeHintKey,
    routeHintKeyHex: routeHintKey.toString("hex"),
  };
}

/** Generates a random 256-bit `routeHintKey` encoded as 64 hex characters. */
export function generateRouteHintKeyHex(): string {
  return randomBytes(AES_256_KEY_BYTES).toString("hex");
}

function writeSequenceIvInto(iv: Buffer, seqBig: bigint, ivPrefix?: Uint8Array): Buffer {
  if (ivPrefix !== undefined) {
    if (ivPrefix.byteLength !== GCM_IV_PREFIX_BYTES) {
      throw new E2eeCryptoError(
        "INVALID_INPUT",
        `ivPrefix must be ${GCM_IV_PREFIX_BYTES} bytes, got ${ivPrefix.byteLength}`,
      );
    }
    iv.set(ivPrefix, 0);
  } else {
    iv.writeUInt32BE(0, 0);
  }
  iv.writeBigUInt64BE(seqBig, GCM_IV_PREFIX_BYTES);
  return iv;
}

/**
 * Constructs a deterministic 12-byte AES-GCM IV from a 4-byte prefix (default zero) and
 * an unsigned 64-bit big-endian sequence counter.
 */
export function buildSequenceIv(seq: number | bigint, ivPrefix?: Uint8Array): Buffer {
  const seqBig = toSeqBigInt(seq);
  return writeSequenceIvInto(Buffer.allocUnsafe(GCM_IV_BYTES), seqBig, ivPrefix);
}

function sealWithValidatedKey(
  key: Buffer,
  seqBig: bigint,
  plaintext: Uint8Array | string,
  iv: Buffer,
  aad?: Uint8Array | string,
): SealedBox {
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined) {
    const aadBuf = resolveAadView(aad);
    if (aadBuf.length > 0) {
      cipher.setAAD(aadBuf);
    }
  }
  const enc1 =
    typeof plaintext === "string"
      ? cipher.update(plaintext, "utf8")
      : cipher.update(asBufferView(plaintext));
  const enc2 = cipher.final();
  const tag = cipher.getAuthTag();
  const ctAndTag =
    enc2.length === 0
      ? Buffer.concat([enc1, tag], enc1.length + GCM_TAG_BYTES)
      : Buffer.concat([enc1, enc2, tag], enc1.length + enc2.length + GCM_TAG_BYTES);
  return {
    seq: toSafeJsonSeq(seqBig),
    iv: iv.toString("base64url"),
    ct: ctAndTag.toString("base64url"),
  };
}

function openWithValidatedKey(
  key: Buffer,
  box: SealedBox,
  minSeqBig: bigint,
  requireExactSeq: boolean,
  expectedIv: Buffer,
  ivPrefix?: Uint8Array,
  aad?: Uint8Array | string,
): OpenedBox {
  const seqBig = toSeqBigInt(box.seq);

  if (seqBig < minSeqBig || (requireExactSeq && seqBig !== minSeqBig)) {
    throw new E2eeCryptoError(
      "REPLAY_DETECTED",
      `Box sequence ${seqBig} rejected (expected ${requireExactSeq ? "exactly" : ">="} ${minSeqBig})`,
    );
  }

  writeSequenceIvInto(expectedIv, seqBig, ivPrefix);
  const actualIv = decodeBase64UrlStrict(box.iv, "box.iv");
  if (actualIv.length !== GCM_IV_BYTES || !timingSafeEqual(actualIv, expectedIv)) {
    throw new E2eeCryptoError("IV_MISMATCH", "Box IV does not match expected sequence IV");
  }

  const ctAndTag = decodeBase64UrlStrict(box.ct, "box.ct");
  if (ctAndTag.length < GCM_TAG_BYTES) {
    throw new E2eeCryptoError("DECRYPTION_FAILED", "Box ciphertext too short to contain GCM tag");
  }
  const ciphertext = ctAndTag.subarray(0, ctAndTag.length - GCM_TAG_BYTES);
  const tag = ctAndTag.subarray(ctAndTag.length - GCM_TAG_BYTES);

  const decipher = createDecipheriv("aes-256-gcm", key, expectedIv);
  if (aad !== undefined) {
    const aadBuf = resolveAadView(aad);
    if (aadBuf.length > 0) {
      decipher.setAAD(aadBuf);
    }
  }
  decipher.setAuthTag(tag);

  try {
    const dec1 = decipher.update(ciphertext);
    const dec2 = decipher.final();
    const plaintext =
      dec2.length === 0 ? dec1 : Buffer.concat([dec1, dec2], dec1.length + dec2.length);
    return {
      plaintext,
      seq: seqBig,
      nextExpectedSeq: seqBig + 1n,
    };
  } catch {
    throw new E2eeCryptoError("DECRYPTION_FAILED", "AES-GCM authentication failed");
  }
}

/** Encrypts a frame payload using AES-256-GCM with a monotonic 64-bit sequence IV and optional AAD. */
export function sealBox(input: SealBoxInput): SealedBox {
  const key = assertAes256KeyView(input.key);
  const seqBig = toSeqBigInt(input.seq);
  const iv = writeSequenceIvInto(Buffer.allocUnsafe(GCM_IV_BYTES), seqBig, input.ivPrefix);
  return sealWithValidatedKey(key, seqBig, input.plaintext, iv, input.aad);
}

/**
 * Decrypts and authenticates an AES-256-GCM box, enforcing monotonic sequence replay protection,
 * IV binding to `seq`, and AAD integrity.
 */
export function openBox(input: OpenBoxInput): OpenedBox {
  const key = assertAes256KeyView(input.key);
  const minSeqBig = toSeqBigInt(input.expectedMinSeq);
  return openWithValidatedKey(
    key,
    input.box,
    minSeqBig,
    input.requireExactSeq === true,
    Buffer.allocUnsafe(GCM_IV_BYTES),
    input.ivPrefix,
    input.aad,
  );
}

/** Stateful bidirectional box cipher tracking independent send and receive sequence counters. */
export class E2eeBoxChannel {
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private readonly requireExactSeq: boolean;
  private readonly sendIvScratch = Buffer.allocUnsafe(GCM_IV_BYTES);
  private readonly recvIvScratch = Buffer.allocUnsafe(GCM_IV_BYTES);
  private nextSendSeq = 0n;
  private expectedRecvSeq = 0n;

  constructor(options: {
    readonly sendKey: Uint8Array;
    readonly recvKey: Uint8Array;
    readonly requireExactSeq?: boolean;
  }) {
    this.sendKey = assertAes256KeyCopy(options.sendKey);
    this.recvKey = assertAes256KeyCopy(options.recvKey);
    this.requireExactSeq = options.requireExactSeq ?? false;
  }

  seal(plaintext: Uint8Array | string, aad?: Uint8Array | string): SealedBox {
    const seq = this.nextSendSeq;
    const iv = writeSequenceIvInto(this.sendIvScratch, seq);
    const box = sealWithValidatedKey(this.sendKey, seq, plaintext, iv, aad);
    this.nextSendSeq = seq + 1n;
    return box;
  }

  open(box: SealedBox, aad?: Uint8Array | string): Buffer {
    const opened = openWithValidatedKey(
      this.recvKey,
      box,
      this.expectedRecvSeq,
      this.requireExactSeq,
      this.recvIvScratch,
      undefined,
      aad,
    );
    this.expectedRecvSeq = opened.nextExpectedSeq;
    return opened.plaintext;
  }

  getSendSeq(): bigint {
    return this.nextSendSeq;
  }

  getExpectedRecvSeq(): bigint {
    return this.expectedRecvSeq;
  }
}

function parseRouteHintKeyHex(routeHintKeyHex: string): Buffer {
  if (!HEX_64_RE.test(routeHintKeyHex)) {
    throw new E2eeCryptoError("INVALID_KEY", "routeHintKeyHex must be 64 hex characters");
  }
  return Buffer.from(routeHintKeyHex, "hex");
}

/** Encrypts route endpoints for push notifications using AES-256-GCM with a random 12-byte IV. */
export function sealRouteHint(
  routeHintKeyHex: string,
  routesPayload: unknown,
): EncryptedRouteHintEnvelope {
  const key = parseRouteHintKeyHex(routeHintKeyHex);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(ROUTE_HINT_AAD);
  const enc1 = cipher.update(JSON.stringify(routesPayload), "utf8");
  const enc2 = cipher.final();
  const tag = cipher.getAuthTag();
  const ctAndTag =
    enc2.length === 0
      ? Buffer.concat([enc1, tag], enc1.length + GCM_TAG_BYTES)
      : Buffer.concat([enc1, enc2, tag], enc1.length + enc2.length + GCM_TAG_BYTES);
  return {
    v: 1,
    iv: iv.toString("base64url"),
    ct: ctAndTag.toString("base64url"),
  };
}

/** Decrypts and parses an encrypted push route-hint envelope. */
export function openRouteHint<T = unknown>(
  routeHintKeyHex: string,
  envelope: EncryptedRouteHintEnvelope,
): T {
  const key = parseRouteHintKeyHex(routeHintKeyHex);
  if (envelope.v !== undefined && envelope.v !== 1) {
    throw new E2eeCryptoError(
      "INVALID_INPUT",
      `Unsupported route hint envelope version: ${String(envelope.v)}`,
    );
  }
  const iv = decodeBase64UrlStrict(envelope.iv, "envelope.iv");
  if (iv.length !== GCM_IV_BYTES) {
    throw new E2eeCryptoError(
      "INVALID_INPUT",
      `Route hint IV must be ${GCM_IV_BYTES} bytes, got ${iv.length}`,
    );
  }

  const ctBytes = decodeBase64UrlStrict(envelope.ct, "envelope.ct");
  let ciphertext: Buffer;
  let tag: Buffer;
  if (envelope.tag !== undefined) {
    tag = decodeBase64UrlStrict(envelope.tag, "envelope.tag");
    if (tag.length !== GCM_TAG_BYTES) {
      throw new E2eeCryptoError("DECRYPTION_FAILED", "Route hint tag must be 16 bytes");
    }
    ciphertext = ctBytes;
  } else {
    if (ctBytes.length < GCM_TAG_BYTES) {
      throw new E2eeCryptoError("DECRYPTION_FAILED", "Route hint ciphertext too short");
    }
    ciphertext = ctBytes.subarray(0, ctBytes.length - GCM_TAG_BYTES);
    tag = ctBytes.subarray(ctBytes.length - GCM_TAG_BYTES);
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(ROUTE_HINT_AAD);
  decipher.setAuthTag(tag);

  let jsonText: string;
  try {
    const dec1 = decipher.update(ciphertext);
    const dec2 = decipher.final();
    jsonText = (
      dec2.length === 0 ? dec1 : Buffer.concat([dec1, dec2], dec1.length + dec2.length)
    ).toString("utf8");
  } catch {
    throw new E2eeCryptoError("DECRYPTION_FAILED", "Route hint authentication failed");
  }

  try {
    return JSON.parse(jsonText) as T;
  } catch {
    throw new E2eeCryptoError("INVALID_INPUT", "Decrypted route hint payload is not valid JSON");
  }
}
