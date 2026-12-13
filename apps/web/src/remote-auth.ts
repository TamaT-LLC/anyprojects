import {
  type DaemonStatusSnapshot,
  DEVICE_TOKEN_SCHEME,
  isDaemonDrainReady,
  type RemoteAuthContext,
} from "@anyprojects/contracts";

/**
 * Phase 5 remote pairing helpers (docs/01-product-spec.md §3 Remote View).
 *
 * The pairing token a remote browser authenticates with is held ONLY in memory for the lifetime
 * of the page. It is never written to `localStorage` / `sessionStorage`, and the `?token=` URL
 * parameter is stripped from the address bar on boot so it does not linger in history.
 */

/** WS close code: remote connection without (valid) pairing token. */
export const WS_CLOSE_REMOTE_AUTH_REQUIRED = 4401;

/** WS close code: the device token backing this connection was revoked. */
export const WS_CLOSE_REMOTE_REVOKED = 4403;

export const PAIRING_TOKEN_QUERY_PARAM = "token";

export type RemoteAuthState = "ok" | "remoteAuthRequired" | "remoteRevoked";

export interface LocationLike {
  readonly href: string;
}

export interface HistoryLike {
  readonly state: unknown;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTNAMES.has(normalized) || normalized.endsWith(".localhost");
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

/** Appends `token=<token>` to a WS URL (browsers cannot set `Authorization` on WebSockets). */
export function appendPairingTokenToWsUrl(wsUrl: string, token: string | null): string {
  if (!token) {
    return wsUrl;
  }
  try {
    const url = new URL(wsUrl);
    url.searchParams.set(PAIRING_TOKEN_QUERY_PARAM, token);
    return url.toString();
  } catch {
    const separator = wsUrl.includes("?") ? "&" : "?";
    return `${wsUrl}${separator}${PAIRING_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`;
  }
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
    return "Ready to restart (0 active turns)";
  }
  const count = status.activeTurnCount;
  return `Draining for update... (${count} active turn${count === 1 ? "" : "s"} remaining)`;
}
