import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { PairedDeviceRecord, RemoteAuthContext } from "@anyprojects/contracts";
import { LOCAL_AUTH_CONTEXT } from "@anyprojects/contracts";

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
const PROXY_HEADERS: readonly string[] = [
  "tailscale-user-login",
  "tailscale-user-name",
  "tailscale-user-profile-pic",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "x-real-ip",
];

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
  return PROXY_HEADERS.some((name) => {
    const value = headerValue(headers, name);
    return typeof value === "string" && value.length > 0;
  });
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
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly token: string | null; readonly reason: string };

/**
 * Local ONLY when the TCP peer is loopback AND no proxy/Tailscale headers are present AND the
 * `Host` header (when present) names a loopback host AND the client did not opt into token/mobile
 * auth. Everything else (Tailscale serve, LAN, `*.ts.net` Host, `?client=mobile`) is remote.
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
  return { kind: "local" };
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
): AuthenticationOutcome {
  if (classification.kind === "local") {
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
