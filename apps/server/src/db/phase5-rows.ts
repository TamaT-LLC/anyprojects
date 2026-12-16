import {
  type CloudflaredMode,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  isSubscriptionSource,
  type PairedDeviceRecord,
  type Permission,
  type PermissionOrigin,
  type PushPlatform,
  type PushPrivacyMode,
  type PushSubscriptionFilter,
  type RemoteScope,
  type RemoteSleepPolicy,
  resolveSubscriptionConfigTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type TrustLevel,
} from "@anyprojects/contracts";
import type { DeviceTokenRow } from "../remote/pairing.js";

/** Phase 5 & 6 raw SQLite row shapes and mappers (subscriptions, device tokens, push, companion). */

export interface RawSubscriptionRow {
  id: string;
  project_id: string;
  name: string | null;
  source: string;
  config_json: string;
  cursor_state_json: string | null;
  enabled: number;
  trust_level: string | null;
  last_triggered_at: number | null;
  last_error: string | null;
  created_at: number | null;
  updated_at: number;
}

export interface RawDeviceTokenRow {
  id: string;
  device_name: string;
  scope: string;
  token_hash: string;
  token_prefix: string;
  auth_method?: string | null;
  public_key_spki?: string | null;
  public_key_fingerprint?: string | null;
  route_hint_key_hex?: string | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface RawPairedDeviceRecordRow {
  id: string;
  device_name: string;
  scope: string;
  token_prefix: string;
  auth_method?: string | null;
  public_key_fingerprint?: string | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface RawSubscriptionDedupeRow {
  subscription_id: string;
  dedupe_key: string;
  inbox_item_id: string;
}

export interface RawPushSubscriptionRow {
  device_id: string;
  platform: string;
  push_token: string;
  privacy_mode: string;
  filter_json: string;
  app_version: string | null;
  relay_url: string | null;
  updated_at: number;
}

export interface RawActivePushSubscriptionRow extends RawPushSubscriptionRow {
  route_hint_key_hex: string | null;
}

export interface RawCompanionSettingsRow {
  id: number;
  lan_enabled: number;
  tailscale_enabled: number;
  cloudflared_enabled: number;
  cloudflared_mode_json: string;
  sleep_policy: string;
  updated_at: number;
}

export interface PushSubscriptionRecord {
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly pushToken: string;
  readonly privacyMode: PushPrivacyMode;
  readonly filter: PushSubscriptionFilter;
  readonly appVersion: string | null;
  readonly relayUrl: string | null;
  readonly updatedAt: number;
}

export interface ActivePushSubscriptionRecord extends PushSubscriptionRecord {
  readonly routeHintKeyHex: string | null;
}

export interface CompanionSettingsRecord {
  readonly lanEnabled: boolean;
  readonly tailscaleEnabled: boolean;
  readonly cloudflaredEnabled: boolean;
  readonly cloudflaredMode: CloudflaredMode;
  readonly sleepPolicy: RemoteSleepPolicy;
  readonly updatedAt: number;
}

export const DEFAULT_COMPANION_SETTINGS: CompanionSettingsRecord = Object.freeze({
  lanEnabled: false,
  tailscaleEnabled: false,
  cloudflaredEnabled: false,
  cloudflaredMode: { kind: "quick" as const },
  sleepPolicy: "ac_only",
  updatedAt: 0,
});

const DEFAULT_PUSH_SUBSCRIPTION_FILTER_JSON = JSON.stringify(DEFAULT_PUSH_SUBSCRIPTION_FILTER);

const PERMISSION_ORIGINS: ReadonlySet<string> = new Set<PermissionOrigin>([
  "acp",
  "mcp_spawn_worker",
  "mcp_fork_arena",
]);

function parseSubscriptionConfig(raw: string, source: string): SubscriptionConfig | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    // `source` is the discriminant; trust the column if an older row omitted it in JSON.
    const merged = { ...record, source };
    return isSubscriptionSource(merged.source) ? (merged as unknown as SubscriptionConfig) : null;
  } catch {
    return null;
  }
}

/** Returns `null` for rows whose config cannot be parsed (never crashes snapshot reads). */
export function mapSubscriptionRow(row: RawSubscriptionRow): SubscriptionRecord | null {
  if (!isSubscriptionSource(row.source)) {
    return null;
  }
  const config = parseSubscriptionConfig(row.config_json, row.source);
  if (!config) {
    return null;
  }
  // Trust is always re-derived from the source so a tampered column can never downgrade it.
  const trustLevel: TrustLevel = resolveSubscriptionConfigTrustLevel(config);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name && row.name.length > 0 ? row.name : row.id,
    source: row.source,
    config,
    cursorStateJson: row.cursor_state_json,
    enabled: row.enabled !== 0,
    trustLevel,
    lastTriggeredAt: row.last_triggered_at,
    lastError: row.last_error,
    createdAt: row.created_at ?? row.updated_at,
    updatedAt: row.updated_at,
  };
}

export function mapDeviceTokenRow(row: RawDeviceTokenRow): DeviceTokenRow {
  const scope: RemoteScope = row.scope === "full" ? "full" : "supervisor";
  const authMethod = row.auth_method === "e2ee_key" ? "e2ee_key" : "token";
  return {
    id: row.id,
    deviceName: row.device_name,
    scope,
    tokenHash: row.token_hash,
    tokenPrefix: row.token_prefix,
    authMethod,
    ...(typeof row.public_key_spki === "string" && row.public_key_spki.length > 0
      ? { publicKeySpki: row.public_key_spki }
      : {}),
    ...(typeof row.public_key_fingerprint === "string" && row.public_key_fingerprint.length > 0
      ? { publicKeyFingerprint: row.public_key_fingerprint }
      : {}),
    ...(typeof row.route_hint_key_hex === "string" && row.route_hint_key_hex.length > 0
      ? { routeHintKeyHex: row.route_hint_key_hex }
      : {}),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

export function mapPairedDeviceRecordRow(row: RawPairedDeviceRecordRow): PairedDeviceRecord {
  const scope: RemoteScope = row.scope === "full" ? "full" : "supervisor";
  const authMethod = row.auth_method === "e2ee_key" ? "e2ee_key" : "token";
  return {
    id: row.id,
    deviceName: row.device_name,
    scope,
    tokenPrefix: row.token_prefix,
    authMethod,
    ...(typeof row.public_key_fingerprint === "string" && row.public_key_fingerprint.length > 0
      ? { publicKeyFingerprint: row.public_key_fingerprint }
      : {}),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

export function parsePushSubscriptionFilter(raw: string): PushSubscriptionFilter {
  if (raw === DEFAULT_PUSH_SUBSCRIPTION_FILTER_JSON) {
    return DEFAULT_PUSH_SUBSCRIPTION_FILTER;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_PUSH_SUBSCRIPTION_FILTER;
    }
    const obj = parsed as Readonly<Record<string, unknown>>;
    return {
      untrustedApproval:
        typeof obj["untrustedApproval"] === "boolean"
          ? obj["untrustedApproval"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.untrustedApproval,
      permissionRequested:
        typeof obj["permissionRequested"] === "boolean"
          ? obj["permissionRequested"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.permissionRequested,
      workerFinished:
        typeof obj["workerFinished"] === "boolean"
          ? obj["workerFinished"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.workerFinished,
      workerFailed:
        typeof obj["workerFailed"] === "boolean"
          ? obj["workerFailed"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.workerFailed,
      quotaFailover:
        typeof obj["quotaFailover"] === "boolean"
          ? obj["quotaFailover"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.quotaFailover,
      reminderTriggered:
        typeof obj["reminderTriggered"] === "boolean"
          ? obj["reminderTriggered"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.reminderTriggered,
      conflictDetected:
        typeof obj["conflictDetected"] === "boolean"
          ? obj["conflictDetected"]
          : DEFAULT_PUSH_SUBSCRIPTION_FILTER.conflictDetected,
    };
  } catch {
    return DEFAULT_PUSH_SUBSCRIPTION_FILTER;
  }
}

export function mapPushSubscriptionRow(row: RawPushSubscriptionRow): PushSubscriptionRecord {
  const platform: PushPlatform = row.platform === "android" ? "android" : "ios";
  const privacyMode: PushPrivacyMode = row.privacy_mode === "redacted" ? "redacted" : "summary";
  return {
    deviceId: row.device_id,
    platform,
    pushToken: row.push_token,
    privacyMode,
    filter: parsePushSubscriptionFilter(row.filter_json),
    appVersion: row.app_version,
    relayUrl: row.relay_url,
    updatedAt: row.updated_at,
  };
}

export function mapActivePushSubscriptionRow(
  row: RawActivePushSubscriptionRow,
): ActivePushSubscriptionRecord {
  const platform: PushPlatform = row.platform === "android" ? "android" : "ios";
  const privacyMode: PushPrivacyMode = row.privacy_mode === "redacted" ? "redacted" : "summary";
  return {
    deviceId: row.device_id,
    platform,
    pushToken: row.push_token,
    privacyMode,
    filter: parsePushSubscriptionFilter(row.filter_json),
    appVersion: row.app_version,
    relayUrl: row.relay_url,
    updatedAt: row.updated_at,
    routeHintKeyHex: row.route_hint_key_hex,
  };
}

export function parseCloudflaredModeJson(raw: string): CloudflaredMode {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "quick" };
    }
    const obj = parsed as Readonly<Record<string, unknown>>;
    if (obj["kind"] !== "named" || typeof obj["publicHostname"] !== "string") {
      return { kind: "quick" };
    }
    const rawTunnelPort = obj["tunnelPort"];
    const tunnelPort =
      typeof rawTunnelPort === "number" &&
      Number.isInteger(rawTunnelPort) &&
      rawTunnelPort > 0 &&
      rawTunnelPort <= 65_535
        ? rawTunnelPort
        : undefined;

    const rawAuth = obj["auth"];
    if (typeof rawAuth === "object" && rawAuth !== null && !Array.isArray(rawAuth)) {
      const authObj = rawAuth as Readonly<Record<string, unknown>>;
      if (authObj["kind"] === "token" && typeof authObj["token"] === "string") {
        return {
          kind: "named",
          auth: { kind: "token", token: authObj["token"] },
          publicHostname: obj["publicHostname"],
          ...(tunnelPort !== undefined ? { tunnelPort } : {}),
        };
      }
      if (authObj["kind"] === "name" && typeof authObj["name"] === "string") {
        return {
          kind: "named",
          auth: { kind: "name", name: authObj["name"] },
          publicHostname: obj["publicHostname"],
          ...(tunnelPort !== undefined ? { tunnelPort } : {}),
        };
      }
    }

    // Legacy compatibility: prior releases stored `{ kind: "named", tunnelTokenOrName, publicHostname }`.
    if (typeof obj["tunnelTokenOrName"] === "string") {
      return {
        kind: "named",
        auth: { kind: "token", token: obj["tunnelTokenOrName"] },
        publicHostname: obj["publicHostname"],
        ...(tunnelPort !== undefined ? { tunnelPort } : {}),
      };
    }

    return { kind: "quick" };
  } catch {
    return { kind: "quick" };
  }
}

export function mapCompanionSettingsRow(row: RawCompanionSettingsRow): CompanionSettingsRecord {
  const sleepPolicy: RemoteSleepPolicy =
    row.sleep_policy === "always" || row.sleep_policy === "off" ? row.sleep_policy : "ac_only";
  return {
    lanEnabled: row.lan_enabled !== 0,
    tailscaleEnabled: row.tailscale_enabled !== 0,
    cloudflaredEnabled: row.cloudflared_enabled !== 0,
    cloudflaredMode: parseCloudflaredModeJson(row.cloudflared_mode_json),
    sleepPolicy,
    updatedAt: row.updated_at,
  };
}

/** Optional Phase 5 permission metadata columns (absent on Phase 1-4 rows). */
export function mapPermissionPhase5Fields(row: {
  readonly trust_level?: string | null;
  readonly origin?: string | null;
  readonly subscription_id?: string | null;
}): Pick<Permission, "trustLevel" | "origin" | "subscriptionId"> {
  return {
    ...(row.trust_level === "trusted" || row.trust_level === "untrusted"
      ? { trustLevel: row.trust_level }
      : {}),
    ...(typeof row.origin === "string" && PERMISSION_ORIGINS.has(row.origin)
      ? { origin: row.origin as PermissionOrigin }
      : {}),
    ...(typeof row.subscription_id === "string" && row.subscription_id.length > 0
      ? { subscriptionId: row.subscription_id }
      : {}),
  };
}
