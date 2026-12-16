import { utf8ByteLength } from "./daemon.js";
import type { RemoteScope } from "./remote.js";

/**
 * Wave 1 Mobile Companion & E2EE transport contracts.
 *
 * All helpers in this module are pure TypeScript (no Node `Buffer`, `crypto`, `URL`, or DOM APIs)
 * so `@anyprojects/contracts` stays 100% isomorphic across server, Web UI, Electron, and mobile shells.
 */

export const COMPANION_E2EE_PROTOCOL = "ap-e2ee-v1" as const;

export const PAIRING_TICKET_TTL_MS = 5 * 60 * 1_000;

export const MOBILE_PAIRING_DEEP_LINK_PREFIX = "anyprojects://pair";

export const DEFAULT_E2EE_LAN_PORT = 43_121;
export const DEFAULT_E2EE_TUNNEL_PORT = 43_122;

export type CompanionRouteKind = "lan" | "tailscale" | "cloudflared";

export interface CompanionRouteEndpoint {
  readonly kind: CompanionRouteKind;
  readonly wsUrl: string;
  readonly label: string;
}

export type RemoteSleepPolicy = "ac_only" | "always" | "off";

export type CloudflaredNamedAuth =
  | { readonly kind: "token"; readonly token: string }
  | { readonly kind: "name"; readonly name: string };

export type CloudflaredMode =
  | { readonly kind: "quick" }
  | {
      readonly kind: "named";
      readonly auth: CloudflaredNamedAuth;
      readonly publicHostname: string;
      readonly tunnelPort?: number;
    };

export interface CompanionTransportStatus {
  readonly hostId: string;
  readonly hostName: string;
  readonly hostPublicKeyBase64Url: string;
  readonly hostKeyFingerprint: string;
  readonly lanEnabled: boolean;
  readonly lanPort: number | null;
  readonly lanError?: string;
  readonly mdnsActive: boolean;
  readonly mdnsError?: string;
  readonly tailscaleEnabled: boolean;
  readonly cloudflaredEnabled: boolean;
  readonly cloudflaredMode: CloudflaredMode;
  readonly cloudflaredRunning: boolean;
  readonly cloudflaredPublicUrl: string | null;
  readonly cloudflaredError?: string;
  readonly tunnelPort?: number | null;
  readonly tunnelError?: string;
  readonly sleepPolicy: RemoteSleepPolicy;
  readonly caffeinateActive: boolean;
  readonly activeRoutes: readonly CompanionRouteEndpoint[];
}

export type PushPlatform = "ios" | "android";

export type PushPrivacyMode = "summary" | "redacted";

export interface PushSubscriptionFilter {
  readonly untrustedApproval: boolean;
  readonly permissionRequested: boolean;
  readonly workerFinished: boolean;
  readonly workerFailed: boolean;
  readonly quotaFailover: boolean;
  readonly reminderTriggered: boolean;
  readonly conflictDetected: boolean;
  readonly decisionRequested?: boolean;
  readonly verificationReady?: boolean;
}

export const DEFAULT_PUSH_SUBSCRIPTION_FILTER: Required<PushSubscriptionFilter> = Object.freeze({
  untrustedApproval: true,
  permissionRequested: true,
  workerFinished: true,
  workerFailed: true,
  quotaFailover: true,
  reminderTriggered: true,
  conflictDetected: true,
  decisionRequested: true,
  verificationReady: true,
});

/** Normalizes a partial or legacy push filter, defaulting new Phase 7 flags to `true`. */
export function normalizePushSubscriptionFilter(
  filter?: Partial<PushSubscriptionFilter> | null,
): Required<PushSubscriptionFilter> {
  if (!filter) {
    return DEFAULT_PUSH_SUBSCRIPTION_FILTER;
  }
  return {
    untrustedApproval:
      typeof filter.untrustedApproval === "boolean"
        ? filter.untrustedApproval
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.untrustedApproval,
    permissionRequested:
      typeof filter.permissionRequested === "boolean"
        ? filter.permissionRequested
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.permissionRequested,
    workerFinished:
      typeof filter.workerFinished === "boolean"
        ? filter.workerFinished
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.workerFinished,
    workerFailed:
      typeof filter.workerFailed === "boolean"
        ? filter.workerFailed
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.workerFailed,
    quotaFailover:
      typeof filter.quotaFailover === "boolean"
        ? filter.quotaFailover
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.quotaFailover,
    reminderTriggered:
      typeof filter.reminderTriggered === "boolean"
        ? filter.reminderTriggered
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.reminderTriggered,
    conflictDetected:
      typeof filter.conflictDetected === "boolean"
        ? filter.conflictDetected
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.conflictDetected,
    decisionRequested:
      typeof filter.decisionRequested === "boolean"
        ? filter.decisionRequested
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.decisionRequested,
    verificationReady:
      typeof filter.verificationReady === "boolean"
        ? filter.verificationReady
        : DEFAULT_PUSH_SUBSCRIPTION_FILTER.verificationReady,
  };
}

export interface MobilePairingTicketQrPayload {
  readonly v: 1;
  readonly hostId: string;
  readonly hostName: string;
  readonly hostPubKey: string;
  readonly ticketId: string;
  readonly ticketSecret: string;
  readonly expiresAt: number;
  readonly suggestedDeviceName: string;
  readonly scope: RemoteScope;
  readonly routes: readonly CompanionRouteEndpoint[];
}

export interface E2eeClientHelloFrame {
  readonly t: "e2ee.clientHello";
  readonly protocol: typeof COMPANION_E2EE_PROTOCOL;
  readonly clientNonce: string;
  readonly clientEphPubKey: string;
}

export interface E2eeServerHelloFrame {
  readonly t: "e2ee.serverHello";
  readonly protocol: typeof COMPANION_E2EE_PROTOCOL;
  readonly hostId: string;
  readonly serverNonce: string;
  readonly serverEphPubKey: string;
  readonly hostPubKey: string;
  readonly signature: string;
}

export interface E2eeBoxFrame {
  readonly t: "e2ee.box";
  readonly seq: number;
  readonly iv: string;
  readonly ct: string;
}

export type E2eeHandshakeFrame = E2eeClientHelloFrame | E2eeServerHelloFrame | E2eeBoxFrame;

export interface E2eePairAuthPayload {
  readonly t: "e2ee.auth.pair";
  readonly ticketId: string;
  readonly ticketSecret: string;
  readonly deviceName: string;
  readonly devicePubKey: string;
  readonly platform?: PushPlatform;
}

export interface E2eeResumeAuthPayload {
  readonly t: "e2ee.auth.resume";
  readonly deviceId: string;
  readonly hostId: string;
  readonly clientNonce: string;
  readonly serverNonce: string;
  readonly signature: string;
}

export interface E2eeServerAuthOkPayload {
  readonly t: "e2ee.auth.ok";
  readonly hostId: string;
  readonly hostName: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly publicKeyFingerprint: string;
  readonly routeHintKeyHex?: string;
  readonly routes: readonly CompanionRouteEndpoint[];
}

export interface E2eeServerAuthRejectedPayload {
  readonly t: "e2ee.auth.rejected";
  readonly hostId: string;
  readonly reason: string;
}

export interface E2eeServerRevokedPayload {
  readonly t: "e2ee.revoked";
  readonly hostId: string;
  readonly deviceId: string;
  readonly reason: string;
}

export type E2eeAuthPayload =
  | E2eePairAuthPayload
  | E2eeResumeAuthPayload
  | E2eeServerAuthOkPayload
  | E2eeServerAuthRejectedPayload
  | E2eeServerRevokedPayload;

export const PAIRING_QR_MAX_DATA_CODEWORDS = 669;

export interface EncryptedRouteHintEnvelope {
  readonly v: 1;
  readonly hostId: string;
  readonly iv: string;
  readonly ct: string;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_LOOKUP: readonly number[] = (() => {
  const table = new Array<number>(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function encodeUtf8(value: string): Uint8Array {
  const byteLen = utf8ByteLength(value);
  const out = new Uint8Array(byteLen);
  let offset = 0;
  const len = value.length;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      out[offset] = code;
      offset += 1;
    } else if (code <= 0x7ff) {
      out[offset] = 0xc0 | (code >> 6);
      out[offset + 1] = 0x80 | (code & 0x3f);
      offset += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        out[offset] = 0xf0 | (cp >> 18);
        out[offset + 1] = 0x80 | ((cp >> 12) & 0x3f);
        out[offset + 2] = 0x80 | ((cp >> 6) & 0x3f);
        out[offset + 3] = 0x80 | (cp & 0x3f);
        offset += 4;
        i += 1;
      } else {
        out[offset] = 0xef;
        out[offset + 1] = 0xbf;
        out[offset + 2] = 0xbd;
        offset += 3;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out[offset] = 0xef;
      out[offset + 1] = 0xbf;
      out[offset + 2] = 0xbd;
      offset += 3;
    } else {
      out[offset] = 0xe0 | (code >> 12);
      out[offset + 1] = 0x80 | ((code >> 6) & 0x3f);
      out[offset + 2] = 0x80 | (code & 0x3f);
      offset += 3;
    }
  }
  return out;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  let out = "";
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 === undefined) {
      return null;
    }
    if (b0 <= 0x7f) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[i + 1];
      if (b1 === undefined || (b1 & 0xc0) !== 0x80) {
        return null;
      }
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      out += String.fromCodePoint(cp);
      i += 2;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if (b1 === undefined || b2 === undefined || (b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return null;
      }
      if (b0 === 0xe0 && b1 < 0xa0) {
        return null;
      }
      if (b0 === 0xed && b1 >= 0xa0) {
        return null;
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      out += String.fromCodePoint(cp);
      i += 3;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (
        b1 === undefined ||
        b2 === undefined ||
        b3 === undefined ||
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b3 & 0xc0) !== 0x80
      ) {
        return null;
      }
      if (b0 === 0xf0 && b1 < 0x90) {
        return null;
      }
      if (b0 === 0xf4 && b1 >= 0x90) {
        return null;
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      out += String.fromCodePoint(cp);
      i += 4;
      continue;
    }
    return null;
  }
  return out;
}

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    if (b0 === undefined) {
      break;
    }
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const n1 = b1 ?? 0;
    const n2 = b2 ?? 0;

    out += BASE64URL_ALPHABET.charAt(b0 >> 2);
    out += BASE64URL_ALPHABET.charAt(((b0 & 0x03) << 4) | (n1 >> 4));
    if (b1 !== undefined) {
      out += BASE64URL_ALPHABET.charAt(((n1 & 0x0f) << 2) | (n2 >> 6));
    }
    if (b2 !== undefined) {
      out += BASE64URL_ALPHABET.charAt(n2 & 0x3f);
    }
  }
  return out;
}

function decodeBase64UrlBytes(input: string): Uint8Array | null {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  let end = input.length;
  if (input.endsWith("==")) {
    if (input.length % 4 !== 0) {
      return null;
    }
    end -= 2;
  } else if (input.endsWith("=")) {
    if (input.length % 4 !== 0) {
      return null;
    }
    end -= 1;
  }
  if (end === 0 || end % 4 === 1) {
    return null;
  }

  const outLen = (end >> 2) * 3 + (end % 4 === 0 ? 0 : (end % 4) - 1);
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  const lookup = (charIdx: number): number => {
    const code = input.charCodeAt(charIdx);
    if (code >= 128) {
      return -1;
    }
    return BASE64URL_LOOKUP[code] ?? -1;
  };

  let i = 0;
  for (; i + 4 <= end; i += 4) {
    const c0 = lookup(i);
    const c1 = lookup(i + 1);
    const c2 = lookup(i + 2);
    const c3 = lookup(i + 3);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      return null;
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
    out[outIdx + 1] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    out[outIdx + 2] = ((c2 & 0x03) << 6) | c3;
    outIdx += 3;
  }

  const rem = end - i;
  if (rem === 2) {
    const c0 = lookup(i);
    const c1 = lookup(i + 1);
    if (c0 < 0 || c1 < 0 || (c1 & 0x0f) !== 0) {
      return null;
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
  } else if (rem === 3) {
    const c0 = lookup(i);
    const c1 = lookup(i + 1);
    const c2 = lookup(i + 2);
    if (c0 < 0 || c1 < 0 || c2 < 0 || (c2 & 0x03) !== 0) {
      return null;
    }
    out[outIdx] = (c0 << 2) | (c1 >> 4);
    out[outIdx + 1] = ((c1 & 0x0f) << 4) | (c2 >> 2);
  }

  return out;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isCompanionRouteKind(value: unknown): value is CompanionRouteKind {
  return value === "lan" || value === "tailscale" || value === "cloudflared";
}

const IPV4_OCTET_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const CLOUDFLARED_PUBLIC_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;

function isValidPortString(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) {
    return false;
  }
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function isValidIpv4Address(host: string): boolean {
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => IPV4_OCTET_RE.test(part));
}

function isValidIpv6Address(host: string): boolean {
  if (host.length === 0) {
    return false;
  }
  const halves = host.split("::");
  if (halves.length > 2) {
    return false;
  }
  const hasCompression = halves.length === 2;
  const parseSide = (side: string, allowTrailingIpv4: boolean): { ok: boolean; groups: number } => {
    if (side.length === 0) {
      return { ok: true, groups: 0 };
    }
    const rawGroups = side.split(":");
    let groups = 0;
    for (let i = 0; i < rawGroups.length; i += 1) {
      const part = rawGroups[i] ?? "";
      const isLast = i === rawGroups.length - 1;
      if (isLast && allowTrailingIpv4 && part.includes(".")) {
        if (!isValidIpv4Address(part)) {
          return { ok: false, groups: 0 };
        }
        groups += 2;
      } else if (IPV6_HEX_GROUP_RE.test(part)) {
        groups += 1;
      } else {
        return { ok: false, groups: 0 };
      }
    }
    return { ok: true, groups };
  };

  if (hasCompression) {
    const left = parseSide(halves[0] ?? "", false);
    const right = parseSide(halves[1] ?? "", true);
    return left.ok && right.ok && left.groups + right.groups < 8;
  }
  const full = parseSide(halves[0] ?? "", true);
  return full.ok && full.groups === 8;
}

function isValidWebSocketAuthority(authority: string): boolean {
  if (authority.length === 0 || authority.includes("@")) {
    return false;
  }
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx <= 1) {
      return false;
    }
    const ipv6Host = authority.slice(1, closeIdx);
    if (!isValidIpv6Address(ipv6Host)) {
      return false;
    }
    const rest = authority.slice(closeIdx + 1);
    if (rest.length === 0) {
      return true;
    }
    return rest.startsWith(":") && isValidPortString(rest.slice(1));
  }
  if (authority.includes("]")) {
    return false;
  }
  const colonIdx = authority.lastIndexOf(":");
  if (colonIdx >= 0) {
    const host = authority.slice(0, colonIdx);
    const portStr = authority.slice(colonIdx + 1);
    if (host.length === 0 || host.includes(":")) {
      return false;
    }
    return isValidPortString(portStr);
  }
  return true;
}

/** Validates and normalizes a Cloudflare Named Tunnel public hostname (e.g. `mac.example.com` or `https://mac.example.com/`). */
export function normalizeCloudflaredPublicHostname(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^(?:https?|wss?):\/\//i, "")
    .replace(/\/+$/, "");
  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    trimmed.includes("..") ||
    !CLOUDFLARED_PUBLIC_HOSTNAME_RE.test(trimmed)
  ) {
    return null;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  const hostOnly = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  if (hostOnly.length > 253) {
    return null;
  }
  if (colonIdx >= 0 && !isValidPortString(trimmed.slice(colonIdx + 1))) {
    return null;
  }
  return trimmed.toLowerCase();
}

/**
 * Returns the QR Version 20 (ECC M) byte cost (`<= 669` data codewords) accounting for UTF-8
 * multi-byte encoding and the 12-bit ECI header when non-ASCII characters appear anywhere in the
 * serialized payload.
 */
export function measurePairingQrByteLength(payload: MobilePairingTicketQrPayload): number {
  const json = JSON.stringify(payload);
  const utf8Len = utf8ByteLength(json);
  // Every non-ASCII UTF-16 code unit encodes to >= 2 UTF-8 bytes (surrogate pairs: 2 units -> 4 bytes),
  // so `utf8Len > json.length` is exact and avoids a second pass over `json`.
  const hasNonAscii = utf8Len > json.length;
  // 20 header bits for ASCII vs 32 header bits for UTF-8 ECI => +12 bits (ceil(+1.5 bytes) => +1 effective byte vs 666).
  const totalBits = (hasNonAscii ? 32 : 20) + utf8Len * 8;
  return Math.ceil(totalBits / 8);
}

function isValidWebSocketUrl(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const schemeLen = value.startsWith("wss://") ? 6 : value.startsWith("ws://") ? 5 : 0;
  if (schemeLen === 0 || value.length <= schemeLen) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x23 /* '#' fragment */) {
      return false;
    }
  }
  const afterScheme = value.slice(schemeLen);
  const slashIdx = afterScheme.indexOf("/");
  const queryIdx = afterScheme.indexOf("?");
  let authorityEnd = afterScheme.length;
  if (slashIdx >= 0 && slashIdx < authorityEnd) {
    authorityEnd = slashIdx;
  }
  if (queryIdx >= 0 && queryIdx < authorityEnd) {
    authorityEnd = queryIdx;
  }
  const authority = afterScheme.slice(0, authorityEnd);
  return isValidWebSocketAuthority(authority);
}

function parseRouteEndpoint(value: unknown): CompanionRouteEndpoint | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const kind = value["kind"];
  const wsUrl = value["wsUrl"];
  const label = value["label"];
  if (!isCompanionRouteKind(kind) || !isValidWebSocketUrl(wsUrl) || typeof label !== "string") {
    return null;
  }
  return { kind, wsUrl, label };
}

/**
 * Validates and normalizes a QR pairing ticket payload from a JSON string or untyped object.
 * Returns `null` for malformed JSON, unsupported versions, invalid scopes/routes, or missing fields.
 */
export function parseMobilePairingQrPayload(
  raw: string | unknown,
): MobilePairingTicketQrPayload | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    if (raw.trim().length === 0) {
      return null;
    }
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(candidate)) {
    return null;
  }

  if (candidate["v"] !== 1) {
    return null;
  }
  const hostId = candidate["hostId"];
  const hostName = candidate["hostName"];
  const hostPubKey = candidate["hostPubKey"];
  const ticketId = candidate["ticketId"];
  const ticketSecret = candidate["ticketSecret"];
  const expiresAt = candidate["expiresAt"];
  const suggestedDeviceName = candidate["suggestedDeviceName"];
  const scope = candidate["scope"];
  const rawRoutes = candidate["routes"];

  if (
    !isNonEmptyString(hostId) ||
    !isNonEmptyString(hostName) ||
    !isNonEmptyString(hostPubKey) ||
    !isNonEmptyString(ticketId) ||
    !isNonEmptyString(ticketSecret) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt < 0 ||
    typeof suggestedDeviceName !== "string" ||
    (scope !== "supervisor" && scope !== "full") ||
    !Array.isArray(rawRoutes)
  ) {
    return null;
  }

  const routes: CompanionRouteEndpoint[] = [];
  for (const item of rawRoutes) {
    const parsed = parseRouteEndpoint(item);
    if (!parsed) {
      return null;
    }
    routes.push(parsed);
  }

  return {
    v: 1,
    hostId,
    hostName,
    hostPubKey,
    ticketId,
    ticketSecret,
    expiresAt,
    suggestedDeviceName,
    scope,
    routes,
  };
}

/**
 * Encodes a pairing ticket payload as an `anyprojects://pair?p=<base64url>` deep link.
 */
export function buildMobilePairingDeepLink(payload: MobilePairingTicketQrPayload): string {
  const encoded = encodeBase64UrlBytes(encodeUtf8(JSON.stringify(payload)));
  return `${MOBILE_PAIRING_DEEP_LINK_PREFIX}?p=${encoded}`;
}

/**
 * Parses an `anyprojects://pair?p=<base64url>` deep link back into a validated
 * `MobilePairingTicketQrPayload`, returning `null` if malformed or invalid.
 */
export function parseMobilePairingDeepLink(url: string): MobilePairingTicketQrPayload | null {
  if (typeof url !== "string" || url.length === 0) {
    return null;
  }
  const hashIdx = url.indexOf("#");
  const withoutFragment = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const queryIdx = withoutFragment.indexOf("?");
  if (queryIdx < 0) {
    return null;
  }
  const base = withoutFragment.slice(0, queryIdx);
  if (base !== MOBILE_PAIRING_DEEP_LINK_PREFIX && base !== `${MOBILE_PAIRING_DEEP_LINK_PREFIX}/`) {
    return null;
  }

  const query = withoutFragment.slice(queryIdx + 1);
  if (query.length === 0) {
    return null;
  }

  let encodedParam: string | null = null;
  for (const part of query.split("&")) {
    if (part.length === 0) {
      continue;
    }
    const eqIdx = part.indexOf("=");
    if (eqIdx < 0) {
      continue;
    }
    const rawKey = part.slice(0, eqIdx);
    const rawValue = part.slice(eqIdx + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey);
      value = decodeURIComponent(rawValue);
    } catch {
      return null;
    }
    if (key === "p") {
      if (encodedParam !== null) {
        return null;
      }
      encodedParam = value;
    }
  }

  if (encodedParam === null || encodedParam.length === 0) {
    return null;
  }

  const decodedBytes = decodeBase64UrlBytes(encodedParam);
  if (!decodedBytes) {
    return null;
  }
  const jsonText = decodeUtf8(decodedBytes);
  if (jsonText === null) {
    return null;
  }
  return parseMobilePairingQrPayload(jsonText);
}
