import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  DEFAULT_REMOTE_SCOPE,
  DEVICE_TOKEN_SCHEME,
  deriveDeviceTokenPrefix,
  type IssuedDeviceToken,
  isPairedDeviceActive,
  type PairedDeviceRecord,
  type RemoteScope,
} from "@anyprojects/contracts";
import { ulid } from "ulid";

/** Bytes of entropy in a device token (256 bits). */
const DEVICE_TOKEN_RANDOM_BYTES = 32;
const MAX_DEVICE_NAME_LENGTH = 100;
const SHA256_HEX_LENGTH = 64;
const HEX_RE = /^[0-9a-f]+$/i;

/** Persisted shape of a paired device. The raw token is never stored, only its hash/prefix. */
export interface DeviceTokenRow {
  readonly id: string;
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

export interface DeviceTokenStore {
  insertDeviceToken(row: DeviceTokenRow): void;
  getDeviceToken(id: string): DeviceTokenRow | null;
  findDeviceTokenByHash(tokenHash: string): DeviceTokenRow | null;
  listDeviceTokens(): DeviceTokenRow[];
  touchDeviceToken(id: string, lastUsedAt: number): void;
  revokeDeviceToken(id: string, revokedAt: number): void;
}

export interface IssueDeviceTokenInput {
  readonly deviceName: string;
  readonly scope?: RemoteScope;
  /** `undefined` = `DEFAULT_DEVICE_TOKEN_TTL_MS`; `null` = never expires. */
  readonly ttlMs?: number | null;
}

export interface DevicePairingServiceOptions {
  readonly store: DeviceTokenStore;
  readonly now?: () => number;
  readonly nextId?: () => string;
}

export function generateDeviceToken(): string {
  return `${DEVICE_TOKEN_SCHEME}${randomBytes(DEVICE_TOKEN_RANDOM_BYTES).toString("base64url")}`;
}

export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function verifyPrehashedDeviceToken(actualHashHex: string, expectedHashHex: string): boolean {
  if (expectedHashHex.length !== SHA256_HEX_LENGTH || !HEX_RE.test(expectedHashHex)) {
    return false;
  }
  const actual = Buffer.from(actualHashHex, "hex");
  const expected = Buffer.from(expectedHashHex, "hex");
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

/** Constant-time comparison of `sha256(token)` against a stored hex digest. */
export function verifyDeviceTokenHash(token: string, expectedHashHex: string): boolean {
  if (expectedHashHex.length !== SHA256_HEX_LENGTH || !HEX_RE.test(expectedHashHex)) {
    return false;
  }
  return verifyPrehashedDeviceToken(hashDeviceToken(token), expectedHashHex);
}

export function toPairedDeviceRecord(row: DeviceTokenRow): PairedDeviceRecord {
  return {
    id: row.id,
    deviceName: row.deviceName,
    scope: row.scope,
    tokenPrefix: row.tokenPrefix,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  };
}

function normalizeDeviceName(deviceName: string): string {
  const trimmed = deviceName.trim();
  if (trimmed.length === 0) {
    throw new Error("deviceName must not be empty");
  }
  if (trimmed.length > MAX_DEVICE_NAME_LENGTH) {
    throw new Error(`deviceName must be at most ${MAX_DEVICE_NAME_LENGTH} characters`);
  }
  return trimmed;
}

function resolveExpiresAt(createdAt: number, ttlMs: number | null | undefined): number | null {
  if (ttlMs === null) {
    return null;
  }
  const effective = ttlMs ?? DEFAULT_DEVICE_TOKEN_TTL_MS;
  if (!Number.isFinite(effective) || effective <= 0) {
    throw new Error("ttlMs must be a positive finite number or null");
  }
  return createdAt + effective;
}

/**
 * Issues, lists, revokes and authenticates remote device pairing tokens.
 * Only `sha256(token)` and the display prefix are persisted.
 */
export class DevicePairingService {
  private readonly store: DeviceTokenStore;
  private readonly now: () => number;
  private readonly nextId: () => string;

  constructor(options: DevicePairingServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.nextId = options.nextId ?? (() => ulid());
  }

  issueToken(input: IssueDeviceTokenInput): IssuedDeviceToken {
    const deviceName = normalizeDeviceName(input.deviceName);
    const createdAt = this.now();
    const token = generateDeviceToken();
    const row: DeviceTokenRow = {
      id: this.nextId(),
      deviceName,
      scope: input.scope ?? DEFAULT_REMOTE_SCOPE,
      tokenHash: hashDeviceToken(token),
      tokenPrefix: deriveDeviceTokenPrefix(token),
      createdAt,
      expiresAt: resolveExpiresAt(createdAt, input.ttlMs),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.store.insertDeviceToken(row);
    return { device: toPairedDeviceRecord(row), token };
  }

  listDevices(): PairedDeviceRecord[] {
    return this.store.listDeviceTokens().map(toPairedDeviceRecord);
  }

  /** Returns `null` for an unknown device; revoking twice keeps the original `revokedAt`. */
  revokeDevice(deviceId: string): PairedDeviceRecord | null {
    const row = this.store.getDeviceToken(deviceId);
    if (!row) {
      return null;
    }
    if (row.revokedAt !== null) {
      return toPairedDeviceRecord(row);
    }
    const revokedAt = this.now();
    this.store.revokeDeviceToken(deviceId, revokedAt);
    const updated = this.store.getDeviceToken(deviceId) ?? { ...row, revokedAt };
    return toPairedDeviceRecord(updated);
  }

  authenticateToken(rawToken: string, nowMs: number = this.now()): PairedDeviceRecord | null {
    if (!rawToken.startsWith(DEVICE_TOKEN_SCHEME)) {
      return null;
    }
    const tokenHash = hashDeviceToken(rawToken);
    const row = this.store.findDeviceTokenByHash(tokenHash);
    if (!row || !verifyPrehashedDeviceToken(tokenHash, row.tokenHash)) {
      return null;
    }
    const record = toPairedDeviceRecord(row);
    if (!isPairedDeviceActive(record, nowMs)) {
      return null;
    }
    this.store.touchDeviceToken(row.id, nowMs);
    return { ...record, lastUsedAt: nowMs };
  }
}
