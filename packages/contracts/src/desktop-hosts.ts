import { DEVICE_TOKEN_SCHEME, LOCAL_WS_TOKEN_PREFIX } from "./remote.js";

/** Reserved ID for the built-in local daemon host in the desktop app. */
export const LOCAL_DESKTOP_HOST_ID = "local" as const;

/** Default display label for the built-in local daemon host. */
export const LOCAL_DESKTOP_HOST_NAME = "This Mac" as const;

/** Default loopback WebSocket RPC port on a remote AnyProjects host. */
export const DEFAULT_REMOTE_DAEMON_PORT = 43_120;

export const MAX_DESKTOP_HOST_NAME_LENGTH = 80;

export type DesktopRemoteTransport =
  | {
      readonly kind: "ws";
      readonly wsUrl: string;
    }
  | {
      readonly kind: "ssh";
      readonly sshTarget: string;
      readonly sshPort?: number;
      readonly remotePort: number;
      readonly identityFile?: string;
      readonly fetchRemoteLocalToken: boolean;
    };

export type DesktopHostTransport = { readonly kind: "local" } | DesktopRemoteTransport;

export type DesktopHostAuthKind =
  | "local_daemon"
  | "none"
  | "pairing_token"
  | "local_token"
  | "ssh_auto_local_token";

/** Sanitized host entry safe to send across IPC / render in UI (never contains raw tokens). */
export interface DesktopHostSummary {
  readonly id: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly transport: DesktopHostTransport;
  readonly authKind: DesktopHostAuthKind;
  readonly hasStoredToken: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type DesktopTunnelState = "not_applicable" | "starting" | "connected" | "error";

/** Resolved active connection endpoint sent from Electron main to the renderer in memory. */
export interface DesktopActiveEndpoint {
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocal: boolean;
  readonly wsUrl: string | null;
  readonly pairingToken: string | null;
  readonly localToken: string | null;
  readonly trustedWsOrigins: readonly string[];
  readonly allowTailscaleWss: boolean;
  readonly tunnelState: DesktopTunnelState;
  readonly errorMessage?: string;
  readonly code?: DesktopHostErrorCode;
  readonly connectionGen?: number;
}

export const MAX_REMOTE_HOST_CONNECTIONS = 4;

export type DesktopHostEventKind = "approval" | "question" | "completed" | "failed";

export interface DesktopHostEvent {
  readonly hostId: string;
  readonly connectionGen: number;
  readonly eventId: string;
  readonly kind: DesktopHostEventKind;
  readonly projectId: string;
  readonly threadId: string;
  readonly projectName: string;
  readonly threadTitle: string;
  readonly untrusted?: boolean;
}

export interface DesktopHostAttention {
  readonly hostId: string;
  readonly connectionGen: number;
  readonly pendingApprovals: number;
  readonly pendingQuestions: number;
}

export interface DesktopNavigateRequest {
  readonly hostId?: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly notificationId: string;
}

export type DesktopConnectionPhase = "disconnected" | "connecting" | "ready" | "error";
export type DesktopHostErrorCode =
  | "unknown_host"
  | "invalid_host"
  | "connection_limit"
  | "credentials_unavailable"
  | "tunnel_failed"
  | "disposed";

/** 一覧には接続状態だけを載せ、認証情報は含めない。 */
export interface DesktopHostConnection {
  readonly hostId: string;
  readonly phase: DesktopConnectionPhase;
  readonly connectionGen: number;
  readonly code?: DesktopHostErrorCode;
}

export interface DesktopHostEndpoint extends DesktopActiveEndpoint {
  readonly connectionGen: number;
}

export interface DesktopHostsSnapshot {
  readonly connections?: readonly DesktopHostConnection[];
  readonly hosts: readonly DesktopHostSummary[];
  readonly activeHostId: string;
  readonly endpoint: DesktopActiveEndpoint;
  readonly snapshotSeq: number;
}

export interface UpsertDesktopHostInput {
  readonly id?: string;
  readonly name: string;
  readonly transport: DesktopRemoteTransport;
  /**
   * `undefined` preserves an existing stored token when editing; `null` or `""` clears it;
   * a valid `apd_...` or `apl_...` string replaces it.
   */
  readonly token?: string | null;
}

export interface DesktopHostMutationResult {
  readonly code?: DesktopHostErrorCode;
  readonly ok: boolean;
  readonly hostId?: string;
  readonly snapshot?: DesktopHostsSnapshot;
  readonly message?: string;
}

export type DesktopTokenKind = "pairing_token" | "local_token";

const SSH_USER_RE = /^[A-Za-z0-9._-]+$/;
const SSH_HOST_RE = /^[A-Za-z0-9._-]+$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const TAILSCALE_SUFFIX = ".ts.net";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isValidPortNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

/** Classifies a raw token as `pairing_token` (`apd_...`) or `local_token` (`apl_...`), or `null`. */
export function classifyDesktopHostToken(raw: string): DesktopTokenKind | null {
  const token = raw.trim();
  if (token.length === 0 || /\s/.test(token) || hasControlChar(token)) {
    return null;
  }
  if (token.startsWith(DEVICE_TOKEN_SCHEME) && token.length > DEVICE_TOKEN_SCHEME.length) {
    return "pairing_token";
  }
  if (token.startsWith(LOCAL_WS_TOKEN_PREFIX) && token.length > LOCAL_WS_TOKEN_PREFIX.length) {
    return "local_token";
  }
  return null;
}

export function isLoopbackWsUrl(wsUrl: string): boolean {
  try {
    const parsed = new URL(wsUrl);
    const host = parsed.hostname.trim().toLowerCase();
    return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export function isTailscaleWsUrl(wsUrl: string): boolean {
  try {
    const parsed = new URL(wsUrl);
    const host = parsed.hostname.trim().toLowerCase();
    return (
      parsed.protocol === "wss:" &&
      host.length > TAILSCALE_SUFFIX.length &&
      host.endsWith(TAILSCALE_SUFFIX)
    );
  } catch {
    return false;
  }
}

/**
 * Normalizes a user-supplied server URL into a clean `ws://` or `wss://` endpoint URL.
 * Accepts `http://` / `https://` convenience URLs (converted to `ws://` / `wss://` with `/ws`
 * when path is empty/root) and rejects credentials, queries, hashes, and unsupported schemes.
 */
export function normalizeDesktopWsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  if (parsed.pathname === "" || parsed.pathname === "/") {
    parsed.pathname = "/ws";
  }
  return parsed.toString();
}

export interface ParsedQuickConnectInput {
  readonly wsUrl: string;
  readonly token: string | null;
}

/**
 * Parses a quick-connect URL pasted from `RemoteAccessPanel` (e.g. `https://host.ts.net/?token=apd_...`)
 * into a clean WS URL and optional extracted token.
 */
export function parseDesktopQuickConnectUrl(raw: string): ParsedQuickConnectInput | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const rawToken = parsed.searchParams.get("token") ?? parsed.searchParams.get("localToken");
  const token = rawToken && classifyDesktopHostToken(rawToken) !== null ? rawToken.trim() : null;
  parsed.search = "";
  parsed.hash = "";
  const wsUrl = normalizeDesktopWsUrl(parsed.toString());
  if (!wsUrl) {
    return null;
  }
  return { wsUrl, token };
}

/**
 * Validates an SSH destination (`alias`, `hostname`, `ip`, or `user@host`).
 * Strictly rejects leading `-` (option injection), whitespace, quotes, and shell metacharacters.
 */
export function isValidSshTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 255) {
    return false;
  }
  if (trimmed.startsWith("-") || hasControlChar(trimmed) || /\s/.test(trimmed)) {
    return false;
  }
  const atIndex = trimmed.indexOf("@");
  if (atIndex !== -1) {
    if (trimmed.indexOf("@", atIndex + 1) !== -1) {
      return false;
    }
    const user = trimmed.slice(0, atIndex);
    const host = trimmed.slice(atIndex + 1);
    if (!user || !host || user.startsWith("-") || host.startsWith("-")) {
      return false;
    }
    return SSH_USER_RE.test(user) && SSH_HOST_RE.test(host);
  }
  return SSH_HOST_RE.test(trimmed);
}

/** Validates an optional SSH identity file path, rejecting option-like values and control chars. */
export function isValidSshIdentityFile(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 1024) {
    return false;
  }
  if (trimmed.startsWith("-") || hasControlChar(trimmed)) {
    return false;
  }
  return true;
}

export interface ValidatedUpsertDesktopHost {
  readonly id?: string;
  readonly name: string;
  readonly transport: DesktopRemoteTransport;
  readonly token?: string | null;
  readonly tokenKind?: DesktopTokenKind | null;
}

export type UpsertDesktopHostValidationResult =
  | { readonly ok: true; readonly value: ValidatedUpsertDesktopHost }
  | { readonly ok: false; readonly error: string };

export function validateUpsertDesktopHostInput(
  input: UpsertDesktopHostInput,
): UpsertDesktopHostValidationResult {
  const id = typeof input.id === "string" ? input.id.trim() : undefined;
  if (id === LOCAL_DESKTOP_HOST_ID) {
    return { ok: false, error: "The built-in local host cannot be modified." };
  }
  const name = input.name.trim();
  if (name.length === 0) {
    return { ok: false, error: "Host name is required." };
  }
  if (name.length > MAX_DESKTOP_HOST_NAME_LENGTH || hasControlChar(name)) {
    return {
      ok: false,
      error: `Host name must be 1-${MAX_DESKTOP_HOST_NAME_LENGTH} printable characters.`,
    };
  }

  let normalizedToken: string | null | undefined;
  let tokenKind: DesktopTokenKind | null | undefined;
  if (input.token === null || input.token === "") {
    normalizedToken = null;
    tokenKind = null;
  } else if (typeof input.token === "string") {
    const trimmedToken = input.token.trim();
    if (trimmedToken.length === 0) {
      normalizedToken = null;
      tokenKind = null;
    } else {
      const classified = classifyDesktopHostToken(trimmedToken);
      if (!classified) {
        return {
          ok: false,
          error: `Token must start with ${DEVICE_TOKEN_SCHEME} (pairing token) or ${LOCAL_WS_TOKEN_PREFIX} (local WS token).`,
        };
      }
      normalizedToken = trimmedToken;
      tokenKind = classified;
    }
  }

  if (input.transport.kind === "ws") {
    const wsUrl = normalizeDesktopWsUrl(input.transport.wsUrl);
    if (!wsUrl) {
      return {
        ok: false,
        error: "Enter a valid ws://, wss://, http://, or https:// server URL without query params.",
      };
    }
    if (tokenKind === "local_token" && !isLoopbackWsUrl(wsUrl)) {
      return {
        ok: false,
        error:
          "Local WS tokens (apl_...) can only be used with loopback (127.0.0.1 / localhost) URLs.",
      };
    }
    return {
      ok: true,
      value: {
        ...(id ? { id } : {}),
        name,
        transport: { kind: "ws", wsUrl },
        ...(normalizedToken !== undefined && tokenKind !== undefined
          ? { token: normalizedToken, tokenKind }
          : {}),
      },
    };
  }

  if (input.transport.kind === "ssh") {
    const sshTarget = input.transport.sshTarget.trim();
    if (!isValidSshTarget(sshTarget)) {
      return {
        ok: false,
        error:
          "SSH target must be a valid host alias, hostname, or user@host (no spaces or leading '-').",
      };
    }
    const remotePort = input.transport.remotePort;
    if (!isValidPortNumber(remotePort)) {
      return { ok: false, error: "Remote port must be an integer between 1 and 65535." };
    }
    let sshPort: number | undefined;
    if (input.transport.sshPort !== undefined) {
      if (!isValidPortNumber(input.transport.sshPort)) {
        return { ok: false, error: "SSH port must be an integer between 1 and 65535." };
      }
      sshPort = input.transport.sshPort;
    }
    let identityFile: string | undefined;
    if (input.transport.identityFile !== undefined) {
      const trimmedIdentity = input.transport.identityFile.trim();
      if (trimmedIdentity.length > 0) {
        if (!isValidSshIdentityFile(trimmedIdentity)) {
          return { ok: false, error: "Identity file path is invalid." };
        }
        identityFile = trimmedIdentity;
      }
    }
    return {
      ok: true,
      value: {
        ...(id ? { id } : {}),
        name,
        transport: {
          kind: "ssh",
          sshTarget,
          remotePort,
          fetchRemoteLocalToken: input.transport.fetchRemoteLocalToken,
          ...(sshPort !== undefined ? { sshPort } : {}),
          ...(identityFile !== undefined ? { identityFile } : {}),
        },
        ...(normalizedToken !== undefined && tokenKind !== undefined
          ? { token: normalizedToken, tokenKind }
          : {}),
      },
    };
  }

  return { ok: false, error: "Unsupported host transport." };
}

/** Formats a short transport description suitable for host lists and tray tooltips. */
export function describeDesktopHostTransport(transport: DesktopHostTransport): string {
  if (transport.kind === "local") {
    return "Local daemon";
  }
  if (transport.kind === "ssh") {
    const portSuffix =
      transport.remotePort === DEFAULT_REMOTE_DAEMON_PORT ? "" : `:${transport.remotePort}`;
    return `SSH · ${transport.sshTarget}${portSuffix}`;
  }
  try {
    const parsed = new URL(transport.wsUrl);
    return parsed.host;
  } catch {
    return transport.wsUrl;
  }
}
