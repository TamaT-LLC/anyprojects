import {
  type FetchLike,
  isNodeRuntime,
  isTrustedPermissionPush,
  isUrgentPushKind,
  type PushDispatchRequest,
  type PushDispatchResult,
} from "./types.js";

const FCM_API_BASE_URL = "https://fcm.googleapis.com";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TEXT_ENCODER = new TextEncoder();
export const DEFAULT_FCM_TIMEOUT_MS = 8_000;
export const DEFAULT_FCM_OAUTH_TIMEOUT_MS = 5_000;

function startTimeoutController(
  timeoutMs: number,
  label: string,
): {
  readonly controller?: AbortController;
  readonly cleanup: () => void;
} {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { cleanup: () => undefined };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
    },
  };
}

export type FcmTokenProvider = (() => Promise<string>) & {
  invalidate?: (token: string) => void;
};

export interface FcmServiceAccountCredentials {
  readonly clientEmail: string;
  readonly privateKeyPem: string;
  readonly tokenUri?: string;
}

export interface FcmConfig {
  readonly projectId: string;
  readonly getAccessToken?: FcmTokenProvider;
  readonly serviceAccount?: FcmServiceAccountCredentials;
  readonly endpointUrl?: string;
  readonly requestTimeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
}

export interface FcmMessagePayload {
  readonly message: {
    readonly token: string;
    readonly notification: {
      readonly title: string;
      readonly body: string;
    };
    readonly android: {
      readonly priority: "HIGH" | "NORMAL";
    };
    readonly data: Record<string, string>;
  };
}

export interface FcmClient {
  send(request: PushDispatchRequest): Promise<PushDispatchResult>;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function utf8ToBase64Url(value: string): string {
  return bytesToBase64Url(TEXT_ENCODER.encode(value));
}

function pemToDerBytes(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  if (normalized.length === 0) {
    throw new Error("FCM service account private key PEM is empty");
  }
  const binary = atob(normalized);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * WebCrypto Google Service Account OAuth2 access token provider (RS256 assertion -> bearer token).
 */
export function createServiceAccountTokenProvider(
  credentials: FcmServiceAccountCredentials,
  options?: {
    readonly fetch?: FetchLike;
    readonly now?: () => number;
    readonly requestTimeoutMs?: number;
    readonly coalesceInflight?: boolean;
  },
): FcmTokenProvider {
  const fetchImpl: FetchLike = options?.fetch ?? globalThis.fetch;
  const now = options?.now ?? (() => Date.now());
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_FCM_OAUTH_TIMEOUT_MS;
  // Cloudflare Workers isolates forbid sharing an in-flight I/O Promise across request contexts.
  const canCoalesceInflight = options?.coalesceInflight ?? isNodeRuntime();
  const tokenUri = credentials.tokenUri ?? GOOGLE_OAUTH_TOKEN_URL;

  let cachedKeyPromise: Promise<CryptoKey> | undefined;
  let cachedAccessToken: { token: string; expiresAtMs: number } | undefined;
  let inflightTokenPromise: Promise<string> | undefined;

  async function getPrivateKey(): Promise<CryptoKey> {
    if (cachedKeyPromise === undefined) {
      const derBytes = pemToDerBytes(credentials.privateKeyPem);
      const pending = crypto.subtle
        .importKey("pkcs8", derBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
          "sign",
        ])
        .catch((err) => {
          if (cachedKeyPromise === pending) {
            cachedKeyPromise = undefined;
          }
          throw err;
        });
      cachedKeyPromise = pending;
    }
    return cachedKeyPromise;
  }

  const provider: FcmTokenProvider = async () => {
    const currentMs = now();
    if (cachedAccessToken !== undefined && currentMs < cachedAccessToken.expiresAtMs - 60_000) {
      return cachedAccessToken.token;
    }
    if (canCoalesceInflight && inflightTokenPromise !== undefined) {
      return inflightTokenPromise;
    }

    const executeRefresh = async (): Promise<string> => {
      const iatSeconds = Math.floor(currentMs / 1_000);
      const headerSegment = utf8ToBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
      const payloadSegment = utf8ToBase64Url(
        JSON.stringify({
          iss: credentials.clientEmail,
          scope: FCM_SCOPE,
          aud: tokenUri,
          iat: iatSeconds,
          exp: iatSeconds + 3_600,
        }),
      );
      const signingInput = `${headerSegment}.${payloadSegment}`;
      const key = await getPrivateKey();
      const sigBuffer = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        TEXT_ENCODER.encode(signingInput),
      );
      const assertion = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;

      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      });

      const timeout = startTimeoutController(requestTimeoutMs, "FCM OAuth token exchange");
      try {
        const response = await fetchImpl(tokenUri, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          ...(timeout.controller ? { signal: timeout.controller.signal } : {}),
        });

        if (!response.ok) {
          void (response as { readonly body?: { readonly cancel?: () => Promise<void> } }).body
            ?.cancel?.()
            .catch(() => undefined);
          throw new Error(`FCM OAuth token exchange failed with status ${response.status}`);
        }

        const parsed = (await response.json()) as {
          access_token?: unknown;
          expires_in?: unknown;
        };
        if (timeout.controller?.signal.aborted) {
          throw timeout.controller.signal.reason instanceof Error
            ? timeout.controller.signal.reason
            : new Error("FCM OAuth token exchange timed out");
        }
        if (typeof parsed.access_token !== "string" || parsed.access_token.length === 0) {
          throw new Error("FCM OAuth token response missing access_token");
        }
        const expiresInSec =
          typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in)
            ? parsed.expires_in
            : 3_600;
        cachedAccessToken = {
          token: parsed.access_token,
          expiresAtMs: currentMs + expiresInSec * 1_000,
        };
        return parsed.access_token;
      } finally {
        timeout.cleanup();
      }
    };

    if (!canCoalesceInflight) {
      return executeRefresh();
    }

    const refreshPromise = executeRefresh().finally(() => {
      if (inflightTokenPromise === refreshPromise) {
        inflightTokenPromise = undefined;
      }
    });
    inflightTokenPromise = refreshPromise;
    return refreshPromise;
  };
  provider.invalidate = (token: string) => {
    if (cachedAccessToken?.token === token) {
      cachedAccessToken = undefined;
    }
  };
  return provider;
}

export function buildFcmPayload(request: PushDispatchRequest): FcmMessagePayload {
  const data: Record<string, string> = {
    hostId: request.hostId,
    kind: request.kind,
    privacyMode: request.privacyMode,
  };

  if (request.projectId !== null) {
    data.projectId = request.projectId;
  }
  if (request.threadId !== undefined) {
    data.threadId = request.threadId;
  }
  if (request.permissionId !== undefined) {
    data.permissionId = request.permissionId;
  }
  if (request.suggestionId !== undefined) {
    data.suggestionId = request.suggestionId;
  }
  if (request.arenaId !== undefined) {
    data.arenaId = request.arenaId;
  }
  if (request.trustLevel !== undefined) {
    data.trustLevel = request.trustLevel;
  }
  if (request.encryptedRoutesHint !== undefined) {
    data.encryptedRoutesHint =
      typeof request.encryptedRoutesHint === "string"
        ? request.encryptedRoutesHint
        : JSON.stringify(request.encryptedRoutesHint);
  }
  // NEVER attach direct-approve actions for untrusted_approval or non-trusted requests.
  if (isTrustedPermissionPush(request)) {
    data.actionCategory = "TRUSTED_PERMISSION";
  }

  return {
    message: {
      token: request.pushToken,
      notification: {
        title: request.title,
        body: request.body,
      },
      android: {
        priority: isUrgentPushKind(request.kind) ? "HIGH" : "NORMAL",
      },
      data,
    },
  };
}

function extractFcmErrorInfo(rawBody: string): { isUnregistered: boolean; errorCode?: string } {
  if (rawBody.length === 0) {
    return { isUnregistered: false };
  }
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: {
        status?: unknown;
        details?: Array<{ errorCode?: unknown }>;
      };
    };
    const errorStatus = typeof parsed.error?.status === "string" ? parsed.error.status : undefined;
    const detailCode = parsed.error?.details?.find(
      (detail): detail is { errorCode: string } => typeof detail?.errorCode === "string",
    )?.errorCode;
    const isUnregistered = errorStatus === "UNREGISTERED" || detailCode === "UNREGISTERED";
    const errorCode = detailCode ?? errorStatus;
    return errorCode !== undefined ? { isUnregistered, errorCode } : { isUnregistered };
  } catch {
    return { isUnregistered: false };
  }
}

export function createFcmClient(config: FcmConfig): FcmClient {
  const fetchImpl: FetchLike = config.fetch ?? globalThis.fetch;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_FCM_TIMEOUT_MS;
  const getAccessToken =
    config.getAccessToken ??
    (config.serviceAccount !== undefined
      ? createServiceAccountTokenProvider(config.serviceAccount, {
          fetch: fetchImpl,
          ...(config.now !== undefined ? { now: config.now } : {}),
          ...(config.requestTimeoutMs !== undefined
            ? { requestTimeoutMs: config.requestTimeoutMs }
            : {}),
        })
      : undefined);

  if (getAccessToken === undefined) {
    throw new Error("FCM configuration requires getAccessToken or serviceAccount");
  }
  const resolveAccessToken: FcmTokenProvider = getAccessToken;

  const endpointUrl =
    config.endpointUrl ??
    `${FCM_API_BASE_URL}/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`;

  async function sendAttempt(
    accessToken: string,
    bodyJson: string,
    allowAuthRetry: boolean,
  ): Promise<PushDispatchResult | { readonly retryAuth: true }> {
    const timeout = startTimeoutController(requestTimeoutMs, "FCM request");
    try {
      const response = await fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: bodyJson,
        ...(timeout.controller ? { signal: timeout.controller.signal } : {}),
      });

      if (response.ok) {
        let messageName: string | undefined;
        try {
          const parsed = (await response.json()) as { name?: unknown };
          if (typeof parsed.name === "string" && parsed.name.length > 0) {
            messageName = parsed.name;
          }
        } catch {
          // Ignore non-JSON or aborted success body once FCM already acknowledged 2xx.
        }
        return messageName !== undefined
          ? { ok: true, status: "sent", messageName }
          : { ok: true, status: "sent" };
      }

      if (
        response.status === 401 &&
        allowAuthRetry &&
        typeof resolveAccessToken.invalidate === "function"
      ) {
        void (response as { readonly body?: { readonly cancel?: () => Promise<void> } }).body
          ?.cancel?.()
          .catch(() => undefined);
        resolveAccessToken.invalidate(accessToken);
        return { retryAuth: true };
      }

      let rawBody = "";
      try {
        rawBody = await response.text();
        if (timeout.controller?.signal.aborted) {
          throw timeout.controller.signal.reason instanceof Error
            ? timeout.controller.signal.reason
            : new Error("FCM request timed out while reading error response");
        }
      } catch (err: unknown) {
        if (timeout.controller?.signal.aborted) {
          throw timeout.controller.signal.reason instanceof Error
            ? timeout.controller.signal.reason
            : err;
        }
        rawBody = "";
      }
      const { isUnregistered, errorCode } = extractFcmErrorInfo(rawBody);
      if (isUnregistered) {
        return { ok: false, status: "unregistered" };
      }

      const retryAfter = response.headers.get("retry-after") ?? undefined;
      return {
        ok: false,
        status: "error",
        httpStatus: response.status,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      };
    } finally {
      timeout.cleanup();
    }
  }

  async function send(request: PushDispatchRequest): Promise<PushDispatchResult> {
    const bodyJson = JSON.stringify(buildFcmPayload(request));
    const accessToken = await resolveAccessToken();
    const first = await sendAttempt(accessToken, bodyJson, true);
    if ("retryAuth" in first) {
      const refreshedToken = await resolveAccessToken();
      const second = await sendAttempt(refreshedToken, bodyJson, false);
      if ("retryAuth" in second) {
        return { ok: false, status: "error", httpStatus: 401 };
      }
      return second;
    }
    return first;
  }

  return { send };
}
