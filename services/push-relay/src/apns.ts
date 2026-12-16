import {
  type EncryptedRoutesHint,
  type FetchLike,
  isNodeRuntime,
  isTrustedPermissionPush,
  isUrgentPushKind,
  type PushDispatchRequest,
  type PushDispatchResult,
  type PushPrivacyMode,
  type PushTrustLevel,
} from "./types.js";

const APNS_PRODUCTION_BASE_URL = "https://api.push.apple.com";
const APNS_SANDBOX_BASE_URL = "https://api.sandbox.push.apple.com";
const APNS_JWT_REFRESH_INTERVAL_SECONDS = 50 * 60;
const TEXT_ENCODER = new TextEncoder();
export const DEFAULT_APNS_TIMEOUT_MS = 10_000;

export interface ApnsConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly bundleId: string;
  readonly privateKeyPem?: string;
  readonly signingKey?: CryptoKey;
  readonly useSandbox?: boolean;
  readonly endpointBaseUrl?: string;
  readonly requestTimeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
}

export interface ApnsJwtSignOptions {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem?: string;
  readonly signingKey?: CryptoKey;
  readonly issuedAtSeconds?: number;
}

export interface ApnsPayload {
  readonly aps: {
    readonly alert: {
      readonly title: string;
      readonly body: string;
    };
    readonly sound: string;
    readonly "interruption-level": "time-sensitive" | "active";
    readonly category?: "TRUSTED_PERMISSION";
  };
  readonly hostId: string;
  readonly kind: string;
  readonly privacyMode: PushPrivacyMode;
  readonly projectId: string | null;
  readonly threadId?: string;
  readonly permissionId?: string;
  readonly suggestionId?: string;
  readonly arenaId?: string;
  readonly trustLevel?: PushTrustLevel;
  readonly encryptedRoutesHint?: EncryptedRoutesHint;
}

export interface ApnsClient {
  send(request: PushDispatchRequest): Promise<PushDispatchResult>;
  getAuthToken(): Promise<string>;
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
    throw new Error("APNs private key PEM is empty");
  }
  const binary = atob(normalized);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function importApnsSigningKey(privateKeyPem: string): Promise<CryptoKey> {
  const derBytes = pemToDerBytes(privateKeyPem);
  return crypto.subtle.importKey("pkcs8", derBytes, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
}

/**
 * Signs an Apple Push Notification service (APNs) ES256 provider JWT
 * using WebCrypto `crypto.subtle` (compatible with Cloudflare Workers & Node 24).
 */
export async function signApnsJwt(options: ApnsJwtSignOptions): Promise<string> {
  const key =
    options.signingKey ??
    (options.privateKeyPem !== undefined
      ? await importApnsSigningKey(options.privateKeyPem)
      : undefined);
  if (key === undefined) {
    throw new Error("APNs signing key or privateKeyPem is required");
  }

  const iat = options.issuedAtSeconds ?? Math.floor(Date.now() / 1_000);
  const headerSegment = utf8ToBase64Url(JSON.stringify({ alg: "ES256", kid: options.keyId }));
  const payloadSegment = utf8ToBase64Url(JSON.stringify({ iss: options.teamId, iat }));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signatureBuffer = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    TEXT_ENCODER.encode(signingInput),
  );
  const signatureSegment = bytesToBase64Url(new Uint8Array(signatureBuffer));
  return `${signingInput}.${signatureSegment}`;
}

export function buildApnsPayload(request: PushDispatchRequest): ApnsPayload {
  const interruptionLevel = isUrgentPushKind(request.kind) ? "time-sensitive" : "active";
  const aps: {
    alert: { title: string; body: string };
    sound: string;
    "interruption-level": "time-sensitive" | "active";
    category?: "TRUSTED_PERMISSION";
  } = {
    alert: {
      title: request.title,
      body: request.body,
    },
    sound: "default",
    "interruption-level": interruptionLevel,
  };

  // NEVER attach interactive approval categories for untrusted_approval or untrusted sources.
  if (isTrustedPermissionPush(request)) {
    aps.category = "TRUSTED_PERMISSION";
  }

  const payload: {
    aps: typeof aps;
    hostId: string;
    kind: string;
    privacyMode: PushPrivacyMode;
    projectId: string | null;
    threadId?: string;
    permissionId?: string;
    suggestionId?: string;
    arenaId?: string;
    trustLevel?: PushTrustLevel;
    encryptedRoutesHint?: EncryptedRoutesHint;
  } = {
    aps,
    hostId: request.hostId,
    kind: request.kind,
    privacyMode: request.privacyMode,
    projectId: request.projectId,
  };

  if (request.threadId !== undefined) {
    payload.threadId = request.threadId;
  }
  if (request.permissionId !== undefined) {
    payload.permissionId = request.permissionId;
  }
  if (request.suggestionId !== undefined) {
    payload.suggestionId = request.suggestionId;
  }
  if (request.arenaId !== undefined) {
    payload.arenaId = request.arenaId;
  }
  if (request.trustLevel !== undefined) {
    payload.trustLevel = request.trustLevel;
  }
  if (request.encryptedRoutesHint !== undefined) {
    payload.encryptedRoutesHint = request.encryptedRoutesHint;
  }

  return payload;
}

function createNodeHttp2ApnsFetch(requestTimeoutMs = DEFAULT_APNS_TIMEOUT_MS): FetchLike {
  type Http2Module = typeof import("node:http2");
  type ClientSession = import("node:http2").ClientHttp2Session;
  interface SessionEntry {
    readonly session: ClientSession;
    readonly errorHandlers: Set<(err: unknown) => void>;
    readonly closeHandlers: Set<() => void>;
  }
  const sessions = new Map<string, SessionEntry>();
  const retireDestroyTimers = new WeakMap<ClientSession, ReturnType<typeof setTimeout>>();
  let cachedHttp2: Http2Module | undefined;
  let http2ImportPromise: Promise<Http2Module> | undefined;

  const loadHttp2 = (): Promise<Http2Module> | Http2Module => {
    if (cachedHttp2 !== undefined) {
      return cachedHttp2;
    }
    if (http2ImportPromise === undefined) {
      http2ImportPromise = import("node:http2").then((mod) => {
        cachedHttp2 = mod;
        return mod;
      });
    }
    return http2ImportPromise;
  };

  const dropSession = (origin: string, session: ClientSession) => {
    if (sessions.get(origin)?.session === session) {
      sessions.delete(origin);
    }
  };

  const getOrCreateSession = (http2: Http2Module, origin: string): SessionEntry => {
    const existing = sessions.get(origin);
    if (existing && !existing.session.closed && !existing.session.destroyed) {
      return existing;
    }
    const created = http2.connect(origin);
    created.unref?.();
    const errorHandlers = new Set<(err: unknown) => void>();
    const closeHandlers = new Set<() => void>();
    const entry: SessionEntry = { session: created, errorHandlers, closeHandlers };
    created.on("goaway", () => {
      dropSession(origin, created);
    });
    created.on("close", () => {
      dropSession(origin, created);
      if (closeHandlers.size > 0) {
        const snapshot = Array.from(closeHandlers);
        closeHandlers.clear();
        for (const cb of snapshot) {
          cb();
        }
      }
    });
    created.on("error", (err) => {
      dropSession(origin, created);
      if (errorHandlers.size > 0) {
        const snapshot = Array.from(errorHandlers);
        errorHandlers.clear();
        for (const cb of snapshot) {
          cb(err);
        }
      }
    });
    sessions.set(origin, entry);
    return entry;
  };

  return async (input, init) => {
    const maybeHttp2 = loadHttp2();
    const http2 = "connect" in maybeHttp2 ? maybeHttp2 : await maybeHttp2;
    const url = new URL(
      typeof input === "string" || input instanceof URL ? String(input) : input.url,
    );
    const reqHeaders = new Headers(init?.headers);
    const bodyText = typeof init?.body === "string" ? init.body : "";

    return await new Promise<Response>((resolve, reject) => {
      const entry = getOrCreateSession(http2, url.origin);
      const client = entry.session;
      let settled = false;
      let streamRef: import("node:http2").ClientHttp2Stream | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimersAndListeners = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        init?.signal?.removeEventListener("abort", onAbort);
        entry.errorHandlers.delete(onSessionError);
        entry.closeHandlers.delete(onSessionClose);
      };

      const fail = (
        err: unknown,
        options: { readonly destroySession?: boolean; readonly retireSession?: boolean } = {},
      ) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimersAndListeners();
        try {
          streamRef?.close(http2.constants.NGHTTP2_CANCEL);
        } catch {
          // ignore stream close error
        }
        if (options.destroySession) {
          dropSession(url.origin, client);
          try {
            client.destroy();
          } catch {
            // ignore session destroy error
          }
        } else if (options.retireSession) {
          // Take a timed-out session out of the pool for new pushes while letting already
          // open sibling streams finish before forcing socket teardown after a bounded grace window.
          dropSession(url.origin, client);
          try {
            if (!client.closed && !client.destroyed) {
              client.close();
            }
          } catch {
            // ignore session close error
          }
          if (!client.destroyed && !retireDestroyTimers.has(client)) {
            const destroyDelayMs =
              Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
                ? requestTimeoutMs
                : DEFAULT_APNS_TIMEOUT_MS;
            const forceDestroyTimer = setTimeout(() => {
              retireDestroyTimers.delete(client);
              try {
                if (!client.destroyed) {
                  client.destroy();
                }
              } catch {
                // ignore session destroy error
              }
            }, destroyDelayMs);
            forceDestroyTimer.unref?.();
            retireDestroyTimers.set(client, forceDestroyTimer);
            const onRetiredClose = () => {
              clearTimeout(forceDestroyTimer);
              retireDestroyTimers.delete(client);
            };
            entry.closeHandlers.add(onRetiredClose);
          }
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onSessionError = (err: unknown) => {
        fail(err, { destroySession: true });
      };
      const onSessionClose = () => {
        fail(new Error("APNs HTTP/2 session closed before response completed"));
      };
      const onAbort = () => {
        fail(init?.signal?.reason ?? new Error("APNs HTTP/2 request aborted"));
      };

      if (init?.signal?.aborted) {
        fail(init.signal.reason ?? new Error("APNs HTTP/2 request aborted"));
        return;
      }

      if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          fail(new Error(`APNs HTTP/2 request timed out after ${requestTimeoutMs}ms`), {
            retireSession: true,
          });
        }, requestTimeoutMs);
        timeoutTimer.unref?.();
      }

      entry.errorHandlers.add(onSessionError);
      entry.closeHandlers.add(onSessionClose);
      init?.signal?.addEventListener("abort", onAbort, { once: true });

      const h2Headers: Record<string, string> = {
        ":method": init?.method ?? "POST",
        ":path": `${url.pathname}${url.search}`,
      };
      reqHeaders.forEach((value, key) => {
        h2Headers[key] = value;
      });

      const stream = client.request(h2Headers);
      streamRef = stream;
      const chunks: Buffer[] = [];
      let status = 500;
      const responseHeaders = new Headers();

      stream.on("response", (headers) => {
        const rawStatus = headers[":status"];
        status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 500);
        for (const [key, value] of Object.entries(headers)) {
          if (key.startsWith(":") || value === undefined) {
            continue;
          }
          if (Array.isArray(value)) {
            for (const item of value) {
              responseHeaders.append(key, String(item));
            }
          } else {
            responseHeaders.set(key, String(value));
          }
        }
      });

      stream.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });

      stream.on("error", (err) => {
        fail(err);
      });

      stream.on("end", () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimersAndListeners();
        const bodyBytes =
          chunks.length === 0 ? undefined : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        resolve(
          new Response(bodyBytes ? bodyBytes.toString("utf8") : undefined, {
            status,
            headers: responseHeaders,
          }),
        );
      });

      stream.end(bodyText);
    });
  };
}

function resolveDefaultApnsFetch(requestTimeoutMs?: number): FetchLike {
  if (isNodeRuntime()) {
    return createNodeHttp2ApnsFetch(requestTimeoutMs);
  }
  return globalThis.fetch;
}

export function createApnsClient(config: ApnsConfig): ApnsClient {
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_APNS_TIMEOUT_MS;
  const usesNodeHttp2Adapter = config.fetch === undefined && isNodeRuntime();
  const fetchImpl: FetchLike = config.fetch ?? resolveDefaultApnsFetch(requestTimeoutMs);
  const now = config.now ?? (() => Date.now());
  const baseUrl = (
    config.endpointBaseUrl ?? (config.useSandbox ? APNS_SANDBOX_BASE_URL : APNS_PRODUCTION_BASE_URL)
  ).replace(/\/+$/g, "");

  let cachedKeyPromise: Promise<CryptoKey> | undefined;
  let cachedJwt: { token: string; issuedAtSeconds: number } | undefined;
  let inflightJwtPromise: Promise<string> | undefined;

  async function getSigningKey(): Promise<CryptoKey> {
    if (config.signingKey !== undefined) {
      return config.signingKey;
    }
    if (config.privateKeyPem === undefined) {
      throw new Error("APNs configuration requires privateKeyPem or signingKey");
    }
    if (cachedKeyPromise === undefined) {
      const pending = importApnsSigningKey(config.privateKeyPem).catch((err) => {
        if (cachedKeyPromise === pending) {
          cachedKeyPromise = undefined;
        }
        throw err;
      });
      cachedKeyPromise = pending;
    }
    return cachedKeyPromise;
  }

  async function getAuthToken(): Promise<string> {
    const currentSeconds = Math.floor(now() / 1_000);
    if (
      cachedJwt !== undefined &&
      currentSeconds - cachedJwt.issuedAtSeconds < APNS_JWT_REFRESH_INTERVAL_SECONDS
    ) {
      return cachedJwt.token;
    }
    if (inflightJwtPromise !== undefined) {
      return inflightJwtPromise;
    }
    const refreshPromise = (async () => {
      const signingKey = await getSigningKey();
      const token = await signApnsJwt({
        teamId: config.teamId,
        keyId: config.keyId,
        signingKey,
        issuedAtSeconds: currentSeconds,
      });
      cachedJwt = { token, issuedAtSeconds: currentSeconds };
      return token;
    })().finally(() => {
      if (inflightJwtPromise === refreshPromise) {
        inflightJwtPromise = undefined;
      }
    });
    inflightJwtPromise = refreshPromise;
    return refreshPromise;
  }

  async function send(request: PushDispatchRequest): Promise<PushDispatchResult> {
    const jwt = await getAuthToken();
    const payload = buildApnsPayload(request);
    const urgent = isUrgentPushKind(request.kind);
    const url = `${baseUrl}/3/device/${encodeURIComponent(request.pushToken)}`;

    let timeoutController: AbortController | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (!usesNodeHttp2Adapter && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
      timeoutController = new AbortController();
      timeoutTimer = setTimeout(() => {
        timeoutController?.abort(new Error(`APNs request timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      timeoutTimer.unref?.();
    }

    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `bearer ${jwt}`,
          "apns-topic": config.bundleId,
          "apns-push-type": "alert",
          "apns-priority": urgent ? "10" : "5",
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        ...(timeoutController ? { signal: timeoutController.signal } : {}),
      });

      if (response.status === 200) {
        void (response as { readonly body?: { readonly cancel?: () => Promise<void> } }).body
          ?.cancel?.()
          .catch(() => undefined);
        const apnsId = response.headers.get("apns-id") ?? undefined;
        return apnsId !== undefined
          ? { ok: true, status: "sent", apnsId }
          : { ok: true, status: "sent" };
      }

      let reason: string | undefined;
      try {
        const text = await response.text();
        if (timeoutController?.signal.aborted) {
          throw timeoutController.signal.reason instanceof Error
            ? timeoutController.signal.reason
            : new Error("APNs request timed out while reading error response");
        }
        if (text.length > 0) {
          const parsed = JSON.parse(text) as { reason?: unknown };
          if (typeof parsed.reason === "string" && parsed.reason.length > 0) {
            reason = parsed.reason;
          }
        }
      } catch (err: unknown) {
        if (timeoutController?.signal.aborted) {
          throw timeoutController.signal.reason instanceof Error
            ? timeoutController.signal.reason
            : err;
        }
        // Ignore malformed upstream error bodies.
      }

      if (response.status === 410 || reason === "Unregistered" || reason === "BadDeviceToken") {
        return { ok: false, status: "unregistered" };
      }

      const retryAfter = response.headers.get("retry-after") ?? undefined;
      return {
        ok: false,
        status: "error",
        httpStatus: response.status,
        ...(reason !== undefined ? { reason } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      };
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
    }
  }

  return { send, getAuthToken };
}
