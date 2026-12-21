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
import { ulid } from "ulid";
import {
  type DeviceSigningIdentity,
  type E2eeSessionTarget,
  generateDeviceSigningKeyPair,
} from "./e2ee-transport.js";
import {
  type BiometricsPluginLike,
  isNativeCapacitorShell,
  type SecureStoragePluginLike,
} from "./native-plugins.js";

const VAULT_INDEX_KEY = "anyprojects.mobile.vault.index";
const VAULT_HOST_KEY_PREFIX = "anyprojects.mobile.vault.host.";
const VAULT_KEY_META_PREFIX = "anyprojects.mobile.vault.keymeta.";
const VAULT_PENDING_KEY_DELETES_KEY = "anyprojects.mobile.vault.pendingKeyDeletes";
const VAULT_PURGED_KEY_PREFIX = "anyprojects.mobile.vault.purgedKey.";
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
  readonly purgeGeneration?: number;
  readonly selectionGeneration?: number;
}

export interface DeviceKeyStore {
  put(keyHandleId: string, keyPair: CryptoKeyPair): Promise<void>;
  get(keyHandleId: string): Promise<CryptoKeyPair | null>;
  delete(keyHandleId: string): Promise<void>;
}

export const DEFAULT_BIOMETRIC_GRACE_MS = 5 * 60_000;

export class BiometricAuthError extends Error {
  readonly hostId?: string;
  constructor(message: string, hostId?: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "BiometricAuthError";
    if (hostId !== undefined) {
      this.hostId = hostId;
    }
  }
}

export interface HostVaultOptions {
  readonly secureStorage: SecureStoragePluginLike;
  readonly biometrics?: BiometricsPluginLike;
  readonly keyStore?: DeviceKeyStore;
  readonly platform?: PushPlatform;
  readonly defaultDeviceName?: string;
  readonly now?: () => number;
  readonly biometricGraceMs?: number;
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

export class DeviceKeyStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceKeyStoreError";
  }
}

export class HostKeyCleanupError extends Error {
  readonly hostId: string;

  constructor(hostId: string, cause?: unknown) {
    super(
      `Host ${hostId} was removed, but device key cleanup deferred (${cause instanceof Error ? cause.message : String(cause)})`,
    );
    this.name = "HostKeyCleanupError";
    this.hostId = hostId;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/**
 * Ephemeral in-memory `CryptoKeyPair` store for headless/unit-test environments without IndexedDB.
 */
export function createInMemoryDeviceKeyStore(): DeviceKeyStore {
  const memory = new Map<string, CryptoKeyPair>();
  return {
    async put(keyHandleId, keyPair) {
      memory.set(keyHandleId, keyPair);
    },
    async get(keyHandleId) {
      return memory.get(keyHandleId) ?? null;
    },
    async delete(keyHandleId) {
      memory.delete(keyHandleId);
    },
  };
}

/**
 * Stores non-extractable `CryptoKeyPair` handles in IndexedDB and fails closed on storage errors
 * instead of silently falling back to volatile RAM.
 */
export function createIndexedDbDeviceKeyStore(): DeviceKeyStore {
  const cache = new Map<string, CryptoKeyPair>();
  let dbPromise: Promise<IDBDatabase> | null = null;

  const resetDb = (target?: IDBDatabase): void => {
    if (target) {
      try {
        target.close();
      } catch {
        // ignore close error
      }
    }
    dbPromise = null;
  };

  const getDb = (): Promise<IDBDatabase> => {
    if (dbPromise !== null) {
      return dbPromise;
    }
    if (typeof globalThis.indexedDB === "undefined") {
      return Promise.reject(new DeviceKeyStoreError("IndexedDB is unavailable"));
    }
    let settledFailure = false;
    let opening: Promise<IDBDatabase> | null = null;
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const clearIfCurrent = () => {
        settledFailure = true;
        if (opening !== null && dbPromise === opening) {
          dbPromise = null;
        }
      };
      try {
        const request = globalThis.indexedDB.open(KEY_DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(KEY_DB_STORE)) {
            db.createObjectStore(KEY_DB_STORE);
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          if (settledFailure) {
            try {
              db.close();
            } catch {
              // ignore close error
            }
            return;
          }
          db.onversionchange = () => {
            try {
              db.close();
            } catch {
              // ignore close error
            }
            if (opening !== null && dbPromise === opening) {
              dbPromise = null;
            }
          };
          db.onclose = () => {
            if (opening !== null && dbPromise === opening) {
              dbPromise = null;
            }
          };
          resolve(db);
        };
        request.onerror = () => {
          clearIfCurrent();
          reject(
            new DeviceKeyStoreError(
              `Failed to open device key database: ${request.error?.message ?? "unknown error"}`,
            ),
          );
        };
        request.onblocked = () => {
          clearIfCurrent();
          reject(new DeviceKeyStoreError("Device key database open was blocked"));
        };
      } catch (err: unknown) {
        clearIfCurrent();
        reject(
          new DeviceKeyStoreError(
            `Failed to open device key database: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
    if (!settledFailure) {
      opening = promise;
      dbPromise = promise;
    }
    return promise;
  };

  return {
    async put(keyHandleId, keyPair) {
      const db = await getDb();
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(
            err instanceof DeviceKeyStoreError
              ? err
              : new DeviceKeyStoreError(
                  `Failed to persist device key: ${err instanceof Error ? err.message : String(err)}`,
                ),
          );
        };
        try {
          const tx = db.transaction(KEY_DB_STORE, "readwrite");
          tx.objectStore(KEY_DB_STORE).put(keyPair, keyHandleId);
          tx.oncomplete = () => {
            if (settled) return;
            settled = true;
            cache.set(keyHandleId, keyPair);
            resolve();
          };
          tx.onerror = () => fail(tx.error ?? new Error("Transaction error"));
          tx.onabort = () => fail(tx.error ?? new Error("Transaction aborted"));
        } catch (err: unknown) {
          resetDb(db);
          fail(err);
        }
      });
    },
    async get(keyHandleId) {
      const cached = cache.get(keyHandleId);
      if (cached) {
        return cached;
      }
      const db = await getDb();
      return await new Promise<CryptoKeyPair | null>((resolve, reject) => {
        let settled = false;
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(
            err instanceof DeviceKeyStoreError
              ? err
              : new DeviceKeyStoreError(
                  `Failed to read device key: ${err instanceof Error ? err.message : String(err)}`,
                ),
          );
        };
        try {
          const tx = db.transaction(KEY_DB_STORE, "readonly");
          const req = tx.objectStore(KEY_DB_STORE).get(keyHandleId);
          let val: CryptoKeyPair | undefined;
          req.onsuccess = () => {
            val = req.result as CryptoKeyPair | undefined;
          };
          req.onerror = () => fail(req.error ?? new Error("Request error"));
          tx.oncomplete = () => {
            if (settled) return;
            settled = true;
            if (val?.privateKey && val.publicKey) {
              cache.set(keyHandleId, val);
              resolve(val);
            } else {
              resolve(null);
            }
          };
          tx.onerror = () => fail(tx.error ?? new Error("Transaction error"));
          tx.onabort = () => fail(tx.error ?? new Error("Transaction aborted"));
        } catch (err: unknown) {
          resetDb(db);
          fail(err);
        }
      });
    },
    async delete(keyHandleId) {
      cache.delete(keyHandleId);
      const db = await getDb();
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(
            err instanceof DeviceKeyStoreError
              ? err
              : new DeviceKeyStoreError(
                  `Failed to delete device key: ${err instanceof Error ? err.message : String(err)}`,
                ),
          );
        };
        try {
          const tx = db.transaction(KEY_DB_STORE, "readwrite");
          tx.objectStore(KEY_DB_STORE).delete(keyHandleId);
          tx.oncomplete = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          tx.onerror = () => fail(tx.error ?? new Error("Transaction error"));
          tx.onabort = () => fail(tx.error ?? new Error("Transaction aborted"));
        } catch (err: unknown) {
          resetDb(db);
          fail(err);
        }
      });
    },
  };
}

function parseVaultIndexResult(raw: string | null): {
  readonly index: VaultIndex;
  readonly trusted: boolean;
} {
  if (raw === null) {
    return { index: { hostIds: [], activeHostId: null }, trusted: true };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || !Array.isArray(parsed["hostIds"])) {
      return { index: { hostIds: [], activeHostId: null }, trusted: false };
    }
    const rawIds = parsed["hostIds"];
    const hostIds = rawIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    const activeHostId =
      typeof parsed["activeHostId"] === "string" && hostIds.includes(parsed["activeHostId"])
        ? parsed["activeHostId"]
        : (hostIds[0] ?? null);
    return { index: { hostIds, activeHostId }, trusted: true };
  } catch {
    return { index: { hostIds: [], activeHostId: null }, trusted: false };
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
  private readonly biometricGraceMs: number;

  private readonly hosts = new Map<string, PairedHostRecord>();
  private readonly keyPairs = new Map<string, CryptoKeyPair>();
  private readonly hostLocks = new Map<string, Promise<void>>();
  private readonly purgeGenerationByHostId = new Map<string, number>();
  private readonly biometricInFlight = new Map<string, Promise<boolean>>();
  private readonly biometricQueueByHost = new Map<string, Promise<void>>();
  private readonly biometricUnlockedAt = new Map<string, number>();
  private readonly completedPairingTicketIds = new Set<string>();
  private readonly unloadedHostIds = new Set<string>();
  private readonly purgedKeyHandlesByHostId = new Map<string, Set<string>>();
  private indexWriteQueue: Promise<void> = Promise.resolve();
  private pendingDeleteQueue: Promise<void> = Promise.resolve();
  private selectionGeneration = 0;
  private indexTrusted = true;
  private activeHostId: string | null = null;
  private pendingPairing: PendingPairingSession | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(options: HostVaultOptions) {
    this.secureStorage = options.secureStorage;
    this.biometrics = options.biometrics;
    this.keyStore =
      options.keyStore ??
      (typeof globalThis.indexedDB !== "undefined" || isNativeCapacitorShell()
        ? createIndexedDbDeviceKeyStore()
        : createInMemoryDeviceKeyStore());
    this.platform = options.platform ?? "ios";
    this.defaultDeviceName =
      options.defaultDeviceName ?? (this.platform === "android" ? "Android" : "iPhone");
    this.now = options.now ?? Date.now;
    this.biometricGraceMs = Math.max(0, options.biometricGraceMs ?? DEFAULT_BIOMETRIC_GRACE_MS);
  }

  private withHostLock<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.hostLocks.get(hostId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.hostLocks.set(hostId, settled);
    void settled.then(() => {
      if (this.hostLocks.get(hostId) === settled) {
        this.hostLocks.delete(hostId);
      }
    });
    return run;
  }

  private enqueuePendingDeleteOp<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.pendingDeleteQueue.then(fn, fn);
    this.pendingDeleteQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async enqueuePendingKeyDelete(keyHandleId: string): Promise<void> {
    await this.enqueuePendingDeleteOp(async () => {
      const existing = await this.readPendingKeyDeletes();
      if (existing.includes(keyHandleId)) {
        return;
      }
      await this.secureStorage.set({
        key: VAULT_PENDING_KEY_DELETES_KEY,
        value: JSON.stringify([...existing, keyHandleId]),
      });
    });
  }

  private async readPendingKeyDeletes(): Promise<readonly string[]> {
    const { value: raw } = await this.secureStorage.get({ key: VAULT_PENDING_KEY_DELETES_KEY });
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("Stored pending key delete list is malformed");
    }
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  }

  private async flushPendingKeyDeletes(): Promise<void> {
    await this.enqueuePendingDeleteOp(async () => {
      const pending = await this.readPendingKeyDeletes();
      if (pending.length === 0) {
        return;
      }
      const remaining: string[] = [];
      for (const keyHandleId of pending) {
        try {
          await this.keyStore.delete(keyHandleId);
        } catch {
          remaining.push(keyHandleId);
        }
      }
      if (remaining.length === 0) {
        await this.secureStorage.remove({ key: VAULT_PENDING_KEY_DELETES_KEY });
      } else if (remaining.length !== pending.length) {
        await this.secureStorage.set({
          key: VAULT_PENDING_KEY_DELETES_KEY,
          value: JSON.stringify(remaining),
        });
      }
    });
  }

  private async tryDeleteKeyHandle(keyHandleId: string): Promise<void> {
    try {
      await this.keyStore.delete(keyHandleId);
    } catch {
      await this.enqueuePendingKeyDelete(keyHandleId);
    }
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
    await this.flushPendingKeyDeletes().catch(() => {});
    this.hosts.clear();
    this.keyPairs.clear();
    this.unloadedHostIds.clear();

    const { value: rawIndex } = await this.secureStorage.get({ key: VAULT_INDEX_KEY });
    const { index, trusted: indexTrusted } = parseVaultIndexResult(rawIndex);
    this.indexTrusted = indexTrusted;
    const validIds: string[] = [];
    let hadReadErrors = false;
    let candidateHostIds: readonly string[] = index.hostIds;
    let recoveredFromKeys = false;

    const blockedKeyHandles = new Set<string>();

    if (!indexTrusted && typeof this.secureStorage.keys === "function") {
      try {
        const { value: rawKeys } = await this.secureStorage.keys();
        const sortedKeys = [...rawKeys].sort();
        for (const key of sortedKeys) {
          if (!key.startsWith(VAULT_PURGED_KEY_PREFIX)) {
            continue;
          }
          const keyHandleId = key.slice(VAULT_PURGED_KEY_PREFIX.length);
          if (keyHandleId.length > 0) {
            blockedKeyHandles.add(keyHandleId);
          }
        }
        try {
          for (const pendingHandle of await this.readPendingKeyDeletes()) {
            blockedKeyHandles.add(pendingHandle);
          }
        } catch {
          hadReadErrors = true;
        }
        const recovered: string[] = [];
        for (const key of sortedKeys) {
          if (key.startsWith(VAULT_HOST_KEY_PREFIX)) {
            const hostId = key.slice(VAULT_HOST_KEY_PREFIX.length);
            if (hostId.length > 0) {
              recovered.push(hostId);
            }
          }
        }
        candidateHostIds = recovered;
        recoveredFromKeys = true;
      } catch {
        hadReadErrors = true;
      }
    }

    const loadedEntries = await Promise.all(
      candidateHostIds.map(async (hostId) => {
        let rawHost: string | null = null;
        try {
          const res = await this.secureStorage.get({
            key: `${VAULT_HOST_KEY_PREFIX}${hostId}`,
          });
          rawHost = res.value;
        } catch {
          return { kind: "read_error" as const, hostId };
        }
        const record = parsePairedHostRecord(rawHost);
        if (!record) {
          return { kind: "skip" as const };
        }
        if (!indexTrusted && blockedKeyHandles.has(record.keyHandleId)) {
          return { kind: "skip" as const };
        }
        let keyPair: CryptoKeyPair | null = null;
        try {
          keyPair = await this.keyStore.get(record.keyHandleId);
        } catch {
          return { kind: "read_error" as const, hostId };
        }
        if (!keyPair) {
          return { kind: "skip" as const };
        }
        return { kind: "ok" as const, record, keyPair };
      }),
    );

    for (const entry of loadedEntries) {
      if (entry.kind === "read_error") {
        hadReadErrors = true;
        this.unloadedHostIds.add(entry.hostId);
      } else if (entry.kind === "ok") {
        this.hosts.set(entry.record.hostId, entry.record);
        this.keyPairs.set(entry.record.keyHandleId, entry.keyPair);
        validIds.push(entry.record.hostId);
      }
    }

    this.activeHostId =
      index.activeHostId && this.hosts.has(index.activeHostId)
        ? index.activeHostId
        : (validIds[0] ?? null);

    if (
      indexTrusted &&
      !hadReadErrors &&
      (validIds.length !== index.hostIds.length || this.activeHostId !== index.activeHostId)
    ) {
      await this.persistIndex();
    } else if (!indexTrusted && recoveredFromKeys && !hadReadErrors) {
      await this.persistIndex(true);
      this.indexTrusted = true;
    }
    await this.flushPurgedKeyMarkers(candidateHostIds, indexTrusted && !hadReadErrors).catch(
      () => {},
    );
    this.notify();
  }

  private async readStoredKeyHandleFromMeta(hostId: string): Promise<string | undefined> {
    try {
      const rawMeta = (await this.secureStorage.get({ key: `${VAULT_KEY_META_PREFIX}${hostId}` }))
        .value;
      if (!rawMeta) {
        return undefined;
      }
      const parsed: unknown = JSON.parse(rawMeta);
      if (
        isPlainRecord(parsed) &&
        typeof parsed["keyHandleId"] === "string" &&
        parsed["keyHandleId"].length > 0
      ) {
        return parsed["keyHandleId"];
      }
    } catch {
      // ignore malformed or unreadable key metadata
    }
    return undefined;
  }

  private async readStoredPurgeMarkerHandlesForHost(hostId: string): Promise<readonly string[]> {
    if (typeof this.secureStorage.keys !== "function") {
      return [];
    }
    try {
      const { value: rawKeys } = await this.secureStorage.keys();
      const allKeys = [...rawKeys].sort();
      const matched: string[] = [];
      for (const key of allKeys) {
        if (!key.startsWith(VAULT_PURGED_KEY_PREFIX)) {
          continue;
        }
        const markerHostId = (await this.secureStorage.get({ key }).catch(() => ({ value: null })))
          .value;
        if (markerHostId === hostId) {
          const handle = key.slice(VAULT_PURGED_KEY_PREFIX.length);
          if (handle.length > 0) {
            matched.push(handle);
          }
        }
      }
      return matched;
    } catch {
      return [];
    }
  }

  private async flushPurgedKeyMarkers(
    indexHostIds: readonly string[],
    cleanupOrphans: boolean,
  ): Promise<void> {
    if (typeof this.secureStorage.keys !== "function") {
      return;
    }
    const { value: rawKeys } = await this.secureStorage.keys();
    const allKeys = [...rawKeys].sort();
    for (const key of allKeys) {
      if (key.startsWith(VAULT_PURGED_KEY_PREFIX)) {
        const keyHandleId = key.slice(VAULT_PURGED_KEY_PREFIX.length);
        const markerHostId = (await this.secureStorage.get({ key }).catch(() => ({ value: null })))
          .value;
        if (!keyHandleId) {
          continue;
        }
        const runCleanup = async () => {
          const activeKeyHandles = new Set(
            [...this.hosts.values()].map((host) => host.keyHandleId),
          );
          if (activeKeyHandles.has(keyHandleId)) {
            await this.secureStorage.remove({ key }).catch(() => {});
            return;
          }
          try {
            await this.keyStore.delete(keyHandleId);
            await this.secureStorage.remove({ key }).catch(() => {});
          } catch {
            // Retain the non-restoring marker for a subsequent startup or purge retry.
          }
        };
        if (markerHostId) {
          await this.withHostLock(markerHostId, runCleanup);
        } else {
          await runCleanup();
        }
        continue;
      }
      if (key.startsWith(VAULT_HOST_KEY_PREFIX)) {
        if (!cleanupOrphans) {
          continue;
        }
        const hostId = key.slice(VAULT_HOST_KEY_PREFIX.length);
        await this.withHostLock(hostId, async () => {
          if (
            indexHostIds.includes(hostId) ||
            this.hosts.has(hostId) ||
            this.unloadedHostIds.has(hostId)
          ) {
            return;
          }
          const rawHost = (await this.secureStorage.get({ key }).catch(() => ({ value: null })))
            .value;
          const parsedHost = parsePairedHostRecord(rawHost);
          const activeKeyHandles = new Set(
            [...this.hosts.values()].map((host) => host.keyHandleId),
          );
          if (parsedHost?.keyHandleId && !activeKeyHandles.has(parsedHost.keyHandleId)) {
            try {
              await this.keyStore.delete(parsedHost.keyHandleId);
            } catch {
              return;
            }
          }
          await this.secureStorage.remove({ key }).catch(() => {});
        });
        continue;
      }
      if (key.startsWith(VAULT_KEY_META_PREFIX)) {
        if (!cleanupOrphans) {
          continue;
        }
        const hostId = key.slice(VAULT_KEY_META_PREFIX.length);
        await this.withHostLock(hostId, async () => {
          if (
            indexHostIds.includes(hostId) ||
            this.hosts.has(hostId) ||
            this.unloadedHostIds.has(hostId)
          ) {
            return;
          }
          const hostExists = await this.secureStorage
            .get({ key: `${VAULT_HOST_KEY_PREFIX}${hostId}` })
            .then((res) => res.value !== null)
            .catch(() => true);
          if (hostExists) {
            return;
          }
          const keyHandleId = await this.readStoredKeyHandleFromMeta(hostId);
          const activeKeyHandles = new Set(
            [...this.hosts.values()].map((host) => host.keyHandleId),
          );
          if (!keyHandleId || activeKeyHandles.has(keyHandleId)) {
            return;
          }
          try {
            await this.keyStore.delete(keyHandleId);
            await this.secureStorage.remove({ key }).catch(() => {});
          } catch {
            // Retain orphaned keymeta for a subsequent startup retry.
          }
        });
      }
    }
  }

  private mutateIndex<T>(
    compute: () => {
      index: VaultIndex;
      commit: () => T;
      excludeUnloadedHostId?: string;
    },
    options?: {
      readonly allowUntrustedRepair?: boolean;
      readonly skipPersistWhenUntrusted?: boolean;
    },
  ): Promise<T> {
    const task = this.indexWriteQueue.then(async () => {
      if (!this.indexTrusted && !options?.allowUntrustedRepair) {
        if (options?.skipPersistWhenUntrusted) {
          return compute().commit();
        }
        throw new Error(
          "Vault index is corrupted or untrusted; refusing to overwrite stored hosts.",
        );
      }
      const plan = compute();
      const filteredUnloaded =
        plan.excludeUnloadedHostId !== undefined
          ? [...this.unloadedHostIds].filter((id) => id !== plan.excludeUnloadedHostId)
          : [...this.unloadedHostIds];
      const nextIndex: VaultIndex = {
        hostIds: [...new Set([...plan.index.hostIds, ...filteredUnloaded])],
        activeHostId: plan.index.activeHostId,
      };
      await this.secureStorage.set({
        key: VAULT_INDEX_KEY,
        value: JSON.stringify(nextIndex),
      });
      return plan.commit();
    });
    this.indexWriteQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private persistIndex(allowUntrustedRepair = false): Promise<void> {
    return this.mutateIndex(
      () => ({
        index: {
          hostIds: [...this.hosts.keys()],
          activeHostId: this.activeHostId,
        },
        commit: () => undefined,
      }),
      allowUntrustedRepair ? { allowUntrustedRepair: true } : undefined,
    );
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

  hasCompletedPairingTicket(ticketId: string): boolean {
    return this.completedPairingTicketIds.has(ticketId);
  }

  async selectHost(hostId: string): Promise<void> {
    if (!this.hosts.has(hostId)) {
      return;
    }
    this.pendingPairing = null;
    this.selectionGeneration += 1;
    await this.mutateIndex(
      () => {
        const targetActive = this.hosts.has(hostId) ? hostId : this.activeHostId;
        return {
          index: {
            hostIds: [...this.hosts.keys()],
            activeHostId: targetActive,
          },
          commit: () => {
            if (this.hosts.has(hostId)) {
              this.activeHostId = hostId;
            }
          },
        };
      },
      { skipPersistWhenUntrusted: true },
    );
    this.notify();
  }

  /**
   * Starts a one-time pairing attempt in memory only (never written to disk before handshake ok).
   */
  async beginPairing(
    qrPayload: MobilePairingTicketQrPayload,
    deviceNameOverride?: string,
  ): Promise<PendingPairingSession> {
    if (!this.indexTrusted) {
      throw new Error("Vault index is corrupted or untrusted; refusing to overwrite stored hosts.");
    }
    const nowMs = this.now();
    if (nowMs >= qrPayload.expiresAt) {
      throw new Error("Pairing ticket has expired");
    }
    const purgeGeneration = this.purgeGenerationByHostId.get(qrPayload.hostId) ?? 0;
    this.selectionGeneration += 1;
    const selectionGeneration = this.selectionGeneration;
    const identity = await generateDeviceSigningKeyPair();
    if (this.now() >= qrPayload.expiresAt) {
      throw new Error("Pairing ticket has expired. Scan a new QR code to retry.");
    }
    const session: PendingPairingSession = {
      qrPayload,
      deviceName:
        deviceNameOverride?.trim() || qrPayload.suggestedDeviceName || this.defaultDeviceName,
      platform: this.platform,
      identity,
      startedAt: nowMs,
      purgeGeneration,
      selectionGeneration,
    };
    if (
      this.selectionGeneration !== selectionGeneration ||
      (this.purgeGenerationByHostId.get(qrPayload.hostId) ?? 0) !== purgeGeneration
    ) {
      return session;
    }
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

  consumePendingPairing(
    pending: PendingPairingSession,
    options?: { readonly silent?: boolean },
  ): void {
    if (this.pendingPairing === pending) {
      this.pendingPairing = null;
      if (!options?.silent) {
        this.notify();
      }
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

    const startPurgeGen =
      pending.purgeGeneration ?? this.purgeGenerationByHostId.get(authOk.hostId) ?? 0;

    return await this.withHostLock(authOk.hostId, async () => {
      if (!this.indexTrusted) {
        throw new Error(
          "Vault index is corrupted or untrusted; refusing to overwrite stored hosts.",
        );
      }
      if ((this.purgeGenerationByHostId.get(authOk.hostId) ?? 0) !== startPurgeGen) {
        throw new Error(`Host ${authOk.hostId} was purged during pairing`);
      }

      const existing = this.hosts.get(authOk.hostId);
      const wasUnloaded = !existing && this.unloadedHostIds.has(authOk.hostId);
      let existingHostRaw: string | null = null;
      let existingKeyMetaRaw: string | null = null;
      let unloadedPriorHost: PairedHostRecord | null = null;
      if (wasUnloaded) {
        // Unloaded hosts could not be read at startup (e.g. locked keychain); snapshot their
        // persisted records strictly before overwriting so rollback stays lossless or we abort cleanly.
        existingHostRaw = (
          await this.secureStorage.get({
            key: `${VAULT_HOST_KEY_PREFIX}${authOk.hostId}`,
          })
        ).value;
        existingKeyMetaRaw = (
          await this.secureStorage.get({
            key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}`,
          })
        ).value;
        unloadedPriorHost = parsePairedHostRecord(existingHostRaw);
      } else if (existing) {
        try {
          existingKeyMetaRaw = (
            await this.secureStorage.get({
              key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}`,
            })
          ).value;
        } catch {
          existingKeyMetaRaw = null;
        }
      }
      const priorHost = existing ?? unloadedPriorHost;
      const keyHandleId = `key_${authOk.hostId}_${authOk.deviceId}_${ulid()}`;
      const nowMs = this.now();
      const biometricsEnabled = priorHost?.biometricsEnabled ?? false;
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
        routes: [...authOk.routes],
        preferredTransport: priorHost?.preferredTransport ?? "auto",
        ...(priorHost?.customRouteUrl !== undefined
          ? { customRouteUrl: priorHost.customRouteUrl }
          : {}),
        biometricsEnabled,
        pushSettings: priorHost?.pushSettings ?? DEFAULT_MOBILE_PUSH_SETTINGS,
        keyHandleId,
        pairedAt: priorHost?.pairedAt ?? nowMs,
        lastConnectedAt: nowMs,
      };

      await this.keyStore.put(keyHandleId, pending.identity.keyPair);
      try {
        await this.secureStorage.set({
          key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}`,
          value: JSON.stringify(keyMeta),
        });
        await this.persistHost(record);
        if ((this.purgeGenerationByHostId.get(authOk.hostId) ?? 0) !== startPurgeGen) {
          throw new Error(`Host ${authOk.hostId} was purged during pairing`);
        }
        await this.mutateIndex(() => {
          if ((this.purgeGenerationByHostId.get(authOk.hostId) ?? 0) !== startPurgeGen) {
            throw new Error(`Host ${authOk.hostId} was purged during pairing`);
          }
          const selectionChanged =
            pending.selectionGeneration !== undefined &&
            this.selectionGeneration !== pending.selectionGeneration;
          const canKeepActiveSelection =
            selectionChanged && this.activeHostId !== null && this.hosts.has(this.activeHostId);
          const nextActiveHostId = canKeepActiveSelection ? this.activeHostId : record.hostId;
          return {
            index: {
              hostIds: [...new Set([...this.hosts.keys(), record.hostId])],
              activeHostId: nextActiveHostId,
            },
            commit: () => {
              this.keyPairs.set(keyHandleId, pending.identity.keyPair);
              this.hosts.set(record.hostId, record);
              this.unloadedHostIds.delete(record.hostId);
              this.activeHostId = nextActiveHostId;
              if (this.pendingPairing === pending) {
                this.pendingPairing = null;
              }
            },
          };
        });
      } catch (err: unknown) {
        const newKeyRes = await this.deleteOrMarkKeyHandle(authOk.hostId, keyHandleId);
        if (existing || (wasUnloaded && existingHostRaw !== null)) {
          // Even if purgeHost started waiting on withHostLock during pairing, purgeHost has
          // not committed logical removal yet; restore the prior host intact so a failed purge
          // leaves the host usable and a succeeding purge reclaims priorHost.keyHandleId itself.
          if (existing) {
            await this.persistHost(existing).catch(() => {});
          } else if (existingHostRaw !== null) {
            await this.secureStorage
              .set({
                key: `${VAULT_HOST_KEY_PREFIX}${authOk.hostId}`,
                value: existingHostRaw,
              })
              .catch(() => {});
          }
          if (existingKeyMetaRaw !== null) {
            await this.secureStorage
              .set({
                key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}`,
                value: existingKeyMetaRaw,
              })
              .catch(() => {});
          } else {
            await this.secureStorage
              .remove({ key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}` })
              .catch(() => {});
          }
        } else {
          await this.secureStorage
            .remove({ key: `${VAULT_HOST_KEY_PREFIX}${authOk.hostId}` })
            .catch(() => {});
          if (newKeyRes.ok || newKeyRes.markerPersisted) {
            await this.secureStorage
              .remove({ key: `${VAULT_KEY_META_PREFIX}${authOk.hostId}` })
              .catch(() => {});
          }
        }
        await this.persistIndex().catch(() => {});
        throw err;
      }

      if (priorHost && priorHost.keyHandleId !== keyHandleId) {
        await this.deleteOrMarkKeyHandle(record.hostId, priorHost.keyHandleId);
      }

      if (this.completedPairingTicketIds.size >= 64) {
        const oldest = this.completedPairingTicketIds.values().next().value;
        if (oldest !== undefined) {
          this.completedPairingTicketIds.delete(oldest);
        }
      }
      this.completedPairingTicketIds.add(pending.qrPayload.ticketId);
      this.notify();
      return record;
    });
  }

  async recordResumeAuthOk(
    authOk: E2eeServerAuthOkPayload,
    connectedRoute?: {
      readonly kind: string;
      readonly wsUrl: string;
      readonly label: string;
    } | null,
  ): Promise<PairedHostRecord | null> {
    return await this.withHostLock(authOk.hostId, async () => {
      const existing = this.hosts.get(authOk.hostId);
      if (!existing) {
        return null;
      }
      const nextRoutes: CompanionRouteEndpoint[] = [...authOk.routes];
      // Preserve the route that just succeeded during resume if the host omitted it while
      // transports (e.g., Tailscale serve) are still initializing after daemon startup.
      if (
        connectedRoute &&
        (connectedRoute.kind === "lan" ||
          connectedRoute.kind === "tailscale" ||
          connectedRoute.kind === "cloudflared") &&
        !nextRoutes.some((r) => r.wsUrl === connectedRoute.wsUrl)
      ) {
        nextRoutes.push({
          kind: connectedRoute.kind,
          wsUrl: connectedRoute.wsUrl,
          label: connectedRoute.label,
        });
      }
      const updated: PairedHostRecord = {
        ...existing,
        hostName: authOk.hostName,
        deviceName: authOk.deviceName,
        scope: authOk.scope,
        hostKeyFingerprint: authOk.publicKeyFingerprint,
        ...(authOk.routeHintKeyHex !== undefined
          ? { routeHintKeyHex: authOk.routeHintKeyHex }
          : {}),
        routes: nextRoutes,
        lastConnectedAt: this.now(),
      };
      await this.persistHost(updated);
      this.hosts.set(updated.hostId, updated);
      this.notify();
      return updated;
    });
  }

  async updateRoutes(
    hostId: string,
    routes: readonly CompanionRouteEndpoint[],
  ): Promise<PairedHostRecord | null> {
    return await this.withHostLock(hostId, async () => {
      const existing = this.hosts.get(hostId);
      if (!existing) {
        return null;
      }
      const updated: PairedHostRecord = {
        ...existing,
        routes: [...routes],
      };
      await this.persistHost(updated);
      this.hosts.set(hostId, updated);
      this.notify();
      return updated;
    });
  }

  async updateHostSettings(
    hostId: string,
    patch: MobileHostSettingsPatch,
  ): Promise<PairedHostRecord | null> {
    return await this.withHostLock(hostId, async () => {
      const initial = this.hosts.get(hostId);
      if (!initial) {
        return null;
      }
      if (patch.biometricsEnabled === true && initial.biometricsEnabled !== true) {
        await this.verifyBiometricsIfAvailable(
          `Enable biometric lock for ${initial.hostName}`,
          hostId,
          { bypassGrace: true, forceRequire: true },
        );
      } else if (patch.biometricsEnabled === false && initial.biometricsEnabled === true) {
        await this.verifyBiometricsIfAvailable(
          `Disable biometric lock for ${initial.hostName}`,
          hostId,
          { bypassGrace: true },
        );
      }

      let prevKeyMetaRaw: string | null = null;
      let keyMetaUpdated = false;
      if (patch.biometricsEnabled !== undefined) {
        const { value: rawMeta } = await this.secureStorage.get({
          key: `${VAULT_KEY_META_PREFIX}${hostId}`,
        });
        if (rawMeta) {
          try {
            const parsedMeta = JSON.parse(rawMeta) as KeychainKeyMetadata;
            prevKeyMetaRaw = rawMeta;
            await this.secureStorage.set({
              key: `${VAULT_KEY_META_PREFIX}${hostId}`,
              value: JSON.stringify({
                ...parsedMeta,
                biometricProtected: patch.biometricsEnabled,
              }),
            });
            keyMetaUpdated = true;
          } catch {
            // ignore malformed key metadata
          }
        }
      }

      const existing = this.hosts.get(hostId);
      if (!existing) {
        return null;
      }
      const nextCustomUrl =
        patch.customRouteUrl !== undefined ? patch.customRouteUrl.trim() : existing.customRouteUrl;
      const nextBiometrics =
        patch.biometricsEnabled !== undefined
          ? patch.biometricsEnabled
          : existing.biometricsEnabled;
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

      const nextRecord: PairedHostRecord =
        patch.customRouteUrl !== undefined && patch.customRouteUrl.trim().length === 0
          ? (() => {
              const { customRouteUrl: _removed, ...withoutCustom } = updated;
              return withoutCustom;
            })()
          : updated;

      try {
        await this.persistHost(nextRecord);
      } catch (err: unknown) {
        if (keyMetaUpdated && prevKeyMetaRaw !== null) {
          await this.secureStorage
            .set({
              key: `${VAULT_KEY_META_PREFIX}${hostId}`,
              value: prevKeyMetaRaw,
            })
            .catch(() => {});
        }
        throw err;
      }
      this.hosts.set(hostId, nextRecord);
      if (patch.biometricsEnabled === false) {
        this.biometricUnlockedAt.delete(hostId);
      }
      this.notify();
      return nextRecord;
    });
  }

  getPushSettings(hostId: string): MobilePushSettings {
    return this.hosts.get(hostId)?.pushSettings ?? DEFAULT_MOBILE_PUSH_SETTINGS;
  }

  async updatePushSettings(
    hostId: string,
    patch: MobilePushSettingsPatch,
  ): Promise<MobilePushSettings> {
    return await this.withHostLock(hostId, async () => {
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
      await this.persistHost(updated);
      this.hosts.set(hostId, updated);
      this.notify();
      return nextPush;
    });
  }

  private async deleteOrMarkKeyHandle(
    hostId: string,
    keyHandleId: string,
  ): Promise<{
    readonly ok: boolean;
    readonly markerPersisted: boolean;
    readonly error?: unknown;
  }> {
    this.keyPairs.delete(keyHandleId);
    try {
      await this.tryDeleteKeyHandle(keyHandleId);
      this.purgedKeyHandlesByHostId.get(hostId)?.delete(keyHandleId);
      if ((this.purgedKeyHandlesByHostId.get(hostId)?.size ?? 0) === 0) {
        this.purgedKeyHandlesByHostId.delete(hostId);
      }
      await this.secureStorage
        .remove({ key: `${VAULT_PURGED_KEY_PREFIX}${keyHandleId}` })
        .catch(() => {});
      return { ok: true, markerPersisted: true };
    } catch (err: unknown) {
      let handles = this.purgedKeyHandlesByHostId.get(hostId);
      if (!handles) {
        handles = new Set<string>();
        this.purgedKeyHandlesByHostId.set(hostId, handles);
      }
      handles.add(keyHandleId);
      let markerPersisted = false;
      try {
        await this.secureStorage.set({
          key: `${VAULT_PURGED_KEY_PREFIX}${keyHandleId}`,
          value: hostId,
        });
        markerPersisted = true;
      } catch {
        // Callers preserve existing keymeta if marker persistence also fails.
      }
      return { ok: false, markerPersisted, error: err };
    }
  }

  /**
   * Purges all persisted credentials, `routeHintKey`, Keychain metadata, and non-extractable
   * `CryptoKeyPair` handles for `hostId` (invoked automatically on `4403` revocation or unpair).
   */
  async purgeHost(hostId: string): Promise<void> {
    this.purgeGenerationByHostId.set(hostId, (this.purgeGenerationByHostId.get(hostId) ?? 0) + 1);
    if (this.pendingPairing?.qrPayload.hostId === hostId) {
      this.pendingPairing = null;
    }
    await this.withHostLock(hostId, async () => {
      const existing = this.hosts.get(hostId);
      const pendingHandles = this.purgedKeyHandlesByHostId.get(hostId) ?? new Set<string>();
      const storedMarkerHandles = await this.readStoredPurgeMarkerHandlesForHost(hostId);
      const metaKeyHandleId = await this.readStoredKeyHandleFromMeta(hostId);
      const handlesToDelete = new Set<string>(pendingHandles);
      if (existing?.keyHandleId) {
        handlesToDelete.add(existing.keyHandleId);
      }
      for (const h of storedMarkerHandles) {
        handlesToDelete.add(h);
      }
      if (metaKeyHandleId) {
        handlesToDelete.add(metaKeyHandleId);
      }

      // Commit logical removal in the index queue first: if index persistence fails, no
      // credentials have been destroyed and the host stays intact and usable. When the vault
      // index is untrusted, keep the raw index untouched so unloaded hosts are not lost while
      // still purging this host from memory and disk (e.g. on 4403 revocation).
      await this.mutateIndex(
        () => {
          const remainingIds = [...this.hosts.keys()].filter((id) => id !== hostId);
          const nextActiveHostId =
            this.activeHostId === hostId ? (remainingIds[0] ?? null) : this.activeHostId;
          return {
            index: {
              hostIds: remainingIds,
              activeHostId: nextActiveHostId,
            },
            excludeUnloadedHostId: hostId,
            commit: () => {
              this.hosts.delete(hostId);
              this.biometricUnlockedAt.delete(hostId);
              this.unloadedHostIds.delete(hostId);
              if (this.activeHostId === hostId) {
                this.activeHostId = nextActiveHostId;
              }
            },
          };
        },
        { skipPersistWhenUntrusted: true },
      );

      let cleanupError: unknown;
      let metaHandleSecured = metaKeyHandleId === undefined;
      for (const keyHandleId of handlesToDelete) {
        const res = await this.deleteOrMarkKeyHandle(hostId, keyHandleId);
        if (!res.ok) {
          cleanupError ??= res.error;
        }
        if (keyHandleId === metaKeyHandleId && (res.ok || res.markerPersisted)) {
          metaHandleSecured = true;
        }
      }

      try {
        await this.secureStorage.remove({ key: `${VAULT_HOST_KEY_PREFIX}${hostId}` });
      } catch (err: unknown) {
        cleanupError ??= err;
      }
      if (metaHandleSecured) {
        try {
          await this.secureStorage.remove({ key: `${VAULT_KEY_META_PREFIX}${hostId}` });
        } catch (err: unknown) {
          cleanupError ??= err;
        }
      }
      await this.flushPendingKeyDeletes().catch(() => {});
      this.notify();
      if (cleanupError !== undefined) {
        throw new HostKeyCleanupError(hostId, cleanupError);
      }
    });
  }

  clearBiometricUnlock(hostId?: string): void {
    if (hostId !== undefined) {
      this.biometricUnlockedAt.delete(hostId);
      return;
    }
    this.biometricUnlockedAt.clear();
  }

  /**
   * Slides the biometric unlock timestamp forward when `hostId` is already unlocked and still
   * inside the active grace window. Never unlocks a locked or expired host.
   */
  touchBiometricUnlockIfWithinGrace(hostId: string): boolean {
    const unlockedAt = this.biometricUnlockedAt.get(hostId);
    if (unlockedAt === undefined) {
      return false;
    }
    const nowMs = this.now();
    const elapsed = nowMs - unlockedAt;
    if (elapsed < 0 || elapsed >= this.biometricGraceMs) {
      return false;
    }
    this.biometricUnlockedAt.set(hostId, nowMs);
    return true;
  }

  async verifyBiometricsIfAvailable(
    reason: string,
    hostId?: string,
    options?: { readonly bypassGrace?: boolean; readonly forceRequire?: boolean },
  ): Promise<boolean> {
    const bypassGrace = options?.bypassGrace === true;
    const forceRequire = options?.forceRequire === true;
    const isRequiredNow = (): boolean =>
      forceRequire || (hostId ? this.hosts.get(hostId)?.biometricsEnabled === true : false);
    const isWithinGrace = (): boolean => {
      if (!hostId || bypassGrace) {
        return false;
      }
      const unlockedAt = this.biometricUnlockedAt.get(hostId);
      if (unlockedAt === undefined) {
        return false;
      }
      const elapsed = this.now() - unlockedAt;
      return elapsed >= 0 && elapsed < this.biometricGraceMs;
    };

    const requireBiometrics = isRequiredNow();
    if (hostId && !requireBiometrics) {
      return true;
    }
    if (isWithinGrace()) {
      return true;
    }
    if (!this.biometrics) {
      if (requireBiometrics) {
        throw new BiometricAuthError(
          "Biometric authentication is required for this host but is unavailable. Remove and re-pair this host if biometrics can no longer be used.",
          hostId,
        );
      }
      return true;
    }
    const biometrics = this.biometrics;
    const inflightKey = hostId ?? "__default__";
    // Coalesce concurrent normal unlock prompts for the same host, but NEVER let a security
    // setting change (bypassGrace) piggyback on an in-flight unlock prompt.
    if (!bypassGrace) {
      const existing = this.biometricInFlight.get(inflightKey);
      if (existing) {
        return existing;
      }
    }
    const prevQueue = this.biometricQueueByHost.get(inflightKey) ?? Promise.resolve();
    const runPrompt = async (): Promise<boolean> => {
      const requiredNow = isRequiredNow();
      if (hostId && !requiredNow) {
        return true;
      }
      if (isWithinGrace()) {
        return true;
      }
      try {
        const status = await biometrics.isAvailable();
        if (!status.isAvailable) {
          if (requiredNow) {
            throw new BiometricAuthError(
              "Biometric authentication is required for this host but is unavailable. Remove and re-pair this host if biometrics can no longer be used.",
              hostId,
            );
          }
          return true;
        }
        await biometrics.verifyIdentity({ reason });
      } catch (err: unknown) {
        if (hostId) {
          this.biometricUnlockedAt.delete(hostId);
        }
        throw err instanceof BiometricAuthError
          ? err
          : new BiometricAuthError(err instanceof Error ? err.message : String(err), hostId, err);
      }
      if (hostId) {
        this.biometricUnlockedAt.set(hostId, this.now());
      }
      return true;
    };
    const task = prevQueue.then(runPrompt, runPrompt);
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.biometricQueueByHost.set(inflightKey, settled);
    void settled.then(() => {
      if (this.biometricQueueByHost.get(inflightKey) === settled) {
        this.biometricQueueByHost.delete(inflightKey);
      }
    });
    if (!bypassGrace) {
      const tracked = task.finally(() => {
        if (this.biometricInFlight.get(inflightKey) === tracked) {
          this.biometricInFlight.delete(inflightKey);
        }
      });
      this.biometricInFlight.set(inflightKey, tracked);
      return tracked;
    }
    return task;
  }

  getDeviceKeyPair(hostId: string): CryptoKeyPair | null {
    const host = this.hosts.get(hostId);
    if (!host) {
      return null;
    }
    return this.keyPairs.get(host.keyHandleId) ?? null;
  }

  async buildSessionTarget(
    wsUrlOverride?: string,
    pendingOverride?: PendingPairingSession | null,
  ): Promise<E2eeSessionTarget | null> {
    const pending = pendingOverride !== undefined ? pendingOverride : this.getPendingPairing();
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
    if (host.biometricsEnabled === true) {
      await this.verifyBiometricsIfAvailable(`Unlock device key for ${host.hostName}`, host.hostId);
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
      readonly mdnsUrl?: string | undefined;
    },
  ): readonly MobileHostSummary[] {
    const result: MobileHostSummary[] = [];
    for (const host of this.hosts.values()) {
      const tailscaleUrl = host.routes.find((r) => r.kind === "tailscale")?.wsUrl;
      const cloudflareUrl = host.routes.find((r) => r.kind === "cloudflared")?.wsUrl;
      const storedLocalUrl = host.routes.find((r) => r.kind === "lan")?.wsUrl;
      const status = statusProvider?.(host);
      const mdnsUrl = status?.mdnsUrl;
      const localUrl = storedLocalUrl ?? status?.localUrl;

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
        ...(mdnsUrl !== undefined ? { mdnsUrl } : {}),
        preferredTransport: host.preferredTransport,
        ...(host.customRouteUrl !== undefined ? { customRouteUrl: host.customRouteUrl } : {}),
      });
    }
    return result;
  }
}
