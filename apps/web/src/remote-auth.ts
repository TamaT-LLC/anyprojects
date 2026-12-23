import {
  type DaemonStatusSnapshot,
  DEVICE_TOKEN_SCHEME,
  isDaemonDrainReady,
  LOCAL_WS_TOKEN_PREFIX,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

/**
 * Phase 5 remote pairing & Phase 7 local WS token helpers
 * (docs/01-product-spec.md §3 Remote View, docs/05-evidence-and-decision-plane-spec.md §2.2).
 *
 * Both pairing (`?token=apd_...`) and local loopback (`?localToken=apl_...`) tokens are held
 * ONLY in memory for the lifetime of the page. They are never written to `localStorage` /
 * `sessionStorage`, and URL query parameters are stripped from the address bar on boot.
 */

/** WS close code: remote connection without (valid) pairing token. */
export const WS_CLOSE_REMOTE_AUTH_REQUIRED = 4401;

/** WS close code: the device token backing this connection was revoked. */
export const WS_CLOSE_REMOTE_REVOKED = 4403;

/** WS close code (local-only mobile wrapper): biometric unlock cancelled or unavailable. */
export const WS_CLOSE_BIOMETRIC_LOCKED = 4404;

export const PAIRING_TOKEN_QUERY_PARAM = "token";
export const DEV_LOCAL_TOKEN_GLOBAL_KEY = "__ANYPROJECTS_DEV_LOCAL_TOKEN__" as const;

declare global {
  interface Window {
    __ANYPROJECTS_DEV_LOCAL_TOKEN__?: string;
  }
}

export type RemoteAuthState = "ok" | "remoteAuthRequired" | "remoteRevoked";

export interface LocationLike {
  readonly href: string;
}

export interface HistoryLike {
  readonly state: unknown;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

// replaceState が失敗した場合や、base 要素に古い URL が残る場合も描画しない。
export function hasTokenFreeFrameUrls(href: string, baseURI: string): boolean {
  try {
    return [href, baseURI].every((value) => {
      const { searchParams } = new URL(value);
      return (
        !searchParams.has(PAIRING_TOKEN_QUERY_PARAM) &&
        !searchParams.has(LOCAL_WS_TOKEN_QUERY_PARAM)
      );
    });
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DIRECT_LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TAILSCALE_HOSTNAME_SUFFIX = ".ts.net";

export interface WsTokenLocationLike {
  readonly protocol: string;
  readonly host: string;
  readonly hostname?: string;
}

export interface WsTokenTrustOptions {
  readonly location?: WsTokenLocationLike | null;
  readonly trustedOrigins?: readonly string[];
  readonly allowTailscaleWss?: boolean;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTNAMES.has(normalized) || normalized.endsWith(".localhost");
}

export function isDirectLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return DIRECT_LOOPBACK_HOSTNAMES.has(normalized);
}

export function isTailscaleHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized.length > TAILSCALE_HOSTNAME_SUFFIX.length &&
    normalized.endsWith(TAILSCALE_HOSTNAME_SUFFIX)
  );
}

/**
 * Checks whether a WebSocket URL is trusted to receive the in-memory pairing token.
 * Rejects arbitrary third-party `?ws=` targets so malicious links cannot exfiltrate tokens.
 */
export function isTrustedPairingTokenWsUrl(
  wsUrl: string,
  options: WsTokenTrustOptions = {},
): boolean {
  let url: URL;
  try {
    url = new URL(wsUrl);
  } catch {
    return false;
  }
  if ((url.protocol !== "ws:" && url.protocol !== "wss:") || url.username || url.password) {
    return false;
  }
  if (isLoopbackHostname(url.hostname)) {
    return true;
  }
  const location =
    options.location === undefined
      ? typeof window !== "undefined"
        ? window.location
        : null
      : options.location;
  if (location && (location.protocol === "http:" || location.protocol === "https:")) {
    const expectedProtocol = location.protocol === "https:" ? "wss:" : "ws:";
    if (
      url.host === location.host &&
      (url.protocol === expectedProtocol ||
        (location.protocol === "http:" && url.protocol === "wss:"))
    ) {
      return true;
    }
  }
  if (options.allowTailscaleWss && url.protocol === "wss:" && isTailscaleHostname(url.hostname)) {
    return true;
  }
  for (const rawOrigin of options.trustedOrigins ?? []) {
    try {
      const candidate = new URL(rawOrigin);
      if (
        (candidate.protocol === "ws:" || candidate.protocol === "wss:") &&
        candidate.origin !== "null" &&
        candidate.origin === url.origin
      ) {
        return true;
      }
    } catch {
      // ignore invalid configured origin entries
    }
  }
  return false;
}

/** `apd_` + at least one character, with no whitespace. */
export function isPlausiblePairingToken(raw: string): boolean {
  const token = raw.trim();
  return (
    token.startsWith(DEVICE_TOKEN_SCHEME) &&
    token.length > DEVICE_TOKEN_SCHEME.length &&
    !/\s/.test(token)
  );
}

/**
 * Reads `?token=` from the current URL and immediately removes it via `history.replaceState`
 * (keeping every other query param and the hash intact). Returns the trimmed token or `null`.
 */
export function consumePairingTokenFromLocation(
  location: LocationLike,
  history: HistoryLike,
): string | null {
  let url: URL;
  try {
    url = new URL(location.href);
  } catch {
    return null;
  }
  if (!url.searchParams.has(PAIRING_TOKEN_QUERY_PARAM)) {
    return null;
  }
  const raw = url.searchParams.get(PAIRING_TOKEN_QUERY_PARAM) ?? "";
  url.searchParams.delete(PAIRING_TOKEN_QUERY_PARAM);
  const query = url.searchParams.toString();
  const cleaned = `${url.pathname}${query.length > 0 ? `?${query}` : ""}${url.hash}`;
  try {
    history.replaceState(history.state, "", cleaned);
  } catch {
    // replaceState can throw in sandboxed frames; the token is still kept in memory only.
  }
  const token = raw.trim();
  return token.length > 0 ? token : null;
}

/** Browser convenience wrapper; returns `null` outside a DOM environment. */
export function consumePairingTokenFromWindow(): string | null {
  if (typeof window === "undefined" || !window.location || !window.history) {
    return null;
  }
  return consumePairingTokenFromLocation(window.location, window.history);
}

/** `apl_` + at least one character, with no whitespace. */
export function isPlausibleLocalWsToken(raw: string): boolean {
  const token = raw.trim();
  return (
    token.startsWith(LOCAL_WS_TOKEN_PREFIX) &&
    token.length > LOCAL_WS_TOKEN_PREFIX.length &&
    !/\s/.test(token)
  );
}

/**
 * Reads `?localToken=apl_...` from the current URL and immediately removes it via
 * `history.replaceState` (keeping every other query param and the hash intact).
 */
export function consumeLocalWsTokenFromLocation(
  location: LocationLike,
  history: HistoryLike,
): string | null {
  let url: URL;
  try {
    url = new URL(location.href);
  } catch {
    return null;
  }
  if (!url.searchParams.has(LOCAL_WS_TOKEN_QUERY_PARAM)) {
    return null;
  }
  const raw = url.searchParams.get(LOCAL_WS_TOKEN_QUERY_PARAM) ?? "";
  url.searchParams.delete(LOCAL_WS_TOKEN_QUERY_PARAM);
  const query = url.searchParams.toString();
  const cleaned = `${url.pathname}${query.length > 0 ? `?${query}` : ""}${url.hash}`;
  try {
    history.replaceState(history.state, "", cleaned);
  } catch {
    // replaceState can throw in sandboxed frames; the token is still kept in memory only.
  }
  const token = raw.trim();
  return isPlausibleLocalWsToken(token) ? token : null;
}

/** Reads optional dev-mode injected `window.__ANYPROJECTS_DEV_LOCAL_TOKEN__` if present. */
export function readDevLocalWsTokenFromWindow(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const raw = window[DEV_LOCAL_TOKEN_GLOBAL_KEY];
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return isPlausibleLocalWsToken(trimmed) ? trimmed : null;
}

/** Browser convenience wrapper; consumes `?localToken=` or falls back to dev global. */
export function consumeLocalWsTokenFromWindow(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  if (window.location && window.history) {
    const fromLocation = consumeLocalWsTokenFromLocation(window.location, window.history);
    if (fromLocation !== null) {
      return fromLocation;
    }
  }
  return readDevLocalWsTokenFromWindow();
}

/**
 * Appends `?localToken=...` ONLY when connecting to a direct loopback (`127.0.0.1`, `localhost`,
 * `[::1]`) WS URL and no `apd_` pairing token is active.
 */
export function appendLocalWsTokenToWsUrl(
  wsUrl: string,
  localToken: string | null,
  options: { readonly hasPairingToken?: boolean } = {},
): string {
  if (!localToken || options.hasPairingToken || !isPlausibleLocalWsToken(localToken)) {
    return wsUrl;
  }
  let url: URL;
  try {
    url = new URL(wsUrl);
  } catch {
    return wsUrl;
  }
  if ((url.protocol !== "ws:" && url.protocol !== "wss:") || url.username || url.password) {
    return wsUrl;
  }
  if (!isDirectLoopbackHostname(url.hostname)) {
    return wsUrl;
  }
  if (url.searchParams.has(PAIRING_TOKEN_QUERY_PARAM)) {
    return wsUrl;
  }
  url.searchParams.set(LOCAL_WS_TOKEN_QUERY_PARAM, localToken.trim());
  return url.toString();
}

/**
 * Appends `token=<token>` to a trusted WS URL (browsers cannot set `Authorization` on WebSockets).
 * Untrusted targets never receive the pairing token.
 */
export function appendPairingTokenToWsUrl(
  wsUrl: string,
  token: string | null,
  options: WsTokenTrustOptions = {},
): string {
  if (!token || !isTrustedPairingTokenWsUrl(wsUrl, options)) {
    return wsUrl;
  }
  const url = new URL(wsUrl);
  url.searchParams.set(PAIRING_TOKEN_QUERY_PARAM, token);
  return url.toString();
}

export function resolveRemoteAuthStateForCloseCode(code: number | undefined): RemoteAuthState {
  if (code === WS_CLOSE_REMOTE_AUTH_REQUIRED) {
    return "remoteAuthRequired";
  }
  if (code === WS_CLOSE_REMOTE_REVOKED) {
    return "remoteRevoked";
  }
  return "ok";
}

export type ConnectionModeLabel = "Local" | "Remote: Supervisor" | "Remote: Full";

export function formatConnectionModeLabel(context: RemoteAuthContext): ConnectionModeLabel {
  if (context.mode === "local") {
    return "Local";
  }
  return context.scope === "full" ? "Remote: Full" : "Remote: Supervisor";
}

export function isRemoteSupervisorContext(context: RemoteAuthContext): boolean {
  return context.mode === "remote" && context.scope === "supervisor";
}

export function formatDrainBannerText(status: DaemonStatusSnapshot): string {
  if (isDaemonDrainReady(status)) {
    return tr("Ready to restart (0 active turns)");
  }
  const count = status.activeTurnCount;
  return tr(
    count === 1
      ? "Draining for update... ({count} active turn remaining)"
      : "Draining for update... ({count} active turns remaining)",
    { count },
  );
}
