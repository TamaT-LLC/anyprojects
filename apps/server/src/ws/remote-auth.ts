import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import {
  LOCAL_AUTH_CONTEXT,
  LOCAL_WS_TOKEN_HEADER,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  type PairedDeviceRecord,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import { constantTimeTokenEqual, isValidLocalWsToken } from "./local-token.js";

/** WS close code: remote connection without a valid device token. */
export const WS_CLOSE_REMOTE_AUTH_REQUIRED = 4401;
export const WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON = "Remote authentication required";
/** WS close code: the device token backing this connection was revoked (or expired). */
export const WS_CLOSE_DEVICE_TOKEN_REVOKED = 4403;
export const WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON = "Device token revoked";

/** Header a local client can set to opt into remote (token) authentication explicitly. */
export const FORCE_REMOTE_HEADER = "x-anyprojects-remote";

const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Headers added by `tailscale serve` / reverse proxies. `tailscale serve` proxies to
 * `127.0.0.1:<port>`, so their presence MUST force remote authentication even though the TCP
 * peer is loopback.
 */
const PROXY_HEADER_PREFIXES: readonly string[] = ["tailscale-user-", "x-forwarded-"];
const PROXY_EXACT_HEADERS: ReadonlySet<string> = new Set(["forwarded", "x-real-ip"]);

export function isLoopbackAddress(address: string | undefined | null): boolean {
  return typeof address === "string" && LOOPBACK_ADDRESSES.has(address);
}

/**
 * Validates the `Origin` header for requests that would otherwise be treated as `local`.
 * CLI/native clients omit `Origin`; local Electron/browser UIs may only connect from loopback
 * `http(s)` or packaged `file://` origins so cross-site pages cannot reach local daemon privileges.
 */
export function isAllowedLocalOrigin(origin: string | string[] | undefined): boolean {
  const raw = Array.isArray(origin) ? origin[0] : origin;
  if (raw === undefined) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "null") {
    return false;
  }
  if (trimmed.toLowerCase() === "file://") {
    return true;
  }
  if (trimmed.endsWith("/")) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return false;
  }
  return LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase());
}

/** Extracts the hostname part of a `Host` header (handles `[::1]:port`). */
export function parseHostHeaderHostname(host: string | undefined): string | null {
  if (typeof host !== "string" || host.trim().length === 0) {
    return null;
  }
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  const colon = trimmed.lastIndexOf(":");
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}

function hasProxyHeaders(headers: IncomingHttpHeaders): boolean {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    const isProxyName =
      PROXY_EXACT_HEADERS.has(lower) ||
      PROXY_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
    if (!isProxyName) {
      continue;
    }
    const value = headerValue(headers, name);
    if (typeof value === "string" && value.length > 0) {
      return true;
    }
  }
  return false;
}

const BEARER_TOKEN_RE = /^Bearer\s+(\S+)\s*$/i;

/** Device token from `Authorization: Bearer <token>` or the `?token=` query parameter. */
export function extractRequestToken(req: Pick<IncomingMessage, "headers" | "url">): string | null {
  const authorization = headerValue(req.headers, "authorization");
  if (typeof authorization === "string") {
    const match = BEARER_TOKEN_RE.exec(authorization);
    if (match?.[1]) {
      return match[1];
    }
  }
  const rawUrl = req.url;
  if (!rawUrl?.includes("?")) {
    return null;
  }
  try {
    const url = new URL(rawUrl, "http://localhost");
    const token = url.searchParams.get("token");
    if (token && token.length > 0) {
      return token;
    }
  } catch {
    // malformed URL: no token
  }
  return null;
}

/** Local loopback WS capability token from `X-AnyProjects-Local-Token` or `?localToken=`. */
export function extractLocalWsToken(req: Pick<IncomingMessage, "headers" | "url">): string | null {
  const headerToken = headerValue(req.headers, LOCAL_WS_TOKEN_HEADER);
  if (typeof headerToken === "string") {
    const trimmed = headerToken.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const rawUrl = req.url;
  if (!rawUrl?.includes("?")) {
    return null;
  }
  try {
    const url = new URL(rawUrl, "http://localhost");
    const token = url.searchParams.get(LOCAL_WS_TOKEN_QUERY_PARAM);
    if (token && token.length > 0) {
      return token;
    }
  } catch {
    // malformed URL: no local token
  }
  return null;
}

function extractClientQueryParam(req: Pick<IncomingMessage, "url">): string | null {
  const rawUrl = req.url;
  if (!rawUrl?.includes("?")) {
    return null;
  }
  try {
    const url = new URL(rawUrl, "http://localhost");
    return url.searchParams.get("client");
  } catch {
    return null;
  }
}

export type ConnectionClassification =
  | { readonly kind: "local"; readonly localToken: string | null }
  | { readonly kind: "remote"; readonly token: string | null; readonly reason: string };

/**
 * Step 1 (Proxy / Remote FIRST — never bypassable by `localToken`):
 * `?client=mobile`, non-loopback peer, proxy/Tailscale headers, non-loopback `Host`, or
 * `x-anyprojects-remote: 1` MUST always classify as `remote`.
 *
 * Step 2 (Direct loopback):
 * If a device token (`Authorization: Bearer` / `?token=`, e.g. `apd_...`) is supplied, classify
 * as `remote`. Otherwise classify as `local` carrying `localToken` for mandatory constant-time
 * verification in `authenticateConnection`.
 */
export function classifyConnection(
  req: Pick<IncomingMessage, "headers" | "url"> & {
    readonly socket: { readonly remoteAddress?: string | undefined };
  },
): ConnectionClassification {
  const token = extractRequestToken(req);
  if (extractClientQueryParam(req) === "mobile") {
    return { kind: "remote", token, reason: "mobile client requested" };
  }
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    return { kind: "remote", token, reason: "non-loopback peer" };
  }
  if (hasProxyHeaders(req.headers)) {
    return { kind: "remote", token, reason: "proxy headers present" };
  }
  const hostname = parseHostHeaderHostname(headerValue(req.headers, "host"));
  if (hostname !== null && !LOOPBACK_HOSTNAMES.has(hostname)) {
    return { kind: "remote", token, reason: `non-loopback Host header (${hostname})` };
  }
  if (headerValue(req.headers, FORCE_REMOTE_HEADER) === "1") {
    return { kind: "remote", token, reason: "remote mode requested" };
  }
  if (token !== null) {
    return { kind: "remote", token, reason: "device token supplied" };
  }
  return { kind: "local", localToken: extractLocalWsToken(req) };
}

export interface RemoteAuthenticator {
  /** Validates a raw device token (hash lookup + timing-safe verify); updates `lastUsedAt`. */
  authenticate(rawToken: string): PairedDeviceRecord | null;
  /** `true` while the device is neither revoked nor expired. */
  isDeviceActive(deviceId: string): boolean;
}

export type AuthenticationOutcome =
  | { readonly ok: true; readonly context: RemoteAuthContext }
  | { readonly ok: false; readonly reason: string };

export function authenticateConnection(
  classification: ConnectionClassification,
  authenticator: RemoteAuthenticator | null,
  expectedLocalToken?: string | null,
): AuthenticationOutcome {
  if (classification.kind === "local") {
    if (
      !isValidLocalWsToken(expectedLocalToken) ||
      !isValidLocalWsToken(classification.localToken) ||
      !constantTimeTokenEqual(classification.localToken, expectedLocalToken)
    ) {
      return { ok: false, reason: WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON };
    }
    return { ok: true, context: LOCAL_AUTH_CONTEXT };
  }
  if (classification.token === null || authenticator === null) {
    return { ok: false, reason: WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON };
  }
  const device = authenticator.authenticate(classification.token);
  if (!device) {
    return { ok: false, reason: WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON };
  }
  return {
    ok: true,
    context: {
      mode: "remote",
      scope: device.scope,
      deviceId: device.id,
      deviceName: device.deviceName,
    },
  };
}
