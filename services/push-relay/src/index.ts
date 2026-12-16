import { type ApnsClient, type ApnsConfig, createApnsClient } from "./apns.js";
import { createFcmClient, type FcmClient, type FcmConfig } from "./fcm.js";
import {
  extractClientIp,
  hashRateLimitKey,
  type TokenBucketOptions,
  TokenBucketRateLimiter,
} from "./rate-limit.js";
import type {
  EncryptedRoutesHint,
  FetchLike,
  PushDispatchRequest,
  PushPlatform,
  PushPrivacyMode,
  PushTrustLevel,
} from "./types.js";

export type {
  ApnsClient,
  ApnsConfig,
  ApnsJwtSignOptions,
  ApnsPayload,
} from "./apns.js";
export { buildApnsPayload, createApnsClient, importApnsSigningKey, signApnsJwt } from "./apns.js";
export type {
  FcmClient,
  FcmConfig,
  FcmMessagePayload,
  FcmServiceAccountCredentials,
  FcmTokenProvider,
} from "./fcm.js";
export {
  buildFcmPayload,
  createFcmClient,
  createServiceAccountTokenProvider,
} from "./fcm.js";
export type { RateLimitDecision, TokenBucketOptions } from "./rate-limit.js";
export {
  extractClientIp,
  hashRateLimitKey,
  TokenBucketRateLimiter,
} from "./rate-limit.js";
export type {
  EncryptedRoutesHint,
  EncryptedRoutesHintObject,
  FetchLike,
  PushDispatchRequest,
  PushDispatchResult,
  PushPlatform,
  PushPrivacyMode,
  PushTrustLevel,
} from "./types.js";
export { isTrustedPermissionPush, isUrgentPushKind } from "./types.js";

export interface PushRelayConfig {
  readonly apns?: ApnsConfig;
  readonly fcm?: FcmConfig;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly maxBodyBytes?: number;
  readonly rateLimit?: {
    readonly ip?: TokenBucketOptions;
    readonly token?: TokenBucketOptions;
  };
}

export interface PushRelayEnv {
  readonly [key: string]: string | undefined;
}

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const TEXT_DECODER = new TextDecoder();
const DEFAULT_IP_RATE_LIMIT: TokenBucketOptions = {
  capacity: 60,
  refillRatePerSecond: 10,
};
const DEFAULT_TOKEN_RATE_LIMIT: TokenBucketOptions = {
  capacity: 30,
  refillRatePerSecond: 5,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLength = 4_096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function validateEncryptedRoutesHint(
  value: unknown,
): { ok: true; value: EncryptedRoutesHint } | { ok: false; message: string } {
  if (typeof value === "string") {
    if (value.length === 0 || value.length > 16_384) {
      return { ok: false, message: "encryptedRoutesHint string length is invalid" };
    }
    return { ok: true, value };
  }
  if (!isPlainObject(value)) {
    return { ok: false, message: "encryptedRoutesHint must be a string or object" };
  }
  if (value.v !== undefined && value.v !== 1) {
    return { ok: false, message: "encryptedRoutesHint.v must be 1 when provided" };
  }
  if (
    value.hostId !== undefined &&
    (!isNonEmptyString(value.hostId, 256) || /\s/.test(value.hostId))
  ) {
    return {
      ok: false,
      message: "encryptedRoutesHint.hostId must be a non-empty string without whitespace",
    };
  }
  if (!isNonEmptyString(value.iv, 512) || !isNonEmptyString(value.ct, 16_384)) {
    return { ok: false, message: "encryptedRoutesHint object requires non-empty iv and ct" };
  }
  if (value.tag !== undefined && !isNonEmptyString(value.tag, 512)) {
    return { ok: false, message: "encryptedRoutesHint.tag must be a non-empty string" };
  }
  return {
    ok: true,
    value: {
      ...(value.v !== undefined ? { v: 1 as const } : {}),
      ...(value.hostId !== undefined ? { hostId: value.hostId } : {}),
      iv: value.iv,
      ct: value.ct,
      ...(value.tag !== undefined ? { tag: value.tag } : {}),
    },
  };
}

function validatePushDispatchRequest(
  raw: unknown,
): { ok: true; value: PushDispatchRequest } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: "Request body must be a JSON object" };
  }

  const platform = raw.platform;
  if (platform !== "ios" && platform !== "android") {
    return { ok: false, message: "platform must be 'ios' or 'android'" };
  }
  const typedPlatform: PushPlatform = platform;

  if (!isNonEmptyString(raw.hostId, 256) || /\s/.test(raw.hostId)) {
    return { ok: false, message: "hostId must be a non-empty string without whitespace" };
  }
  if (!isNonEmptyString(raw.pushToken, 4_096) || /\s/.test(raw.pushToken)) {
    return { ok: false, message: "pushToken must be a non-empty token without whitespace" };
  }
  if (!isNonEmptyString(raw.kind, 128)) {
    return { ok: false, message: "kind must be a non-empty string" };
  }

  const privacyMode = raw.privacyMode;
  if (privacyMode !== "summary" && privacyMode !== "redacted") {
    return { ok: false, message: "privacyMode must be 'summary' or 'redacted'" };
  }
  const typedPrivacyMode: PushPrivacyMode = privacyMode;

  if (typeof raw.title !== "string" || raw.title.length > 1_024) {
    return { ok: false, message: "title must be a string <= 1024 characters" };
  }
  if (typeof raw.body !== "string" || raw.body.length > 4_096) {
    return { ok: false, message: "body must be a string <= 4096 characters" };
  }

  if (raw.projectId !== null && !isNonEmptyString(raw.projectId, 256)) {
    return { ok: false, message: "projectId must be null or a non-empty string" };
  }

  let trustLevel: PushTrustLevel | undefined;
  if (raw.trustLevel !== undefined) {
    if (raw.trustLevel !== "trusted" && raw.trustLevel !== "untrusted") {
      return { ok: false, message: "trustLevel must be 'trusted' or 'untrusted'" };
    }
    trustLevel = raw.trustLevel;
  }

  const optionalStrings = ["threadId", "permissionId", "suggestionId", "arenaId"] as const;
  for (const field of optionalStrings) {
    const val = raw[field];
    if (val !== undefined && !isNonEmptyString(val, 256)) {
      return { ok: false, message: `${field} must be a non-empty string when provided` };
    }
  }

  let encryptedRoutesHint: EncryptedRoutesHint | undefined;
  if (raw.encryptedRoutesHint !== undefined) {
    const hintResult = validateEncryptedRoutesHint(raw.encryptedRoutesHint);
    if (!hintResult.ok) {
      return hintResult;
    }
    encryptedRoutesHint = hintResult.value;
  }

  const validated: {
    hostId: string;
    platform: PushPlatform;
    pushToken: string;
    kind: string;
    privacyMode: PushPrivacyMode;
    title: string;
    body: string;
    projectId: string | null;
    threadId?: string;
    permissionId?: string;
    suggestionId?: string;
    arenaId?: string;
    trustLevel?: PushTrustLevel;
    encryptedRoutesHint?: EncryptedRoutesHint;
  } = {
    hostId: raw.hostId,
    platform: typedPlatform,
    pushToken: raw.pushToken,
    kind: raw.kind,
    privacyMode: typedPrivacyMode,
    title: raw.title,
    body: raw.body,
    projectId: raw.projectId,
  };

  if (typeof raw.threadId === "string") {
    validated.threadId = raw.threadId;
  }
  if (typeof raw.permissionId === "string") {
    validated.permissionId = raw.permissionId;
  }
  if (typeof raw.suggestionId === "string") {
    validated.suggestionId = raw.suggestionId;
  }
  if (typeof raw.arenaId === "string") {
    validated.arenaId = raw.arenaId;
  }
  if (trustLevel !== undefined) {
    validated.trustLevel = trustLevel;
  }
  if (encryptedRoutesHint !== undefined) {
    validated.encryptedRoutesHint = encryptedRoutesHint;
  }

  return { ok: true, value: validated };
}

export class BodyPayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds maxBodyBytes");
    this.name = "BodyPayloadTooLargeError";
  }
}

export interface PushRelayCoreRequest {
  readonly method: string;
  readonly pathname: string;
  readonly clientIp: string;
  readonly contentLengthHeader: string | null;
  readonly bodyText?: string;
  readonly readBodyText?: () => Promise<string>;
}

export interface PushRelayCoreResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyJson?: string;
}

async function readBoundedBodyText(request: Request, maxBodyBytes: number): Promise<string> {
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        throw new BodyPayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) {
    return "";
  }
  if (chunks.length === 1) {
    return TEXT_DECODER.decode(chunks[0]);
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return TEXT_DECODER.decode(combined);
}

function readEnvValue(env: PushRelayEnv, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

export function createConfigFromEnv(env: PushRelayEnv): PushRelayConfig {
  const apnsTeamId = readEnvValue(env, "ANYPROJECTS_PUSH_RELAY_APNS_TEAM_ID", "APNS_TEAM_ID");
  const apnsKeyId = readEnvValue(env, "ANYPROJECTS_PUSH_RELAY_APNS_KEY_ID", "APNS_KEY_ID");
  const apnsBundleId = readEnvValue(env, "ANYPROJECTS_PUSH_RELAY_APNS_BUNDLE_ID", "APNS_BUNDLE_ID");
  const apnsPrivateKeyPem = readEnvValue(
    env,
    "ANYPROJECTS_PUSH_RELAY_APNS_PRIVATE_KEY",
    "APNS_PRIVATE_KEY",
  );
  const apnsSandbox = readEnvValue(env, "ANYPROJECTS_PUSH_RELAY_APNS_SANDBOX", "APNS_SANDBOX");

  const fcmProjectId = readEnvValue(env, "ANYPROJECTS_PUSH_RELAY_FCM_PROJECT_ID", "FCM_PROJECT_ID");
  const fcmClientEmail = readEnvValue(
    env,
    "ANYPROJECTS_PUSH_RELAY_FCM_CLIENT_EMAIL",
    "FCM_CLIENT_EMAIL",
  );
  const fcmPrivateKeyPem = readEnvValue(
    env,
    "ANYPROJECTS_PUSH_RELAY_FCM_PRIVATE_KEY",
    "FCM_PRIVATE_KEY",
  );

  const apns: ApnsConfig | undefined =
    apnsTeamId !== undefined &&
    apnsKeyId !== undefined &&
    apnsBundleId !== undefined &&
    apnsPrivateKeyPem !== undefined
      ? {
          teamId: apnsTeamId,
          keyId: apnsKeyId,
          bundleId: apnsBundleId,
          privateKeyPem: apnsPrivateKeyPem,
          useSandbox: apnsSandbox === "true" || apnsSandbox === "1",
        }
      : undefined;

  const fcm: FcmConfig | undefined =
    fcmProjectId !== undefined && fcmClientEmail !== undefined && fcmPrivateKeyPem !== undefined
      ? {
          projectId: fcmProjectId,
          serviceAccount: {
            clientEmail: fcmClientEmail,
            privateKeyPem: fcmPrivateKeyPem,
          },
        }
      : undefined;

  return {
    ...(apns !== undefined ? { apns } : {}),
    ...(fcm !== undefined ? { fcm } : {}),
  };
}

function coreJsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): PushRelayCoreResponse {
  return {
    status,
    ...(extraHeaders !== undefined ? { headers: extraHeaders } : {}),
    bodyJson: JSON.stringify(body),
  };
}

/**
 * Transport-agnostic core Push Relay dispatcher used directly by the Node HTTP server
 * (avoiding Web Request/Response & ReadableStream copying) and wrapped by `createPushRelayHandler`.
 */
export function createPushRelayCoreHandler(
  config: PushRelayConfig = {},
): (request: PushRelayCoreRequest) => Promise<PushRelayCoreResponse> {
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const now = config.now;

  const ipLimiter = new TokenBucketRateLimiter({
    ...DEFAULT_IP_RATE_LIMIT,
    ...config.rateLimit?.ip,
    ...(now !== undefined && config.rateLimit?.ip?.now === undefined ? { now } : {}),
  });
  const tokenLimiter = new TokenBucketRateLimiter({
    ...DEFAULT_TOKEN_RATE_LIMIT,
    ...config.rateLimit?.token,
    ...(now !== undefined && config.rateLimit?.token?.now === undefined ? { now } : {}),
  });

  const apnsClient: ApnsClient | undefined =
    config.apns !== undefined
      ? createApnsClient({
          ...config.apns,
          ...(config.apns.fetch === undefined && config.fetch !== undefined
            ? { fetch: config.fetch }
            : {}),
          ...(config.apns.now === undefined && now !== undefined ? { now } : {}),
        })
      : undefined;

  const fcmClient: FcmClient | undefined =
    config.fcm !== undefined
      ? createFcmClient({
          ...config.fcm,
          ...(config.fcm.fetch === undefined && config.fetch !== undefined
            ? { fetch: config.fetch }
            : {}),
          ...(config.fcm.now === undefined && now !== undefined ? { now } : {}),
        })
      : undefined;

  const healthBodyJson = JSON.stringify({
    ok: true,
    service: "anyprojects-push-relay",
    apnsConfigured: apnsClient !== undefined,
    fcmConfigured: fcmClient !== undefined,
  });

  return async (request: PushRelayCoreRequest): Promise<PushRelayCoreResponse> => {
    const { pathname, method } = request;

    if (pathname === "/health") {
      if (method !== "GET" && method !== "HEAD") {
        return coreJsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
          allow: "GET, HEAD",
        });
      }
      if (method === "HEAD") {
        return { status: 200 };
      }
      return { status: 200, bodyJson: healthBodyJson };
    }

    if (pathname === "/v1/push") {
      if (method !== "POST") {
        return coreJsonResponse({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
      }

      const ipDecision = ipLimiter.consume(`ip:${request.clientIp}`);
      if (!ipDecision.allowed) {
        return coreJsonResponse(
          {
            ok: false,
            error: "rate_limited",
            retryAfterSeconds: ipDecision.retryAfterSeconds,
          },
          429,
          { "retry-after": String(ipDecision.retryAfterSeconds) },
        );
      }

      if (request.contentLengthHeader !== null) {
        const declaredLength = Number.parseInt(request.contentLengthHeader, 10);
        if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
          return coreJsonResponse({ ok: false, error: "payload_too_large" }, 413);
        }
      }

      let rawBody: string;
      if (request.bodyText !== undefined) {
        rawBody = request.bodyText;
      } else {
        try {
          rawBody = request.readBodyText ? await request.readBodyText() : "";
        } catch (err) {
          if (err instanceof BodyPayloadTooLargeError) {
            return coreJsonResponse({ ok: false, error: "payload_too_large" }, 413);
          }
          return coreJsonResponse(
            { ok: false, error: "invalid_request", message: "Unreadable body" },
            400,
          );
        }
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return coreJsonResponse(
          { ok: false, error: "invalid_request", message: "Invalid JSON" },
          400,
        );
      }

      const validation = validatePushDispatchRequest(parsedJson);
      if (!validation.ok) {
        return coreJsonResponse(
          { ok: false, error: "invalid_request", message: validation.message },
          400,
        );
      }

      const payload = validation.value;
      const tokenHash = await hashRateLimitKey(payload.pushToken);
      const tokenDecision = tokenLimiter.consume(`tok:${tokenHash}`);
      if (!tokenDecision.allowed) {
        return coreJsonResponse(
          {
            ok: false,
            error: "rate_limited",
            retryAfterSeconds: tokenDecision.retryAfterSeconds,
          },
          429,
          { "retry-after": String(tokenDecision.retryAfterSeconds) },
        );
      }

      const client = payload.platform === "ios" ? apnsClient : fcmClient;
      if (client === undefined) {
        return coreJsonResponse(
          {
            ok: false,
            error: "platform_not_configured",
            platform: payload.platform,
          },
          503,
        );
      }

      const result = await client.send(payload);
      if (result.ok) {
        return coreJsonResponse(result, 200);
      }
      if (result.status === "unregistered") {
        return coreJsonResponse(result, 410);
      }
      if (result.httpStatus === 429) {
        return coreJsonResponse(
          result,
          429,
          result.retryAfter !== undefined ? { "retry-after": result.retryAfter } : undefined,
        );
      }
      if (
        result.httpStatus >= 400 &&
        result.httpStatus < 500 &&
        result.httpStatus !== 401 &&
        result.httpStatus !== 408
      ) {
        const permanentStatus =
          result.httpStatus === 400 ||
          result.httpStatus === 403 ||
          result.httpStatus === 404 ||
          result.httpStatus === 405 ||
          result.httpStatus === 413
            ? result.httpStatus
            : 400;
        return coreJsonResponse(result, permanentStatus);
      }
      return coreJsonResponse(result, 502);
    }

    return coreJsonResponse({ ok: false, error: "not_found" }, 404);
  };
}

/**
 * Stateless Web Fetch Push Relay handler.
 * Performs zero DB/disk persistence and never logs notification titles, bodies, tokens, or encryptedRoutesHint.
 */
export function createPushRelayHandler(
  config: PushRelayConfig = {},
): (request: Request) => Promise<Response> {
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const coreHandler = createPushRelayCoreHandler(config);

  return async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname;
    const res = await coreHandler({
      method: request.method,
      pathname,
      clientIp: extractClientIp(request),
      contentLengthHeader: request.headers.get("content-length"),
      readBodyText: () => readBoundedBodyText(request, maxBodyBytes),
    });
    if (res.bodyJson === undefined) {
      return new Response(null, {
        status: res.status,
        headers: {
          "cache-control": "no-store",
          ...res.headers,
        },
      });
    }
    return new Response(res.bodyJson, {
      status: res.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...res.headers,
      },
    });
  };
}

type WorkerEnvTuple = readonly [
  string | undefined,
  string | undefined,
  string | undefined,
  string | undefined,
  string | undefined,
  string | undefined,
  string | undefined,
  string | undefined,
];

let cachedWorkerEnv: WorkerEnvTuple | undefined;
let cachedWorkerHandler: ((request: Request) => Promise<Response>) | undefined;

function readWorkerEnvTuple(env: PushRelayEnv): WorkerEnvTuple {
  return [
    env.ANYPROJECTS_PUSH_RELAY_APNS_TEAM_ID ?? env.APNS_TEAM_ID,
    env.ANYPROJECTS_PUSH_RELAY_APNS_KEY_ID ?? env.APNS_KEY_ID,
    env.ANYPROJECTS_PUSH_RELAY_APNS_BUNDLE_ID ?? env.APNS_BUNDLE_ID,
    env.ANYPROJECTS_PUSH_RELAY_APNS_PRIVATE_KEY ?? env.APNS_PRIVATE_KEY,
    env.ANYPROJECTS_PUSH_RELAY_APNS_SANDBOX ?? env.APNS_SANDBOX,
    env.ANYPROJECTS_PUSH_RELAY_FCM_PROJECT_ID ?? env.FCM_PROJECT_ID,
    env.ANYPROJECTS_PUSH_RELAY_FCM_CLIENT_EMAIL ?? env.FCM_CLIENT_EMAIL,
    env.ANYPROJECTS_PUSH_RELAY_FCM_PRIVATE_KEY ?? env.FCM_PRIVATE_KEY,
  ];
}

function workerEnvMatches(a: WorkerEnvTuple, b: WorkerEnvTuple): boolean {
  return (
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3] &&
    a[4] === b[4] &&
    a[5] === b[5] &&
    a[6] === b[6] &&
    a[7] === b[7]
  );
}

const workerEntry = {
  async fetch(request: Request, env: PushRelayEnv = {}): Promise<Response> {
    const nextEnv = readWorkerEnvTuple(env);
    if (
      cachedWorkerHandler === undefined ||
      cachedWorkerEnv === undefined ||
      !workerEnvMatches(cachedWorkerEnv, nextEnv)
    ) {
      cachedWorkerEnv = nextEnv;
      cachedWorkerHandler = createPushRelayHandler(createConfigFromEnv(env));
    }
    return cachedWorkerHandler(request);
  },
};

export default workerEntry;
