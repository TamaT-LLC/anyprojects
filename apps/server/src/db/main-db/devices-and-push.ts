import type { DeviceTokenRow } from "../../remote/pairing.js";
import {
  type ActivePushSubscriptionRecord,
  type CompanionSettingsRecord,
  DEFAULT_COMPANION_SETTINGS,
  mapActivePushSubscriptionRow,
  mapCompanionSettingsRow,
  mapDeviceTokenRow,
  mapPairedDeviceRecordRow,
  mapPushSubscriptionRow,
  type PushSubscriptionRecord,
  type RawActivePushSubscriptionRow,
  type RawCompanionSettingsRow,
  type RawDeviceTokenRow,
  type RawPairedDeviceRecordRow,
  type RawPushSubscriptionRow,
} from "../phase5-rows.js";
import type { Database, DbConnection, DbReader } from "./connection.js";
import type {
  PairedDeviceRecord,
  PushPlatform,
  PushPrivacyMode,
  PushSubscriptionFilter,
} from "./contracts.js";

const DEVICE_TOKEN_ACTIVE_CACHE_TTL_MS = 5_000;
const MAX_DEVICE_TOKEN_ACTIVE_CACHE_ENTRIES = 256;

export function createRevokeDeviceTokenTransaction(
  db: DbConnection,
): Database.Transaction<(id: string, revokedAt: number) => void> {
  return db.writer.transaction((id: string, revokedAt: number) => {
    db.prepareWrite(
      `UPDATE device_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?`,
    ).run(revokedAt, id);
    db.prepareWrite(`DELETE FROM device_push_subscriptions WHERE device_id = ?`).run(id);
  });
}

export function insertDeviceToken(db: DbConnection, row: DeviceTokenRow): void {
  db.prepareWrite(
    `INSERT INTO device_tokens
         (id, device_name, scope, token_hash, token_prefix,
          auth_method, public_key_spki, public_key_fingerprint, route_hint_key_hex,
          created_at, expires_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.deviceName,
    row.scope,
    row.tokenHash,
    row.tokenPrefix,
    row.authMethod ?? "token",
    row.publicKeySpki ?? null,
    row.publicKeyFingerprint ?? null,
    row.routeHintKeyHex ?? null,
    row.createdAt,
    row.expiresAt,
    row.lastUsedAt,
    row.revokedAt,
  );
  db.deviceTokenActiveCache.delete(row.id);
}

export function getDeviceToken(db: DbReader, id: string): DeviceTokenRow | null {
  const row = db.prepareRead(`SELECT * FROM device_tokens WHERE id = ?`).get(id) as
    | RawDeviceTokenRow
    | undefined;
  return row ? mapDeviceTokenRow(row) : null;
}

export function isDeviceTokenActive(db: DbConnection, id: string, nowMs: number): boolean {
  const wallNow = Date.now();
  const cached = db.deviceTokenActiveCache.get(id);
  if (cached && wallNow - cached.cachedAt < DEVICE_TOKEN_ACTIVE_CACHE_TTL_MS) {
    if (cached.revokedAt !== null) {
      return false;
    }
    return cached.expiresAt === null || nowMs < cached.expiresAt;
  }
  const row = db
    .prepareRead(`SELECT revoked_at, expires_at FROM device_tokens WHERE id = ?`)
    .get(id) as { revoked_at: number | null; expires_at: number | null } | undefined;
  if (!row) {
    db.deviceTokenActiveCache.delete(id);
    return false;
  }
  if (
    !db.deviceTokenActiveCache.has(id) &&
    db.deviceTokenActiveCache.size >= MAX_DEVICE_TOKEN_ACTIVE_CACHE_ENTRIES
  ) {
    const oldestKey = db.deviceTokenActiveCache.keys().next().value;
    if (oldestKey !== undefined) {
      db.deviceTokenActiveCache.delete(oldestKey);
    }
  }
  db.deviceTokenActiveCache.set(id, {
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
    cachedAt: wallNow,
  });
  if (row.revoked_at !== null) {
    return false;
  }
  return row.expires_at === null || nowMs < row.expires_at;
}

export function invalidateDeviceTokenCache(db: DbConnection, id?: string): void {
  if (id === undefined) {
    db.deviceTokenActiveCache.clear();
  } else {
    db.deviceTokenActiveCache.delete(id);
  }
}

export function findDeviceTokenByHash(db: DbReader, tokenHash: string): DeviceTokenRow | null {
  const row = db.prepareRead(`SELECT * FROM device_tokens WHERE token_hash = ?`).get(tokenHash) as
    | RawDeviceTokenRow
    | undefined;
  return row ? mapDeviceTokenRow(row) : null;
}

export function listDeviceTokens(db: DbReader): DeviceTokenRow[] {
  const rows = db
    .prepareRead(`SELECT * FROM device_tokens ORDER BY created_at ASC, id ASC`)
    .all() as RawDeviceTokenRow[];
  return rows.map(mapDeviceTokenRow);
}

export function listPairedDeviceRecords(db: DbReader): PairedDeviceRecord[] {
  const rows = db
    .prepareRead(
      `SELECT id, device_name, scope, token_prefix, auth_method, public_key_fingerprint,
              created_at, expires_at, last_used_at, revoked_at
       FROM device_tokens
       ORDER BY created_at ASC, id ASC`,
    )
    .all() as RawPairedDeviceRecordRow[];
  return rows.map(mapPairedDeviceRecordRow);
}

export function touchDeviceToken(db: DbConnection, id: string, lastUsedAt: number): void {
  db.prepareWrite(`UPDATE device_tokens SET last_used_at = ? WHERE id = ?`).run(lastUsedAt, id);
}

export type PushSubscriptionInput = {
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly pushToken: string;
  readonly privacyMode: PushPrivacyMode;
  readonly filter: PushSubscriptionFilter;
  readonly appVersion?: string | null;
  readonly relayUrl?: string | null;
  readonly updatedAt: number;
};

export function upsertPushSubscription(
  db: DbConnection,
  input: PushSubscriptionInput,
): PushSubscriptionRecord {
  db.writer.transaction(() => {
    // If a newer active pairing of the same physical device already owns or unregistered this OS
    // pushToken (recorded in device_push_subscriptions or push_token_claims), ignore delayed
    // RegisterPushSubscription frames from an older pairing so stale settings or opted-out
    // notifications cannot be resurrected.
    const newerActive = db
      .prepareWrite(
        `SELECT 1
         FROM (
           SELECT device_id AS other_device_id FROM device_push_subscriptions WHERE push_token = ?
           UNION
           SELECT owner_device_id AS other_device_id FROM push_token_claims WHERE push_token = ?
         ) owners
         JOIN device_tokens other_d ON other_d.id = owners.other_device_id
         JOIN device_tokens cur_d ON cur_d.id = ?
         WHERE owners.other_device_id <> ?
           AND other_d.revoked_at IS NULL
           AND (other_d.expires_at IS NULL OR other_d.expires_at > ?)
           AND (
             other_d.created_at > cur_d.created_at
             OR (other_d.created_at = cur_d.created_at AND other_d.rowid > cur_d.rowid)
           )
         LIMIT 1`,
      )
      .get(input.pushToken, input.pushToken, input.deviceId, input.deviceId, input.updatedAt);
    if (newerActive !== undefined) {
      return;
    }
    // Record this pairing as the latest owner of the OS pushToken.
    db.prepareWrite(
      `INSERT INTO push_token_claims (push_token, owner_device_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(push_token) DO UPDATE SET
           owner_device_id = excluded.owner_device_id,
           updated_at = excluded.updated_at`,
    ).run(input.pushToken, input.deviceId, input.updatedAt);
    // Re-pairing the same physical device creates a new deviceId while preserving its OS pushToken;
    // atomically drop stale rows for that token on prior deviceIds so pushes never duplicate or bypass opt-out.
    db.prepareWrite(
      `DELETE FROM device_push_subscriptions WHERE push_token = ? AND device_id <> ?`,
    ).run(input.pushToken, input.deviceId);
    db.prepareWrite(
      `INSERT INTO device_push_subscriptions
           (device_id, platform, push_token, privacy_mode, filter_json, app_version, relay_url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id, push_token) DO UPDATE SET
           platform = excluded.platform,
           privacy_mode = excluded.privacy_mode,
           filter_json = excluded.filter_json,
           app_version = excluded.app_version,
           relay_url = excluded.relay_url,
           updated_at = excluded.updated_at`,
    ).run(
      input.deviceId,
      input.platform,
      input.pushToken,
      input.privacyMode,
      JSON.stringify(input.filter),
      input.appVersion ?? null,
      input.relayUrl ?? null,
      input.updatedAt,
    );
  })();
  return {
    deviceId: input.deviceId,
    platform: input.platform,
    pushToken: input.pushToken,
    privacyMode: input.privacyMode,
    filter: input.filter,
    appVersion: input.appVersion ?? null,
    relayUrl: input.relayUrl ?? null,
    updatedAt: input.updatedAt,
  };
}

export function deletePushSubscription(
  db: DbConnection,
  deviceId: string,
  pushToken?: string,
  expectedRelayUrl?: string | null,
  expectedUpdatedAt?: number,
): number {
  const clauses = ["device_id = ?"];
  const params: Array<string | number | null> = [deviceId];
  if (pushToken !== undefined) {
    clauses.push("push_token = ?");
    params.push(pushToken);
  }
  if (expectedRelayUrl !== undefined) {
    clauses.push("relay_url IS ?");
    params.push(expectedRelayUrl);
  }
  if (expectedUpdatedAt !== undefined) {
    clauses.push("updated_at = ?");
    params.push(expectedUpdatedAt);
  }
  return db
    .prepareWrite(`DELETE FROM device_push_subscriptions WHERE ${clauses.join(" AND ")}`)
    .run(...params).changes;
}

export function deletePushSubscriptionByToken(db: DbConnection, pushToken: string): number {
  const info = db
    .prepareWrite(`DELETE FROM device_push_subscriptions WHERE push_token = ?`)
    .run(pushToken);
  return info.changes;
}

export function deletePushSubscriptionsForDeviceOrToken(
  db: DbConnection,
  queries: { deletePushSubscription(deviceId: string): number },
  deviceId: string,
  pushToken: string | undefined,
  nowMs: number,
): number {
  if (pushToken !== undefined && pushToken.length > 0) {
    return db.writer.transaction(() => {
      // Record this pairing's ownership claim on pushToken unless a newer active pairing already
      // claimed it, so delayed RegisterPushSubscription frames from older pairings cannot
      // resurrect notifications after this device explicitly unregistered pushToken.
      const newerActive = db
        .prepareWrite(
          `SELECT 1
           FROM (
             SELECT device_id AS other_device_id FROM device_push_subscriptions WHERE push_token = ?
             UNION
             SELECT owner_device_id AS other_device_id FROM push_token_claims WHERE push_token = ?
           ) owners
           JOIN device_tokens other_d ON other_d.id = owners.other_device_id
           JOIN device_tokens cur_d ON cur_d.id = ?
           WHERE owners.other_device_id <> ?
             AND other_d.revoked_at IS NULL
             AND (other_d.expires_at IS NULL OR other_d.expires_at > ?)
             AND (
               other_d.created_at > cur_d.created_at
               OR (other_d.created_at = cur_d.created_at AND other_d.rowid > cur_d.rowid)
             )
           LIMIT 1`,
        )
        .get(pushToken, pushToken, deviceId, deviceId, nowMs);
      if (newerActive === undefined) {
        db.prepareWrite(
          `INSERT INTO push_token_claims (push_token, owner_device_id, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(push_token) DO UPDATE SET
               owner_device_id = excluded.owner_device_id,
               updated_at = excluded.updated_at`,
        ).run(pushToken, deviceId, nowMs);
      }
      // Only delete rows matching the specified pushToken for this deviceId or OLDER pairings,
      // preserving both newer re-paired deviceIds AND any rotated newer token on this deviceId.
      return db
        .prepareWrite(
          `DELETE FROM device_push_subscriptions
           WHERE push_token = ?
             AND (
               device_id = ?
               OR device_id IN (
                 SELECT old_d.id
                 FROM device_tokens old_d
                 JOIN device_tokens cur_d ON cur_d.id = ?
                 WHERE old_d.created_at < cur_d.created_at
                    OR (old_d.created_at = cur_d.created_at AND old_d.rowid < cur_d.rowid)
               )
             )`,
        )
        .run(pushToken, deviceId, deviceId).changes;
    })();
  }
  return queries.deletePushSubscription(deviceId);
}

export function listPushSubscriptionsForDevice(
  db: DbReader,
  deviceId: string,
): PushSubscriptionRecord[] {
  const rows = db
    .prepareRead(
      `SELECT * FROM device_push_subscriptions WHERE device_id = ? ORDER BY updated_at DESC`,
    )
    .all(deviceId) as RawPushSubscriptionRow[];
  return rows.map(mapPushSubscriptionRow);
}

export function getActivePushSubscription(
  db: DbReader,
  deviceId: string,
  pushToken: string,
  nowMs: number,
): ActivePushSubscriptionRecord | null {
  const row = db
    .prepareRead(
      `SELECT s.*, d.route_hint_key_hex
       FROM device_push_subscriptions s
       INNER JOIN device_tokens d ON d.id = s.device_id
       WHERE s.device_id = ?
         AND s.push_token = ?
         AND d.revoked_at IS NULL
         AND (d.expires_at IS NULL OR ? < d.expires_at)`,
    )
    .get(deviceId, pushToken, nowMs) as RawActivePushSubscriptionRow | undefined;
  return row ? mapActivePushSubscriptionRow(row) : null;
}

export function listActivePushSubscriptions(
  db: DbReader,
  nowMs: number,
): ActivePushSubscriptionRecord[] {
  const rows = db
    .prepareRead(
      `SELECT s.*, d.route_hint_key_hex
       FROM device_push_subscriptions s
       INNER JOIN device_tokens d ON d.id = s.device_id
       WHERE d.revoked_at IS NULL
         AND (d.expires_at IS NULL OR ? < d.expires_at)
       ORDER BY s.updated_at DESC`,
    )
    .all(nowMs) as RawActivePushSubscriptionRow[];
  return rows.map(mapActivePushSubscriptionRow);
}

export function getCompanionSettings(db: DbReader): CompanionSettingsRecord {
  const row = db.prepareRead(`SELECT * FROM companion_settings WHERE id = 1`).get() as
    | RawCompanionSettingsRow
    | undefined;
  return row ? mapCompanionSettingsRow(row) : DEFAULT_COMPANION_SETTINGS;
}

export function saveCompanionSettings(
  db: DbConnection,
  settings: CompanionSettingsRecord,
): CompanionSettingsRecord {
  db.prepareWrite(
    `INSERT INTO companion_settings
         (id, lan_enabled, tailscale_enabled, cloudflared_enabled, cloudflared_mode_json, sleep_policy, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         lan_enabled = excluded.lan_enabled,
         tailscale_enabled = excluded.tailscale_enabled,
         cloudflared_enabled = excluded.cloudflared_enabled,
         cloudflared_mode_json = excluded.cloudflared_mode_json,
         sleep_policy = excluded.sleep_policy,
         updated_at = excluded.updated_at`,
  ).run(
    settings.lanEnabled ? 1 : 0,
    settings.tailscaleEnabled ? 1 : 0,
    settings.cloudflaredEnabled ? 1 : 0,
    JSON.stringify(settings.cloudflaredMode),
    settings.sleepPolicy,
    settings.updatedAt,
  );
  return settings;
}
