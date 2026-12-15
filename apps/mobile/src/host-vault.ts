import {
  type CompanionRouteEndpoint,
  type CompanionRouteKind,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  type E2eeServerAuthOkPayload,
  type MobilePairingTicketQrPayload,
  type PushPlatform,
  type PushPrivacyMode,
  type PushSubscriptionFilter,
  type RemoteScope,
} from "@anyprojects/contracts";
import type {
  MobileHostSettingsPatch,
  MobileHostSummary,
  MobilePushSettings,
  MobilePushSettingsPatch,
  MobileRouteTransport,
} from "@anyprojects/web";
import {
  type DeviceSigningIdentity,
  type E2eeSessionTarget,
  generateDeviceSigningKeyPair,
} from "./e2ee-transport.js";
import type { BiometricsPluginLike, SecureStoragePluginLike } from "./native-plugins.js";

const VAULT_INDEX_KEY = "anyprojects.mobile.vault.index";
const VAULT_HOST_KEY_PREFIX = "anyprojects.mobile.vault.host.";
const VAULT_KEY_META_PREFIX = "anyprojects.mobile.vault.keymeta.";
const KEY_DB_NAME = "anyprojects_mobile_keys";
const KEY_DB_STORE = "device_keys";

export const DEFAULT_MOBILE_PUSH_SETTINGS: MobilePushSettings = Object.freeze({
  enabled: true,
  permissions: true,
  taskCompleted: true,
  errors: true,
  privacyMode: "summary",
  filter: DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  quietHoursEnabled: false,
});

export interface PairedHostRecord {
  readonly hostId: string;
  readonly hostName: string;
  readonly hostPubKey: string;
  readonly hostKeyFingerprint: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly routeHintKeyHex: string;
  readonly routes: readonly CompanionRouteEndpoint[];
  readonly preferredTransport: MobileRouteTransport | "auto";
  readonly customRouteUrl?: string;
  readonly biometricsEnabled?: boolean;
  readonly pushSettings: MobilePushSettings;
  readonly keyHandleId: string;
  readonly pairedAt: number;
  readonly lastConnectedAt?: number;
}

export interface KeychainKeyMetadata {
  readonly keyHandleId: string;
  readonly hostId: string;
  readonly publicKeySpkiBase64Url: string;
  readonly publicKeyFingerprintHex: string;
  readonly biometricProtected: boolean;
  readonly createdAt: number;
}

interface VaultIndex {
  readonly hostIds: readonly string[];
  readonly activeHostId: string | null;
}

export interface PendingPairingSession {
  readonly qrPayload: MobilePairingTicketQrPayload;
  readonly deviceName: string;
  readonly platform: PushPlatform;
  readonly identity: DeviceSigningIdentity;
  readonly startedAt: number;
}

export interface DeviceKeyStore {
  put(keyHandleId: string, keyPair: CryptoKeyPair): Promise<void>;
  get(keyHandleId: string): Promise<CryptoKeyPair | null>;
  delete(keyHandleId: string): Promise<void>;
}

export interface HostVaultOptions {
  readonly secureStorage: SecureStoragePluginLike;
  readonly biometrics?: BiometricsPluginLike;
  readonly keyStore?: DeviceKeyStore;
  readonly platform?: PushPlatform;
  readonly defaultDeviceName?: string;
  readonly now?: () => number;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePushFilter(
  raw: unknown,
  fallbackFlags: {
    readonly permissions: boolean;
    readonly taskCompleted: boolean;
    readonly errors: boolean;
  },
): PushSubscriptionFilter {
  if (!isPlainRecord(raw)) {
    return {
      untrustedApproval: fallbackFlags.permissions,
      permissionRequested: fallbackFlags.permissions,
      workerFinished: fallbackFlags.taskCompleted,
      workerFailed: fallbackFlags.errors,
      quotaFailover: fallbackFlags.errors,
      reminderTriggered: fallbackFlags.taskCompleted,
      conflictDetected: fallbackFlags.errors,
    };
  }
  return {
    untrustedApproval:
      typeof raw["untrustedApproval"] === "boolean"
        ? raw["untrustedApproval"]
        : fallbackFlags.permissions,
    permissionRequested:
      typeof raw["permissionRequested"] === "boolean"
        ? raw["permissionRequested"]
        : fallbackFlags.permissions,
    workerFinished:
      typeof raw["workerFinished"] === "boolean"
        ? raw["workerFinished"]
        : fallbackFlags.taskCompleted,
    workerFailed:
      typeof raw["workerFailed"] === "boolean" ? raw["workerFailed"] : fallbackFlags.errors,
    quotaFailover:
      typeof raw["quotaFailover"] === "boolean" ? raw["quotaFailover"] : fallbackFlags.errors,
    reminderTriggered:
      typeof raw["reminderTriggered"] === "boolean"
        ? raw["reminderTriggered"]
        : fallbackFlags.taskCompleted,
    conflictDetected:
      typeof raw["conflictDetected"] === "boolean" ? raw["conflictDetected"] : fallbackFlags.errors,
  };
}

/**
 * Stores non-extractable `CryptoKeyPair` handles in IndexedDB when available, falling back to
 * an in-memory map in headless/test environments without IndexedDB.
 */
export function createIndexedDbDeviceKeyStore(): DeviceKeyStore {
  const memory = new Map<string, CryptoKeyPair>();

  const openDb = (): Promise<IDBDatabase | null> => {
    if (typeof globalThis.indexedDB === "undefined") {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      try {
        const request = globalThis.indexedDB.open(KEY_DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(KEY_DB_STORE)) {
            db.createObjectStore(KEY_DB_STORE);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  };

  return {
    async put(keyHandleId, keyPair) {
      memory.set(keyHandleId, keyPair);
      const db = await openDb();
      if (!db) {
        return;
      }
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(KEY_DB_STORE, "readwrite");
          tx.objectStore(KEY_DB_STORE).put(keyPair, keyHandleId);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      });
    },
    async get(keyHandleId) {
      const cached = memory.get(keyHandleId);
      if (cached) {
        return cached;
      }
      const db = await openDb();
      if (!db) {
        return null;
      }
      return await new Promise<CryptoKeyPair | null>((resolve) => {
        try {
          const tx = db.transaction(KEY_DB_STORE, "readonly");
          const req = tx.objectStore(KEY_DB_STORE).get(keyHandleId);
          req.onsuccess = () => {
            const val = req.result as CryptoKeyPair | undefined;
            db.close();
            if (val?.privateKey && val.publicKey) {
              memory.set(keyHandleId, val);
              resolve(val);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      });
    },
    async delete(keyHandleId) {
      memory.delete(keyHandleId);
      const db = await openDb();
      if (!db) {
        return;
      }
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(KEY_DB_STORE, "readwrite");
          tx.objectStore(KEY_DB_STORE).delete(keyHandleId);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      });
    },
  };
}

function parseVaultIndex(raw: string | null): VaultIndex {
  if (!raw) {
    return { hostIds: [], activeHostId: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      return { hostIds: [], activeHostId: null };
    }
    const rawIds = parsed["hostIds"];
    const hostIds = Array.isArray(rawIds)
      ? rawIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const activeHostId =
      typeof parsed["activeHostId"] === "string" && hostIds.includes(parsed["activeHostId"])
        ? parsed["activeHostId"]
        : (hostIds[0] ?? null);
    return { hostIds, activeHostId };
  } catch {
    return { hostIds: [], activeHostId: null };
  }
}

function parsePushSettings(rawPush: unknown): MobilePushSettings {
  if (!isPlainRecord(rawPush)) {
    return DEFAULT_MOBILE_PUSH_SETTINGS;
  }
  const permissions =
    typeof rawPush["permissions"] === "boolean"
      ? rawPush["permissions"]
      : DEFAULT_MOBILE_PUSH_SETTINGS.permissions;
  const taskCompleted =
    typeof rawPush["taskCompleted"] === "boolean"
      ? rawPush["taskCompleted"]
      : DEFAULT_MOBILE_PUSH_SETTINGS.taskCompleted;
  const errors =
    typeof rawPush["errors"] === "boolean"
      ? rawPush["errors"]
      : DEFAULT_MOBILE_PUSH_SETTINGS.errors;
  const privacyMode: PushPrivacyMode =
    rawPush["privacyMode"] === "redacted" ? "redacted" : "summary";
  const filter = parsePushFilter(rawPush["filter"], { permissions, taskCompleted, errors });

  return {
    enabled:
      typeof rawPush["enabled"] === "boolean"
        ? rawPush["enabled"]
        : DEFAULT_MOBILE_PUSH_SETTINGS.enabled,
    permissions,
    taskCompleted,
    errors,
    privacyMode,
    filter,
    ...(typeof rawPush["quietHoursEnabled"] === "boolean"
      ? { quietHoursEnabled: rawPush["quietHoursEnabled"] }
      : {}),
    ...(typeof rawPush["quietHoursStart"] === "string"
      ? { quietHoursStart: rawPush["quietHoursStart"] }
      : {}),
    ...(typeof rawPush["quietHoursEnd"] === "string"
      ? { quietHoursEnd: rawPush["quietHoursEnd"] }
      : {}),
  };
}

function parsePairedHostRecord(raw: string | null): PairedHostRecord | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      return null;
    }
    const hostId = parsed["hostId"];
    const hostName = parsed["hostName"];
    const hostPubKey = parsed["hostPubKey"];
    const hostKeyFingerprint = parsed["hostKeyFingerprint"];
    const deviceId = parsed["deviceId"];
    const deviceName = parsed["deviceName"];
    const scope = parsed["scope"];
    const routeHintKeyHex = parsed["routeHintKeyHex"];
    const routes = parsed["routes"];
    const keyHandleId = parsed["keyHandleId"];
    const pairedAt = parsed["pairedAt"];
    if (
      typeof hostId !== "string" ||
      typeof hostName !== "string" ||
      typeof hostPubKey !== "string" ||
      typeof hostKeyFingerprint !== "string" ||
      typeof deviceId !== "string" ||
      typeof deviceName !== "string" ||
      (scope !== "supervisor" && scope !== "full") ||
      typeof routeHintKeyHex !== "string" ||
      !Array.isArray(routes) ||
      typeof keyHandleId !== "string" ||
      typeof pairedAt !== "number"
    ) {
      return null;
    }
    const preferredTransport = parsed["preferredTransport"];
    const validTransport: MobileRouteTransport | "auto" =
      preferredTransport === "local_mdns" ||
      preferredTransport === "local_lan" ||
      preferredTransport === "tailscale" ||
      preferredTransport === "cloudflare" ||
      preferredTransport === "relay"
        ? preferredTransport
        : "auto";

    const pushSettings = parsePushSettings(parsed["pushSettings"]);
    const customRouteUrl =
      typeof parsed["customRouteUrl"] === "string" ? parsed["customRouteUrl"] : undefined;
    const biometricsEnabled =
      typeof parsed["biometricsEnabled"] === "boolean" ? parsed["biometricsEnabled"] : undefined;
    const lastConnectedAt =
      typeof parsed["lastConnectedAt"] === "number" ? parsed["lastConnectedAt"] : undefined;

    return {
      hostId,
      hostName,
      hostPubKey,
      hostKeyFingerprint,
      deviceId,
      deviceName,
      scope,
      routeHintKeyHex,
      routes: routes as readonly CompanionRouteEndpoint[],
      preferredTransport: validTransport,
      ...(customRouteUrl !== undefined ? { customRouteUrl } : {}),
      ...(biometricsEnabled !== undefined ? { biometricsEnabled } : {}),
      pushSettings,
      keyHandleId,
      pairedAt,
      ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Secure host credential vault backed strictly by Keychain/Keystore (`SecureStoragePluginLike`)
 * and non-extractable WebCrypto `CryptoKeyPair` handles (`DeviceKeyStore`).
 *
 * Guarantees:
 * - Never writes secrets or host metadata to `localStorage` / `sessionStorage`.
 * - Persists ZERO conversation messages, code, diffs, or thread payloads.
 * - Immediately purges host credentials and device keypairs on `4403` revocation.
 */
export class HostVault {
  private readonly secureStorage: SecureStoragePluginLike;
  private readonly biometrics: BiometricsPluginLike | undefined;
  private readonly keyStore: DeviceKeyStore;
  private readonly platform: PushPlatform;
  private readonly defaultDeviceName: string;
  private readonly now: () => number;

  private readonly hosts = new Map<string, PairedHostRecord>();
  private readonly keyPairs = new Map<string, CryptoKeyPair>();
  private activeHostId: string | null = null;
  private pendingPairing: PendingPairingSession | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(options: HostVaultOptions) {
    this.secureStorage = options.secureStorage;
    this.biometrics = options.biometrics;
    this.keyStore = options.keyStore ?? createIndexedDbDeviceKeyStore();
    this.platform = options.platform ?? "ios";
    this.defaultDeviceName =
      options.defaultDeviceName ?? (this.platform === "android" ? "Android" : "iPhone");
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  async load(): Promise<void> {
    this.hosts.clear();
    this.keyPairs.clear();

    const { value: rawIndex } = await this.secureStorage.get({ key: VAULT_INDEX_KEY });
    const index = parseVaultIndex(rawIndex);
    const validIds: string[] = [];

    for (const hostId of index.hostIds) {
      const { value: rawHost } = await this.secureStorage.get({
        key: `${VAULT_HOST_KEY_PREFIX}${hostId}`,
      });
      const record = parsePairedHostRecord(rawHost);
      if (!record) {
        continue;
      }
      const keyPair = await this.keyStore.get(record.keyHandleId);
      if (!keyPair) {
        continue;
      }
      this.hosts.set(record.hostId, record);
      this.keyPairs.set(record.keyHandleId, keyPair);
      validIds.push(record.hostId);
    }

    this.activeHostId =
      index.activeHostId && this.hosts.has(index.activeHostId)
        ? index.activeHostId
        : (validIds[0] ?? null);

    if (validIds.length !== index.hostIds.length || this.activeHostId !== index.activeHostId) {
      await this.persistIndex();
    }
    this.notify();
  }

  private async persistIndex(): Promise<void> {
    const nextIndex: VaultIndex = {
      hostIds: [...this.hosts.keys()],
      activeHostId: this.activeHostId,
    };
    await this.secureStorage.set({
      key: VAULT_INDEX_KEY,
      value: JSON.stringify(nextIndex),
    });
  }

  private async persistHost(record: PairedHostRecord): Promise<void> {
    await this.secureStorage.set({
      key: `${VAULT_HOST_KEY_PREFIX}${record.hostId}`,
      value: JSON.stringify(record),
    });
  }

  getActiveHostId(): string | null {
    return this.activeHostId;
  }

  getActiveHost(): PairedHostRecord | null {
    if (!this.activeHostId) {
      return null;
    }
    return this.hosts.get(this.activeHostId) ?? null;
  }

  getHost(hostId: string): PairedHostRecord | null {
    return this.hosts.get(hostId) ?? null;
  }

  listHosts(): readonly PairedHostRecord[] {
    return [...this.hosts.values()];
  }

  getPendingPairing(): PendingPairingSession | null {
    if (!this.pendingPairing) {
      return null;
    }
    if (this.now() >= this.pendingPairing.qrPayload.expiresAt) {
      this.pendingPairing = null;
      return null;
    }
    return this.pendingPairing;
  }

  async selectHost(hostId: string): Promise<void> {
    if (!this.hosts.has(hostId)) {
      return;
    }
    this.activeHostId = hostId;
    await this.persistIndex();
    this.notify();
  }

  /**
   * Starts a one-time pairing attempt in memory only (never written to disk before handshake ok).
   */
  async beginPairing(
    qrPayload: MobilePairingTicketQrPayload,
    deviceNameOverride?: string,
  ): Promise<PendingPairingSession> {
    const nowMs = this.now();
    if (nowMs >= qrPayload.expiresAt) {
      throw new Error("Pairing ticket has expired");
    }
    const identity = await generateDeviceSigningKeyPair();
    const session: PendingPairingSession = {
      qrPayload,
      deviceName:
        deviceNameOverride?.trim() || qrPayload.suggestedDeviceName || this.defaultDeviceName,
      platform: this.platform,
      identity,
      startedAt: nowMs,
    };
    this.pendingPairing = session;
    this.notify();
    return session;
  }

  cancelPendingPairing(): void {
    if (this.pendingPairing !== null) {
      this.pendingPairing = null;
      this.notify();
    }
  }

  /**
   * Commits a newly paired host from `e2ee.auth.ok` into Keychain/Keystore and `DeviceKeyStore`.
   */
  async completePairing(
    pending: PendingPairingSession,
    authOk: E2eeServerAuthOkPayload,
  ): Promise<PairedHostRecord> {
    if (authOk.hostId !== pending.qrPayload.hostId) {
      throw new Error("Auth response hostId does not match pairing ticket");
    }
    const routeHintKeyHex = authOk.routeHintKeyHex;
    if (!routeHintKeyHex) {
      throw new Error("Server did not provide routeHintKeyHex during pairing");
    }

    const existing = this.hosts.get(authOk.hostId);
    if (existing) {
      await this.keyStore.delete(existing.keyHandleId);
      this.keyPairs.delete(existing.keyHandleId);
    }

    const keyHandleId = `key_${authOk.hostId}_${authOk.deviceId}`;
    const nowMs = this.now();
    const biometricsEnabled = existing?.biometricsEnabled ?? false;
    const keyMeta: KeychainKeyMetadata = {
      keyHandleId,
      hostId: authOk.hostId,
      publicKeySpkiBase64Url: pending.identity.publicKeySpkiBase64Url,
      publicKeyFingerprintHex: pending.identity.publicKeyFingerprintHex,
      biometricProtected: biometricsEnabled,
      createdAt: nowMs,
    };

    const record: PairedHostRecord = {
      hostId: authOk.hostId,
      hostName: authOk.hostName,
      hostPubKey: pending.qrPayload.hostPubKey,
      hostKeyFingerprint: authOk.publicKeyFingerprint,
      deviceId: authOk.deviceId,
      deviceName: authOk.deviceName,
      scope: authOk.scope,
      routeHintKeyHex,
      routes: authOk.routes.length > 0 ? authOk.routes : pending.qrPayload.routes,
      preferredTransport: existing?.preferredTransport ?? "auto",
      ...(existing?.customRouteUrl !== undefined
        ? { customRouteUrl: existing.customRouteUrl }
        : {}),
      biometricsEnabled,
      pushSettings: existing?.pushSettings ?? DEFAULT_MOBILE_PUSH_SETTINGS,
      keyHandleId,
      pairedAt: existing?.pairedAt ?? nowMs,
      lastConnectedAt: nowMs,
    };

    await this.keyStore.put(keyHandleId, pending.identity.keyPair);
    await this.secureStorage.set({
      key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}`,
      value: JSON.stringify(keyMeta),
    });
    await this.persistHost(record);

    this.keyPairs.set(keyHandleId, pending.identity.keyPair);
    this.hosts.set(record.hostId, record);
    this.activeHostId = record.hostId;
    if (this.pendingPairing === pending) {
      this.pendingPairing = null;
    }
    await this.persistIndex();
    this.notify();
    return record;
  }

  async recordResumeAuthOk(authOk: E2eeServerAuthOkPayload): Promise<PairedHostRecord | null> {
    const existing = this.hosts.get(authOk.hostId);
    if (!existing) {
      return null;
    }
    const updated: PairedHostRecord = {
      ...existing,
      hostName: authOk.hostName,
      deviceName: authOk.deviceName,
      scope: authOk.scope,
      hostKeyFingerprint: authOk.publicKeyFingerprint,
      ...(authOk.routeHintKeyHex !== undefined ? { routeHintKeyHex: authOk.routeHintKeyHex } : {}),
      routes: authOk.routes.length > 0 ? authOk.routes : existing.routes,
      lastConnectedAt: this.now(),
    };
    this.hosts.set(updated.hostId, updated);
    await this.persistHost(updated);
    this.notify();
    return updated;
  }

  async updateRoutes(
    hostId: string,
    routes: readonly CompanionRouteEndpoint[],
  ): Promise<PairedHostRecord | null> {
    const existing = this.hosts.get(hostId);
    if (!existing) {
      return null;
    }
    const updated: PairedHostRecord = {
      ...existing,
      routes: [...routes],
    };
    this.hosts.set(hostId, updated);
    await this.persistHost(updated);
    this.notify();
    return updated;
  }

  async updateHostSettings(
    hostId: string,
    patch: MobileHostSettingsPatch,
  ): Promise<PairedHostRecord | null> {
    const existing = this.hosts.get(hostId);
    if (!existing) {
      return null;
    }
    const nextCustomUrl =
      patch.customRouteUrl !== undefined ? patch.customRouteUrl.trim() : existing.customRouteUrl;
    const nextBiometrics =
      patch.biometricsEnabled !== undefined ? patch.biometricsEnabled : existing.biometricsEnabled;
    const updated: PairedHostRecord = {
      ...existing,
      ...(patch.hostName !== undefined && patch.hostName.trim().length > 0
        ? { hostName: patch.hostName.trim() }
        : {}),
      ...(patch.preferredTransport !== undefined
        ? { preferredTransport: patch.preferredTransport }
        : {}),
      ...(nextCustomUrl !== undefined && nextCustomUrl.length > 0
        ? { customRouteUrl: nextCustomUrl }
        : {}),
      ...(nextBiometrics !== undefined ? { biometricsEnabled: nextBiometrics } : {}),
    };

    if (patch.biometricsEnabled !== undefined) {
      const { value: rawMeta } = await this.secureStorage.get({
        key: `${VAULT_KEY_META_PREFIX}${hostId}`,
      });
      if (rawMeta) {
        try {
          const parsedMeta = JSON.parse(rawMeta) as KeychainKeyMetadata;
          await this.secureStorage.set({
            key: `${VAULT_KEY_META_PREFIX}${hostId}`,
            value: JSON.stringify({
              ...parsedMeta,
              biometricProtected: patch.biometricsEnabled,
            }),
          });
        } catch {
          // ignore malformed key metadata
        }
      }
    }

    if (patch.customRouteUrl !== undefined && patch.customRouteUrl.trim().length === 0) {
      const { customRouteUrl: _removed, ...withoutCustom } = updated;
      this.hosts.set(hostId, withoutCustom);
      await this.persistHost(withoutCustom);
      this.notify();
      return withoutCustom;
    }
    this.hosts.set(hostId, updated);
    await this.persistHost(updated);
    this.notify();
    return updated;
  }

  getPushSettings(hostId: string): MobilePushSettings {
    return this.hosts.get(hostId)?.pushSettings ?? DEFAULT_MOBILE_PUSH_SETTINGS;
  }

  async updatePushSettings(
    hostId: string,
    patch: MobilePushSettingsPatch,
  ): Promise<MobilePushSettings> {
    const existing = this.hosts.get(hostId);
    if (!existing) {
      return DEFAULT_MOBILE_PUSH_SETTINGS;
    }
    const prev = existing.pushSettings;
    const prevFilter = prev.filter ?? DEFAULT_PUSH_SUBSCRIPTION_FILTER;
    const nextPermissions = patch.permissions ?? prev.permissions;
    const nextTaskCompleted = patch.taskCompleted ?? prev.taskCompleted;
    const nextErrors = patch.errors ?? prev.errors;

    const nextFilter: PushSubscriptionFilter = patch.filter
      ? { ...prevFilter, ...patch.filter }
      : {
          ...prevFilter,
          ...(patch.permissions !== undefined
            ? {
                untrustedApproval: patch.permissions,
                permissionRequested: patch.permissions,
              }
            : {}),
          ...(patch.taskCompleted !== undefined
            ? {
                workerFinished: patch.taskCompleted,
                reminderTriggered: patch.taskCompleted,
              }
            : {}),
          ...(patch.errors !== undefined
            ? {
                workerFailed: patch.errors,
                quotaFailover: patch.errors,
                conflictDetected: patch.errors,
              }
            : {}),
        };

    const nextPrivacyMode: PushPrivacyMode = patch.privacyMode ?? prev.privacyMode ?? "summary";
    const nextQuietStart = patch.quietHoursStart ?? prev.quietHoursStart;
    const nextQuietEnd = patch.quietHoursEnd ?? prev.quietHoursEnd;
    const nextQuietEnabled = patch.quietHoursEnabled ?? prev.quietHoursEnabled;

    const nextPush: MobilePushSettings = {
      enabled: patch.enabled ?? prev.enabled,
      permissions: patch.filter
        ? nextFilter.untrustedApproval || nextFilter.permissionRequested
        : nextPermissions,
      taskCompleted: patch.filter
        ? nextFilter.workerFinished || nextFilter.reminderTriggered
        : nextTaskCompleted,
      errors: patch.filter
        ? nextFilter.workerFailed || nextFilter.quotaFailover || nextFilter.conflictDetected
        : nextErrors,
      privacyMode: nextPrivacyMode,
      filter: nextFilter,
      ...(nextQuietEnabled !== undefined ? { quietHoursEnabled: nextQuietEnabled } : {}),
      ...(nextQuietStart !== undefined ? { quietHoursStart: nextQuietStart } : {}),
      ...(nextQuietEnd !== undefined ? { quietHoursEnd: nextQuietEnd } : {}),
    };

    const updated: PairedHostRecord = {
      ...existing,
      pushSettings: nextPush,
    };
    this.hosts.set(hostId, updated);
    await this.persistHost(updated);
    this.notify();
    return nextPush;
  }

  /**
   * Purges all persisted credentials, `routeHintKey`, Keychain metadata, and non-extractable
   * `CryptoKeyPair` handles for `hostId` (invoked automatically on `4403` revocation or unpair).
   */
  async purgeHost(hostId: string): Promise<void> {
    if (this.pendingPairing?.qrPayload.hostId === hostId) {
      this.pendingPairing = null;
    }
    const existing = this.hosts.get(hostId);
    if (existing) {
      this.hosts.delete(hostId);
      this.keyPairs.delete(existing.keyHandleId);
      await this.keyStore.delete(existing.keyHandleId);
    }
    await this.secureStorage.remove({ key: `${VAULT_HOST_KEY_PREFIX}${hostId}` });
    await this.secureStorage.remove({ key: `${VAULT_KEY_META_PREFIX}${hostId}` });

    if (this.activeHostId === hostId) {
      this.activeHostId = this.hosts.keys().next().value ?? null;
    }
    await this.persistIndex();
    this.notify();
  }

  async verifyBiometricsIfAvailable(reason: string, hostId?: string): Promise<boolean> {
    if (hostId) {
      const host = this.hosts.get(hostId);
      if (host && host.biometricsEnabled !== true) {
        return true;
      }
    }
    if (!this.biometrics) {
      return true;
    }
    const status = await this.biometrics.isAvailable();
    if (!status.isAvailable) {
      return true;
    }
    await this.biometrics.verifyIdentity({ reason });
    return true;
  }

  getDeviceKeyPair(hostId: string): CryptoKeyPair | null {
    const host = this.hosts.get(hostId);
    if (!host) {
      return null;
    }
    return this.keyPairs.get(host.keyHandleId) ?? null;
  }

  buildSessionTarget(wsUrlOverride?: string): E2eeSessionTarget | null {
    const pending = this.getPendingPairing();
    if (pending) {
      return {
        hostId: pending.qrPayload.hostId,
        pinnedHostPubKey: pending.qrPayload.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: pending.qrPayload.ticketId,
          ticketSecret: pending.qrPayload.ticketSecret,
          deviceName: pending.deviceName,
          devicePubKey: pending.identity.publicKeySpkiBase64Url,
          platform: pending.platform,
        },
        ...(wsUrlOverride !== undefined ? { wsUrlOverride } : {}),
      };
    }

    const host = this.getActiveHost();
    if (!host) {
      return null;
    }
    const keyPair = this.keyPairs.get(host.keyHandleId);
    if (!keyPair) {
      return null;
    }
    return {
      hostId: host.hostId,
      pinnedHostPubKey: host.hostPubKey,
      auth: {
        kind: "resume",
        deviceId: host.deviceId,
        devicePrivateKey: keyPair.privateKey,
      },
      ...(wsUrlOverride !== undefined ? { wsUrlOverride } : {}),
    };
  }

  /**
   * Projects safe host summaries for `@anyprojects/web` (`MobilePlatformBridge`), stripping all
   * secrets such as `routeHintKeyHex` and private key handles.
   */
  toHostSummaries(
    statusProvider?: (host: PairedHostRecord) => {
      readonly connected: boolean;
      readonly activeTransport?: MobileRouteTransport | undefined;
      readonly activeRouteLabel?: string | undefined;
      readonly routeKind?: CompanionRouteKind | undefined;
      readonly wsUrl?: string | undefined;
      readonly pendingAttentionCount?: number | undefined;
      readonly localUrl?: string | undefined;
    },
  ): readonly MobileHostSummary[] {
    const result: MobileHostSummary[] = [];
    for (const host of this.hosts.values()) {
      const tailscaleUrl = host.routes.find((r) => r.kind === "tailscale")?.wsUrl;
      const cloudflareUrl = host.routes.find((r) => r.kind === "cloudflared")?.wsUrl;
      const storedLocalUrl = host.routes.find((r) => r.kind === "lan")?.wsUrl;
      const status = statusProvider?.(host);
      const localUrl = status?.localUrl ?? storedLocalUrl;

      result.push({
        hostId: host.hostId,
        hostName: host.hostName,
        hostKeyFingerprint: host.hostKeyFingerprint,
        scope: host.scope,
        biometricsEnabled: host.biometricsEnabled ?? false,
        connected: status?.connected ?? false,
        ...(status?.activeTransport !== undefined
          ? { activeTransport: status.activeTransport }
          : {}),
        ...(status?.activeRouteLabel !== undefined
          ? { activeRouteLabel: status.activeRouteLabel }
          : {}),
        ...(status?.routeKind !== undefined ? { routeKind: status.routeKind } : {}),
        ...(status?.wsUrl !== undefined ? { wsUrl: status.wsUrl } : {}),
        ...(host.lastConnectedAt !== undefined ? { lastConnectedAt: host.lastConnectedAt } : {}),
        ...(status?.pendingAttentionCount !== undefined
          ? { pendingAttentionCount: status.pendingAttentionCount }
          : {}),
        ...(tailscaleUrl !== undefined ? { tailscaleUrl } : {}),
        ...(cloudflareUrl !== undefined ? { cloudflareUrl } : {}),
        ...(localUrl !== undefined ? { localUrl } : {}),
      });
    }
    return result;
  }
}
