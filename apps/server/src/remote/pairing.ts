import { createHash, createPublicKey, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type CompanionRouteEndpoint,
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  DEFAULT_REMOTE_SCOPE,
  DEVICE_TOKEN_SCHEME,
  deriveDeviceTokenPrefix,
  type IssuedDeviceToken,
  isPairedDeviceActive,
  type MobilePairingTicketQrPayload,
  measurePairingQrByteLength,
  PAIRING_QR_MAX_DATA_CODEWORDS,
  PAIRING_TICKET_TTL_MS,
  type PairedDeviceRecord,
  type RemoteScope,
} from "@anyprojects/contracts";
import { ulid } from "ulid";
import { computeSpkiFingerprintHex, generateRouteHintKeyHex } from "./e2ee-crypto.js";

/** Bytes of entropy in a device token (256 bits). */
const DEVICE_TOKEN_RANDOM_BYTES = 32;
const PAIRING_SECRET_RANDOM_BYTES = 32;
const MAX_DEVICE_NAME_LENGTH = 100;
const SHA256_HEX_LENGTH = 64;
const HEX_RE = /^[0-9a-f]+$/i;
const DEFAULT_SUGGESTED_DEVICE_NAME = "Mobile Companion";
const COMPACT_ROUTE_LABELS: Readonly<Record<CompanionRouteEndpoint["kind"], string>> = {
  lan: "LAN",
  tailscale: "TS",
  cloudflared: "CF",
};

function fitPairingQrPayload(
  basePayload: MobilePairingTicketQrPayload,
): MobilePairingTicketQrPayload {
  if (measurePairingQrByteLength(basePayload) <= PAIRING_QR_MAX_DATA_CODEWORDS) {
    return basePayload;
  }
  const compactRoutes: CompanionRouteEndpoint[] = basePayload.routes.map((route) => ({
    ...route,
    label: COMPACT_ROUTE_LABELS[route.kind] ?? route.kind,
  }));
  const compacted: MobilePairingTicketQrPayload = {
    ...basePayload,
    routes: compactRoutes,
  };
  if (measurePairingQrByteLength(compacted) <= PAIRING_QR_MAX_DATA_CODEWORDS) {
    return compacted;
  }
  if (compactRoutes.length > 0) {
    // Prefer external routes (tailscale/cloudflared) over LAN when capacity overflows
    // so remote pairing still works while preserving canonical route order for fitting routes.
    const prioritizedRoutes = [
      ...compactRoutes.filter((route) => route.kind !== "lan"),
      ...compactRoutes.filter((route) => route.kind === "lan"),
    ];
    const selectedSet = new Set<CompanionRouteEndpoint>();
    for (const route of prioritizedRoutes) {
      selectedSet.add(route);
      const candidate = compactRoutes.filter((entry) => selectedSet.has(entry));
      if (
        measurePairingQrByteLength({
          ...basePayload,
          routes: candidate,
        }) > PAIRING_QR_MAX_DATA_CODEWORDS
      ) {
        selectedSet.delete(route);
      }
    }
    const selected = compactRoutes.filter((route) => selectedSet.has(route));
    if (selected.length > 0) {
      return {
        ...basePayload,
        routes: selected,
      };
    }
  }
  const measured = measurePairingQrByteLength(compacted);
  throw new Error(
    `Pairing QR payload (${measured} codewords) exceeds maximum ${PAIRING_QR_MAX_DATA_CODEWORDS} codewords`,
  );
}

/** Persisted shape of a paired device. Raw bearer tokens are never stored, only hash/prefix. */
export interface DeviceTokenRow {
  readonly id: string;
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly authMethod?: "token" | "e2ee_key";
  readonly publicKeySpki?: string | null;
  readonly publicKeyFingerprint?: string | null;
  readonly routeHintKeyHex?: string | null;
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
  listPairedDeviceRecords?(): PairedDeviceRecord[];
  touchDeviceToken(id: string, lastUsedAt: number): void;
  revokeDeviceToken(id: string, revokedAt: number): void;
}

export interface IssueDeviceTokenInput {
  readonly deviceName: string;
  readonly scope?: RemoteScope;
  /** `undefined` = `DEFAULT_DEVICE_TOKEN_TTL_MS`; `null` = never expires. */
  readonly ttlMs?: number | null;
}

export interface IssuePairingTicketInput {
  readonly hostId: string;
  readonly hostName: string;
  readonly hostPubKey: string;
  readonly routes: readonly CompanionRouteEndpoint[];
  readonly suggestedDeviceName?: string;
  readonly scope?: RemoteScope;
  readonly ttlMs?: number;
}

export interface RedeemedPairingTicket {
  readonly ticketId: string;
  readonly scope: RemoteScope;
  readonly suggestedDeviceName: string;
}

export interface RegisterE2eeDeviceInput {
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly publicKeySpkiBase64Url: string;
  readonly routeHintKeyHex?: string;
  readonly ttlMs?: number | null;
}

export interface RegisteredE2eeDevice {
  readonly device: PairedDeviceRecord;
  readonly routeHintKeyHex: string;
}

export type RedeemAndRegisterResult =
  | {
      readonly ok: true;
      readonly ticketId: string;
      readonly device: PairedDeviceRecord;
      readonly routeHintKeyHex: string;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_ticket" | "invalid_device" | "storage_error";
      readonly message: string;
    };

interface StoredPairingTicket {
  readonly ticketId: string;
  readonly secretHash: string;
  readonly scope: RemoteScope;
  readonly suggestedDeviceName: string;
  readonly expiresAt: number;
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
    ...(row.authMethod === "e2ee_key" ? { authMethod: "e2ee_key" } : {}),
    ...(row.publicKeyFingerprint ? { publicKeyFingerprint: row.publicKeyFingerprint } : {}),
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

function validateP256SpkiPublicKey(publicKeySpkiBase64Url: string): string {
  if (typeof publicKeySpkiBase64Url !== "string" || publicKeySpkiBase64Url.length === 0) {
    throw new Error("devicePubKey must not be empty");
  }
  let keyObj: ReturnType<typeof createPublicKey>;
  try {
    const der = Buffer.from(publicKeySpkiBase64Url, "base64url");
    keyObj = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new Error("devicePubKey must be a valid SPKI DER base64url key");
  }
  if (
    keyObj.asymmetricKeyType !== "ec" ||
    keyObj.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    throw new Error("devicePubKey must be a P-256 ECDSA public key");
  }
  return keyObj.export({ format: "der", type: "spki" }).toString("base64url");
}

/**
 * Issues, lists, revokes and authenticates remote device pairing tokens and E2EE device keys.
 * Only `sha256(token)` (for bearer tokens) or P-256 SPKI public key (for E2EE devices) is stored.
 */
export class DevicePairingService {
  private readonly store: DeviceTokenStore;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly pairingTickets = new Map<string, StoredPairingTicket>();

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
      authMethod: "token",
      createdAt,
      expiresAt: resolveExpiresAt(createdAt, input.ttlMs),
      lastUsedAt: null,
      revokedAt: null,
    };
    this.store.insertDeviceToken(row);
    return { device: toPairedDeviceRecord(row), token };
  }

  /** Issues a 5-minute single-use in-memory pairing ticket for QR / deep-link E2EE pairing. */
  issuePairingTicket(input: IssuePairingTicketInput): MobilePairingTicketQrPayload {
    const nowMs = this.now();
    this.pruneExpiredTickets(nowMs);

    const ttlMs = input.ttlMs ?? PAIRING_TICKET_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > PAIRING_TICKET_TTL_MS) {
      throw new Error(
        `ttlMs must be a positive finite number no greater than ${PAIRING_TICKET_TTL_MS}`,
      );
    }

    const suggestedDeviceName = normalizeDeviceName(
      input.suggestedDeviceName ?? DEFAULT_SUGGESTED_DEVICE_NAME,
    );
    const scope = input.scope ?? DEFAULT_REMOTE_SCOPE;
    const ticketId = this.nextId();
    const ticketSecret = randomBytes(PAIRING_SECRET_RANDOM_BYTES).toString("base64url");
    const expiresAt = nowMs + ttlMs;

    const payload = fitPairingQrPayload({
      v: 1,
      hostId: input.hostId,
      hostName: input.hostName,
      hostPubKey: input.hostPubKey,
      ticketId,
      ticketSecret,
      expiresAt,
      suggestedDeviceName,
      scope,
      routes: input.routes,
    });

    this.pairingTickets.set(ticketId, {
      ticketId,
      secretHash: hashDeviceToken(ticketSecret),
      scope,
      suggestedDeviceName,
      expiresAt,
    });

    return payload;
  }

  /**
   * Verifies ticket, registers the E2EE device, and consumes the single-use ticket synchronously.
   * Preserves the ticket on device key validation or transient storage errors so callers can retry
   * without losing an unredeemed QR code, while consuming immediately upon DB insert success.
   */
  redeemAndRegisterE2eeDevice(input: {
    readonly ticketId: string;
    readonly ticketSecret: string;
    readonly deviceName: string;
    readonly publicKeySpkiBase64Url: string;
    readonly routeHintKeyHex?: string;
    readonly ttlMs?: number | null;
    readonly nowMs?: number;
  }): RedeemAndRegisterResult {
    const nowMs = input.nowMs ?? this.now();
    this.pruneExpiredTickets(nowMs);
    const stored = this.pairingTickets.get(input.ticketId);
    if (!stored) {
      return { ok: false, reason: "invalid_ticket", message: "Invalid or expired pairing ticket" };
    }
    if (nowMs >= stored.expiresAt) {
      this.pairingTickets.delete(input.ticketId);
      return { ok: false, reason: "invalid_ticket", message: "Invalid or expired pairing ticket" };
    }
    if (
      typeof input.ticketSecret !== "string" ||
      input.ticketSecret.length === 0 ||
      !verifyDeviceTokenHash(input.ticketSecret, stored.secretHash)
    ) {
      return { ok: false, reason: "invalid_ticket", message: "Invalid or expired pairing ticket" };
    }

    let deviceName: string;
    let normalizedSpki: string;
    let publicKeyFingerprint: string;
    let routeHintKeyHex: string;
    let row: DeviceTokenRow;
    try {
      deviceName = normalizeDeviceName(input.deviceName);
      normalizedSpki = validateP256SpkiPublicKey(input.publicKeySpkiBase64Url);
      publicKeyFingerprint = computeSpkiFingerprintHex(normalizedSpki);
      routeHintKeyHex = input.routeHintKeyHex ?? generateRouteHintKeyHex();
      if (!HEX_RE.test(routeHintKeyHex) || routeHintKeyHex.length !== SHA256_HEX_LENGTH) {
        throw new Error("routeHintKeyHex must be 64 hex characters");
      }
      const id = this.nextId();
      row = {
        id,
        deviceName,
        scope: stored.scope,
        tokenHash: `e2ee:${id}`,
        tokenPrefix: `e2ee_${publicKeyFingerprint.slice(0, 7)}`,
        authMethod: "e2ee_key",
        publicKeySpki: normalizedSpki,
        publicKeyFingerprint,
        routeHintKeyHex: routeHintKeyHex.toLowerCase(),
        createdAt: nowMs,
        expiresAt: input.ttlMs === undefined ? null : resolveExpiresAt(nowMs, input.ttlMs),
        lastUsedAt: nowMs,
        revokedAt: null,
      };
    } catch (err) {
      return {
        ok: false,
        reason: "invalid_device",
        message: err instanceof Error ? err.message : "Invalid device public key",
      };
    }

    try {
      this.store.insertDeviceToken(row);
    } catch (err) {
      return {
        ok: false,
        reason: "storage_error",
        message: err instanceof Error ? err.message : "Failed to persist paired device",
      };
    }

    this.pairingTickets.delete(input.ticketId);
    return {
      ok: true,
      ticketId: stored.ticketId,
      device: toPairedDeviceRecord(row),
      routeHintKeyHex: row.routeHintKeyHex ?? routeHintKeyHex.toLowerCase(),
    };
  }

  /** Atomically verifies and consumes a single-use pairing ticket; returns `null` if invalid/expired. */
  redeemPairingTicket(
    ticketId: string,
    ticketSecret: string,
    nowMs: number = this.now(),
  ): RedeemedPairingTicket | null {
    this.pruneExpiredTickets(nowMs);
    const stored = this.pairingTickets.get(ticketId);
    if (!stored) {
      return null;
    }
    if (nowMs >= stored.expiresAt) {
      this.pairingTickets.delete(ticketId);
      return null;
    }
    if (
      typeof ticketSecret !== "string" ||
      ticketSecret.length === 0 ||
      !verifyDeviceTokenHash(ticketSecret, stored.secretHash)
    ) {
      return null;
    }
    this.pairingTickets.delete(ticketId);
    return {
      ticketId: stored.ticketId,
      scope: stored.scope,
      suggestedDeviceName: stored.suggestedDeviceName,
    };
  }

  /** Removes expired in-memory pairing tickets and returns the number pruned. */
  pruneExpiredTickets(nowMs: number = this.now()): number {
    let pruned = 0;
    for (const [id, ticket] of this.pairingTickets.entries()) {
      if (nowMs >= ticket.expiresAt) {
        this.pairingTickets.delete(id);
        pruned += 1;
      }
    }
    return pruned;
  }

  /** Registers an E2EE-authenticated device with its P-256 SPKI key and routeHintKey. */
  registerE2eeDevice(input: RegisterE2eeDeviceInput): RegisteredE2eeDevice {
    const deviceName = normalizeDeviceName(input.deviceName);
    const normalizedSpki = validateP256SpkiPublicKey(input.publicKeySpkiBase64Url);
    const publicKeyFingerprint = computeSpkiFingerprintHex(normalizedSpki);
    const routeHintKeyHex = input.routeHintKeyHex ?? generateRouteHintKeyHex();
    if (!HEX_RE.test(routeHintKeyHex) || routeHintKeyHex.length !== SHA256_HEX_LENGTH) {
      throw new Error("routeHintKeyHex must be 64 hex characters");
    }

    const createdAt = this.now();
    const id = this.nextId();
    const row: DeviceTokenRow = {
      id,
      deviceName,
      scope: input.scope,
      tokenHash: `e2ee:${id}`,
      tokenPrefix: `e2ee_${publicKeyFingerprint.slice(0, 7)}`,
      authMethod: "e2ee_key",
      publicKeySpki: normalizedSpki,
      publicKeyFingerprint,
      routeHintKeyHex: routeHintKeyHex.toLowerCase(),
      createdAt,
      expiresAt: input.ttlMs === undefined ? null : resolveExpiresAt(createdAt, input.ttlMs),
      lastUsedAt: createdAt,
      revokedAt: null,
    };
    this.store.insertDeviceToken(row);
    return {
      device: toPairedDeviceRecord(row),
      routeHintKeyHex: row.routeHintKeyHex ?? routeHintKeyHex.toLowerCase(),
    };
  }

  /** Returns the persisted row for an active E2EE device (`authMethod === "e2ee_key"`), or `null`. */
  getActiveE2eeDevice(deviceId: string, nowMs: number = this.now()): DeviceTokenRow | null {
    const row = this.store.getDeviceToken(deviceId);
    if (row?.authMethod !== "e2ee_key" || !row.publicKeySpki) {
      return null;
    }
    if (!isPairedDeviceActive(toPairedDeviceRecord(row), nowMs)) {
      return null;
    }
    return row;
  }

  /** Returns `true` if the device exists in the store and is revoked or expired. */
  isDeviceRevokedOrExpired(deviceId: string, nowMs: number = this.now()): boolean {
    const row = this.store.getDeviceToken(deviceId);
    if (!row) {
      return false;
    }
    return !isPairedDeviceActive(toPairedDeviceRecord(row), nowMs);
  }

  /** Single-lookup resume inspection distinguishing active E2EE device vs revoked/expired vs unknown. */
  inspectE2eeDeviceForResume(
    deviceId: string,
    nowMs: number = this.now(),
  ):
    | { readonly status: "active"; readonly row: DeviceTokenRow }
    | { readonly status: "revoked_or_expired" }
    | { readonly status: "unknown" } {
    const row = this.store.getDeviceToken(deviceId);
    if (!row) {
      return { status: "unknown" };
    }
    const active = row.revokedAt === null && (row.expiresAt === null || nowMs < row.expiresAt);
    if (!active) {
      return { status: "revoked_or_expired" };
    }
    if (row.authMethod !== "e2ee_key" || !row.publicKeySpki) {
      return { status: "unknown" };
    }
    return { status: "active", row };
  }

  touchDevice(deviceId: string, nowMs: number = this.now()): void {
    this.store.touchDeviceToken(deviceId, nowMs);
  }

  listDevices(): PairedDeviceRecord[] {
    if (this.store.listPairedDeviceRecords) {
      return this.store.listPairedDeviceRecords();
    }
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
    if (
      !row ||
      row.authMethod === "e2ee_key" ||
      !verifyPrehashedDeviceToken(tokenHash, row.tokenHash)
    ) {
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
