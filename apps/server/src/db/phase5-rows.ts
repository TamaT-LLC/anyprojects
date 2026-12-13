import {
  isSubscriptionSource,
  type Permission,
  type PermissionOrigin,
  type RemoteScope,
  resolveSubscriptionConfigTrustLevel,
  type SubscriptionConfig,
  type SubscriptionRecord,
  type TrustLevel,
} from "@anyprojects/contracts";
import type { DeviceTokenRow } from "../remote/pairing.js";

/** Phase 5 raw SQLite row shapes and mappers (subscriptions, device tokens, permission metadata). */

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
  return {
    id: row.id,
    deviceName: row.device_name,
    scope,
    tokenHash: row.token_hash,
    tokenPrefix: row.token_prefix,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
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
