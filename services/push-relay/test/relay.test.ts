import { request as httpRequest } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import workerDefault, {
  createApnsClient,
  createFcmClient,
  createPushRelayHandler,
  createServiceAccountTokenProvider,
  hashRateLimitKey,
  signApnsJwt,
  TokenBucketRateLimiter,
} from "../src/index.js";
import { startPushRelayServer } from "../src/server.js";
import { isNodeRuntime } from "../src/types.js";

function derToPem(der: ArrayBuffer, label: string): string {
  const b64 = Buffer.from(der).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

function base64UrlToUint8Array(segment: string): Uint8Array<ArrayBuffer> {
  const padded = segment
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(segment.length + ((4 - (segment.length % 4)) % 4), "=");
  const buf = Buffer.from(padded, "base64");
  const out = new ArrayBuffer(buf.byteLength);
  new Uint8Array(out).set(buf);
  return new Uint8Array(out);
}

async function generateTestP256PemPair(): Promise<{
  privateKeyPem: string;
  publicKey: CryptoKey;
}> {
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  return {
    privateKeyPem: derToPem(pkcs8, "PRIVATE KEY"),
    publicKey: keyPair.publicKey,
  };
}

async function generateTestRsaPemPair(): Promise<{
  privateKeyPem: string;
  publicKey: CryptoKey;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  return {
    privateKeyPem: derToPem(pkcs8, "PRIVATE KEY"),
    publicKey: keyPair.publicKey,
  };
}

describe("@anyprojects/push-relay", () => {
  it("signs valid ES256 APNs JWTs verifiable by WebCrypto P-256 public key", async () => {
    const { privateKeyPem, publicKey } = await generateTestP256PemPair();
    const jwt = await signApnsJwt({
      teamId: "TEAM123456",
      keyId: "KEY9876543",
      privateKeyPem,
      issuedAtSeconds: 1_700_000_000,
    });

    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [headerSeg, payloadSeg, sigSeg] = parts;
    if (!headerSeg || !payloadSeg || !sigSeg) {
      throw new Error("Expected 3 JWT segments");
    }

    const header = JSON.parse(Buffer.from(base64UrlToUint8Array(headerSeg)).toString("utf8"));
    const payload = JSON.parse(Buffer.from(base64UrlToUint8Array(payloadSeg)).toString("utf8"));
    expect(header).toEqual({ alg: "ES256", kid: "KEY9876543" });
    expect(payload).toEqual({ iss: "TEAM123456", iat: 1_700_000_000 });

    const sigBytes = base64UrlToUint8Array(sigSeg);
    expect(sigBytes.byteLength).toBe(64);
    const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      sigBytes,
      signingInput,
    );
    expect(verified).toBe(true);
  });

  it("sets APNs interruption-level, category, and opaque encryptedRoutesHint properly", async () => {
    const { privateKeyPem, publicKey } = await generateTestP256PemPair();
    const sentRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> =
      [];
    let nowMs = 1_700_000_000_000;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentRequests.push({ url: String(input), headers, body });
      return new Response(null, { status: 200, headers: { "apns-id": "apns-msg-1" } });
    });

    const handler = createPushRelayHandler({
      now: () => nowMs,
      fetch: mockFetch,
      apns: {
        teamId: "TEAM1",
        keyId: "KEY1",
        bundleId: "com.tamat.anyprojects",
        privateKeyPem,
        useSandbox: true,
      },
    });

    // 1. Trusted permission_requested -> time-sensitive + TRUSTED_PERMISSION category
    const trustedRes = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({
          hostId: "host_1",
          platform: "ios",
          pushToken: "ios-device-token-1",
          kind: "permission_requested",
          privacyMode: "summary",
          title: "Permission required",
          body: "Approve git status?",
          projectId: "proj_1",
          threadId: "thr_1",
          permissionId: "perm_1",
          trustLevel: "trusted",
          encryptedRoutesHint: { iv: "iv123", ct: "ct456", tag: "tag789" },
        }),
      }),
    );
    expect(trustedRes.status).toBe(200);
    expect(await trustedRes.json()).toEqual({
      ok: true,
      status: "sent",
      apnsId: "apns-msg-1",
    });

    const first = sentRequests[0];
    expect(first?.url).toBe("https://api.sandbox.push.apple.com/3/device/ios-device-token-1");
    expect(first?.headers.get("apns-topic")).toBe("com.tamat.anyprojects");
    expect(first?.headers.get("apns-priority")).toBe("10");
    expect(first?.body).toMatchObject({
      aps: {
        alert: { title: "Permission required", body: "Approve git status?" },
        sound: "default",
        "interruption-level": "time-sensitive",
        category: "TRUSTED_PERMISSION",
      },
      hostId: "host_1",
      kind: "permission_requested",
      privacyMode: "summary",
      projectId: "proj_1",
      threadId: "thr_1",
      permissionId: "perm_1",
      trustLevel: "trusted",
      encryptedRoutesHint: { iv: "iv123", ct: "ct456", tag: "tag789" },
    });

    // Verify bearer JWT signature from APNs header
    const authHeader = first?.headers.get("authorization") ?? "";
    expect(authHeader.startsWith("bearer ")).toBe(true);
    const jwtParts = authHeader.slice("bearer ".length).split(".");
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      base64UrlToUint8Array(jwtParts[2] ?? ""),
      new TextEncoder().encode(`${jwtParts[0]}.${jwtParts[1]}`),
    );
    expect(verified).toBe(true);

    // 2. untrusted_approval -> time-sensitive, NEVER sets category (even if trustLevel is omitted or trusted)
    const untrustedRes = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({
          hostId: "host_2",
          platform: "ios",
          pushToken: "ios-device-token-1",
          kind: "untrusted_approval",
          privacyMode: "redacted",
          title: "Untrusted approval",
          body: "Review in app",
          projectId: null,
          permissionId: "perm_2",
          trustLevel: "untrusted",
          encryptedRoutesHint: "opaque-hint-string",
        }),
      }),
    );
    expect(untrustedRes.status).toBe(200);
    const second = sentRequests[1];
    const secondAps = second?.body.aps as Record<string, unknown> | undefined;
    expect(secondAps?.["interruption-level"]).toBe("time-sensitive");
    expect(secondAps?.category).toBeUndefined();
    expect(second?.body.hostId).toBe("host_2");
    expect(second?.body.encryptedRoutesHint).toBe("opaque-hint-string");
    expect(first?.headers.get("authorization")).toBe(second?.headers.get("authorization"));

    // 3. quota_failover -> time-sensitive, no category
    await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({
          hostId: "host_1",
          platform: "ios",
          pushToken: "ios-device-token-1",
          kind: "quota_failover",
          privacyMode: "summary",
          title: "Quota failover",
          body: "Switched provider",
          projectId: "proj_1",
        }),
      }),
    );
    const thirdAps = sentRequests[2]?.body.aps as Record<string, unknown> | undefined;
    expect(thirdAps?.["interruption-level"]).toBe("time-sensitive");
    expect(thirdAps?.category).toBeUndefined();

    // 4. Non-urgent kind after advancing clock 51 min -> active + refreshed JWT
    nowMs += 51 * 60 * 1_000;
    await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({
          hostId: "host_1",
          platform: "ios",
          pushToken: "ios-device-token-1",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "Worker finished",
          body: "Build passed",
          projectId: "proj_1",
          arenaId: "arena_1",
        }),
      }),
    );
    const fourth = sentRequests[3];
    const fourthAps = fourth?.body.aps as Record<string, unknown> | undefined;
    expect(fourth?.headers.get("apns-priority")).toBe("5");
    expect(fourthAps?.["interruption-level"]).toBe("active");
    expect(fourthAps?.category).toBeUndefined();
    expect(fourth?.headers.get("authorization")).not.toBe(first?.headers.get("authorization"));
  });

  it("maps APNs 410 / Unregistered / BadDeviceToken to unregistered and preserves 429 + Retry-After and permanent 4xx", async () => {
    const { privateKeyPem } = await generateTestP256PemPair();
    const responses = [
      new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 }),
      new Response(JSON.stringify({ reason: "BadDeviceToken" }), { status: 400 }),
      new Response(JSON.stringify({ reason: "InternalServerError" }), { status: 500 }),
      new Response(JSON.stringify({ reason: "BadTopic" }), { status: 400 }),
      new Response(JSON.stringify({ reason: "TooManyRequests" }), {
        status: 429,
        headers: { "retry-after": "15" },
      }),
    ];

    const handler = createPushRelayHandler({
      fetch: async () => responses.shift() ?? new Response(null, { status: 500 }),
      apns: {
        teamId: "TEAM1",
        keyId: "KEY1",
        bundleId: "com.tamat.anyprojects",
        privateKeyPem,
      },
    });

    const makeReq = () =>
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_1",
          platform: "ios",
          pushToken: "bad-token",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "Done",
          body: "Finished",
          projectId: null,
        }),
      });

    const r1 = await handler(makeReq());
    expect(r1.status).toBe(410);
    expect(await r1.json()).toEqual({ ok: false, status: "unregistered" });

    const r2 = await handler(makeReq());
    expect(r2.status).toBe(410);
    expect(await r2.json()).toEqual({ ok: false, status: "unregistered" });

    const r3 = await handler(makeReq());
    expect(r3.status).toBe(502);
    expect(await r3.json()).toEqual({
      ok: false,
      status: "error",
      httpStatus: 500,
      reason: "InternalServerError",
    });

    const r4 = await handler(makeReq());
    expect(r4.status).toBe(400);

    const r5 = await handler(makeReq());
    expect(r5.status).toBe(429);
    expect(r5.headers.get("retry-after")).toBe("15");

    // Worker custom fetch timeout covers stalled error-body read
    const { createApnsClient } = await import("../src/apns.js");
    const stallingApns = createApnsClient({
      teamId: "TEAM1",
      keyId: "KEY1",
      bundleId: "com.tamat.anyprojects",
      privateKeyPem,
      requestTimeoutMs: 40,
      fetch: async (_url, init) => {
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                controller.error(init.signal?.reason ?? new Error("Aborted"));
              },
              { once: true },
            );
          },
        });
        return new Response(stalledBody, { status: 500 });
      },
    });
    await expect(
      stallingApns.send({
        hostId: "host_1",
        platform: "ios",
        pushToken: "tok",
        kind: "worker_finished",
        privacyMode: "summary",
        title: "t",
        body: "b",
        projectId: null,
      }),
    ).rejects.toThrow(/timed out/i);
  });

  it("dispatches FCM HTTP v1 with high/normal priority, opaque encryptedRoutesHint, and unregistered mapping", async () => {
    const sentFcmBodies: Array<{
      url: string;
      auth: string | null;
      body: Record<string, unknown>;
    }> = [];
    const fcmResponses = [
      new Response(JSON.stringify({ name: "projects/demo/messages/101" }), { status: 200 }),
      new Response(JSON.stringify({ name: "projects/demo/messages/102" }), { status: 200 }),
      new Response(JSON.stringify({ name: "projects/demo/messages/103" }), { status: 200 }),
      new Response(
        JSON.stringify({
          error: {
            code: 404,
            status: "NOT_FOUND",
            details: [{ errorCode: "UNREGISTERED" }],
          },
        }),
        { status: 404 },
      ),
    ];

    const handler = createPushRelayHandler({
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        sentFcmBodies.push({
          url: String(input),
          auth: headers.get("authorization"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return fcmResponses.shift() ?? new Response(null, { status: 500 });
      },
      fcm: {
        projectId: "anyprojects-mobile",
        getAccessToken: async () => "mock-fcm-access-token",
      },
    });

    // 1. untrusted_approval -> HIGH priority, NO actionCategory, stringified encryptedRoutesHint
    const r1 = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_a",
          platform: "android",
          pushToken: "fcm-tok-1",
          kind: "untrusted_approval",
          privacyMode: "redacted",
          title: "Approval",
          body: "Open app",
          projectId: "proj_a",
          permissionId: "perm_9",
          trustLevel: "untrusted",
          encryptedRoutesHint: { iv: "abc", ct: "def" },
        }),
      }),
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      ok: true,
      status: "sent",
      messageName: "projects/demo/messages/101",
    });

    const m1 = sentFcmBodies[0]?.body.message as Record<string, unknown>;
    expect(sentFcmBodies[0]?.url).toBe(
      "https://fcm.googleapis.com/v1/projects/anyprojects-mobile/messages:send",
    );
    expect(sentFcmBodies[0]?.auth).toBe("Bearer mock-fcm-access-token");
    expect(m1.android).toEqual({ priority: "HIGH" });
    expect((m1.data as Record<string, string>).hostId).toBe("host_a");
    expect((m1.data as Record<string, string>).actionCategory).toBeUndefined();
    expect((m1.data as Record<string, string>).encryptedRoutesHint).toBe(
      JSON.stringify({ iv: "abc", ct: "def" }),
    );

    // 2. Trusted permission_requested -> HIGH priority + TRUSTED_PERMISSION actionCategory
    await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_a",
          platform: "android",
          pushToken: "fcm-tok-1",
          kind: "permission_requested",
          privacyMode: "summary",
          title: "Trusted approval",
          body: "Allow read?",
          projectId: "proj_a",
          trustLevel: "trusted",
        }),
      }),
    );
    const m2 = sentFcmBodies[1]?.body.message as Record<string, unknown>;
    expect(m2.android).toEqual({ priority: "HIGH" });
    expect((m2.data as Record<string, string>).actionCategory).toBe("TRUSTED_PERMISSION");

    // 3. Normal kind -> NORMAL priority
    await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_a",
          platform: "android",
          pushToken: "fcm-tok-1",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "Done",
          body: "Task complete",
          projectId: null,
          suggestionId: "sug_1",
        }),
      }),
    );
    const m3 = sentFcmBodies[2]?.body.message as Record<string, unknown>;
    expect(m3.android).toEqual({ priority: "NORMAL" });

    // 4. UNREGISTERED response -> status 410 + { ok: false, status: "unregistered" }
    const r4 = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_a",
          platform: "android",
          pushToken: "fcm-dead-tok",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "Done",
          body: "Task complete",
          projectId: null,
        }),
      }),
    );
    expect(r4.status).toBe(410);
    expect(await r4.json()).toEqual({ ok: false, status: "unregistered" });
  });

  it("supports WebCrypto Google Service Account RS256 OAuth token exchange for FCM", async () => {
    const { privateKeyPem, publicKey } = await generateTestRsaPemPair();
    let capturedAssertion = "";

    const handler = createPushRelayHandler({
      fetch: async (input, init) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          const params = new URLSearchParams(String(init?.body));
          capturedAssertion = params.get("assertion") ?? "";
          return new Response(JSON.stringify({ access_token: "sa-token-xyz", expires_in: 3600 }), {
            status: 200,
          });
        }
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sa-token-xyz");
        return new Response(JSON.stringify({ name: "projects/sa/messages/1" }), { status: 200 });
      },
      fcm: {
        projectId: "sa-proj",
        serviceAccount: {
          clientEmail: "relay@sa-proj.iam.gserviceaccount.com",
          privateKeyPem,
        },
      },
    });

    const res = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_sa",
          platform: "android",
          pushToken: "fcm-sa-tok",
          kind: "reminder_triggered",
          privacyMode: "summary",
          title: "Reminder",
          body: "Check PR",
          projectId: null,
        }),
      }),
    );
    expect(res.status).toBe(200);
    const parts = capturedAssertion.split(".");
    expect(parts).toHaveLength(3);
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      base64UrlToUint8Array(parts[2] ?? ""),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    expect(verified).toBe(true);
  });

  it("enforces IP and token-hash rate limiting and refills over time", async () => {
    let nowMs = 1_000_000;
    const limiter = new TokenBucketRateLimiter({
      capacity: 2,
      refillRatePerSecond: 1,
      maxBuckets: 2,
      now: () => nowMs,
    });
    expect(limiter.consume("k1").allowed).toBe(true);
    expect(limiter.consume("k1").allowed).toBe(true);
    const denied = limiter.consume("k1");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(1);

    nowMs += 1_000;
    expect(limiter.consume("k1").allowed).toBe(true);
    // Bound cardinality check
    limiter.consume("k2");
    limiter.consume("k3");
    expect(limiter.size).toBeLessThanOrEqual(2);

    // End-to-end handler rate limit per token hash across distinct IPs
    let handlerNow = 2_000_000;
    const handler = createPushRelayHandler({
      now: () => handlerNow,
      rateLimit: {
        ip: { capacity: 100, refillRatePerSecond: 10 },
        token: { capacity: 2, refillRatePerSecond: 0.5 },
      },
      fetch: async () => new Response(JSON.stringify({ name: "ok" }), { status: 200 }),
      fcm: {
        projectId: "p",
        getAccessToken: async () => "t",
      },
    });

    const sendFromIp = (ip: string) =>
      handler(
        new Request("https://relay.example/v1/push", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": ip },
          body: JSON.stringify({
            hostId: "host_rl",
            platform: "android",
            pushToken: "shared-target-token",
            kind: "worker_finished",
            privacyMode: "summary",
            title: "t",
            body: "b",
            projectId: null,
          }),
        }),
      );

    expect((await sendFromIp("198.51.100.1")).status).toBe(200);
    expect((await sendFromIp("198.51.100.2")).status).toBe(200);
    const limited = await sendFromIp("198.51.100.3");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("2");
    expect(await limited.json()).toEqual({
      ok: false,
      error: "rate_limited",
      retryAfterSeconds: 2,
    });

    handlerNow += 2_000;
    expect((await sendFromIp("198.51.100.4")).status).toBe(200);

    const hashA = await hashRateLimitKey("token-a");
    const hashB = await hashRateLimitKey("token-a");
    expect(hashA).toBe(hashB);
    expect(hashA).not.toContain("token-a");
  });

  it("handles /health, validation errors, worker export, and zero payload logging", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const handler = createPushRelayHandler({
        fetch: async () => new Response(JSON.stringify({ name: "m1" }), { status: 200 }),
        fcm: {
          projectId: "p",
          getAccessToken: async () => "t",
        },
      });

      const healthRes = await handler(new Request("https://relay.example/health"));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        service: "anyprojects-push-relay",
        apnsConfigured: false,
        fcmConfigured: true,
      });

      const invalidPlatformRes = await handler(
        new Request("https://relay.example/v1/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hostId: "host_val",
            platform: "windows",
            pushToken: "tok",
            kind: "worker_finished",
            privacyMode: "summary",
            title: "TOP_SECRET_TITLE",
            body: "TOP_SECRET_BODY",
            projectId: null,
            encryptedRoutesHint: "TOP_SECRET_HINT",
          }),
        }),
      );
      expect(invalidPlatformRes.status).toBe(400);
      const invalidText = await invalidPlatformRes.text();
      expect(invalidText).not.toContain("TOP_SECRET");

      const unconfiguredIosRes = await handler(
        new Request("https://relay.example/v1/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hostId: "host_val",
            platform: "ios",
            pushToken: "ios-tok",
            kind: "worker_finished",
            privacyMode: "summary",
            title: "TOP_SECRET_TITLE",
            body: "TOP_SECRET_BODY",
            projectId: null,
          }),
        }),
      );
      expect(unconfiguredIosRes.status).toBe(503);

      const okRes = await handler(
        new Request("https://relay.example/v1/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hostId: "host_val",
            platform: "android",
            pushToken: "android-tok",
            kind: "worker_finished",
            privacyMode: "summary",
            title: "TOP_SECRET_TITLE",
            body: "TOP_SECRET_BODY",
            projectId: null,
            encryptedRoutesHint: "TOP_SECRET_HINT",
          }),
        }),
      );
      expect(okRes.status).toBe(200);

      expect(logSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();

      // Cloudflare worker default export check
      const workerHealth = await workerDefault.fetch(
        new Request("https://relay.example/health"),
        {},
      );
      expect(workerHealth.status).toBe(200);
      expect(await workerHealth.json()).toEqual({
        ok: true,
        service: "anyprojects-push-relay",
        apnsConfigured: false,
        fcmConfigured: false,
      });
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("runs standalone Node HTTP server wrapping the Fetch handler", async () => {
    const instance = await startPushRelayServer({
      host: "127.0.0.1",
      port: 0,
      config: {
        fetch: async () => new Response(JSON.stringify({ name: "m-node" }), { status: 200 }),
        fcm: {
          projectId: "node-proj",
          getAccessToken: async () => "node-tok",
        },
      },
    });

    try {
      const health = await fetch(`http://127.0.0.1:${instance.port}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true, fcmConfigured: true });

      const push = await fetch(`http://127.0.0.1:${instance.port}/v1/push`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_node",
          platform: "android",
          pushToken: "node-device-tok",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "Done",
          body: "Ready",
          projectId: "proj_node",
        }),
      });
      expect(push.status).toBe(200);
      expect(await push.json()).toEqual({
        ok: true,
        status: "sent",
        messageName: "m-node",
      });
    } finally {
      await instance.close();
    }
  });

  it("rejects oversized requests with 413 while streaming before buffering full body", async () => {
    const upstreamFetch = vi.fn(
      async () => new Response(JSON.stringify({ name: "m" }), { status: 200 }),
    );
    const instance = await startPushRelayServer({
      host: "127.0.0.1",
      port: 0,
      config: {
        maxBodyBytes: 256,
        fetch: upstreamFetch,
        fcm: {
          projectId: "node-proj",
          getAccessToken: async () => "node-tok",
        },
      },
    });

    try {
      // 1. Declared Content-Length > maxBodyBytes
      const oversizedKnown = await fetch(`http://127.0.0.1:${instance.port}/v1/push`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(512) }),
      });
      expect(oversizedKnown.status).toBe(413);
      expect(await oversizedKnown.json()).toEqual({ ok: false, error: "payload_too_large" });

      // 2. Chunked stream without Content-Length exceeding maxBodyBytes mid-stream
      const chunkedResult = await new Promise<{ status: number | undefined; body: string }>(
        (resolveResult, rejectResult) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: instance.port,
              path: "/v1/push",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () => {
                resolveResult({
                  status: res.statusCode,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          req.on("error", (err) => {
            // Ignore EPIPE/ECONNRESET if server destroys socket after sending 413.
            if (
              (err as NodeJS.ErrnoException).code !== "EPIPE" &&
              (err as NodeJS.ErrnoException).code !== "ECONNRESET"
            ) {
              rejectResult(err);
            }
          });
          req.write('{"platform":"android","data":"');
          req.write("a".repeat(512));
          req.end('"}');
        },
      );
      expect(chunkedResult.status).toBe(413);
      expect(JSON.parse(chunkedResult.body)).toEqual({ ok: false, error: "payload_too_large" });
      expect(upstreamFetch).not.toHaveBeenCalled();
    } finally {
      await instance.close();
    }
  });

  it("rejects missing hostId, enforces Worker stream size limit, preserves existing bucket under eviction pressure, ignores spoofed IPs by default, and uses node:http2 for APNs", async () => {
    // 1. Missing hostId rejected with 400
    const handler = createPushRelayHandler({
      maxBodyBytes: 256,
      fetch: async () => new Response(null, { status: 200 }),
      fcm: { projectId: "p", getAccessToken: async () => "t" },
    });
    const noHostRes = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          platform: "android",
          pushToken: "tok",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "t",
          body: "b",
          projectId: null,
        }),
      }),
    );
    expect(noHostRes.status).toBe(400);

    // 2. Worker Fetch streaming body limit without Content-Length cancels reader early
    let pulls = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(128).fill(65));
      },
    });
    const streamRes = await handler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        body: hugeStream,
        duplex: "half",
      } as RequestInit),
    );
    expect(streamRes.status).toBe(413);
    expect(pulls).toBeLessThan(10);

    // 3. Rate limiter keeps exhausted existing bucket even when map is at capacity
    const limiter = new TokenBucketRateLimiter({
      capacity: 2,
      refillRatePerSecond: 1,
      maxBuckets: 2,
      now: () => 5_000,
    });
    expect(limiter.consume("A").allowed).toBe(true);
    expect(limiter.consume("A").allowed).toBe(true);
    expect(limiter.consume("B").allowed).toBe(true);
    // "A" is oldest in map of size 2, but already exists -> must NOT be pruned & reset!
    expect(limiter.consume("A").allowed).toBe(false);

    // 4. Direct Node server ignores spoofed cf-connecting-ip / x-forwarded-for by default
    const directServer = await startPushRelayServer({
      host: "127.0.0.1",
      port: 0,
      config: {
        rateLimit: {
          ip: { capacity: 1, refillRatePerSecond: 0.01 },
          token: { capacity: 100, refillRatePerSecond: 10 },
        },
        fetch: async () => new Response(JSON.stringify({ name: "ok" }), { status: 200 }),
        fcm: { projectId: "p", getAccessToken: async () => "t" },
      },
    });
    try {
      const sendSpoofed = (ip: string) =>
        fetch(`http://127.0.0.1:${directServer.port}/v1/push`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": ip,
            "x-forwarded-for": ip,
          },
          body: JSON.stringify({
            hostId: "host_1",
            platform: "android",
            pushToken: `tok-${ip}`,
            kind: "worker_finished",
            privacyMode: "summary",
            title: "t",
            body: "b",
            projectId: null,
          }),
        });
      expect((await sendSpoofed("203.0.113.1")).status).toBe(200);
      expect((await sendSpoofed("203.0.113.2")).status).toBe(429);
    } finally {
      await directServer.close();
    }

    // 5. Default Node APNs transport uses node:http2, reuses session across dispatches, and times out stalled responses
    const { privateKeyPem } = await generateTestP256PemPair();
    let h2SessionCount = 0;
    const h2Server = createHttp2Server((req, res) => {
      if (req.url?.includes("tok_h2_stall")) {
        req.resume();
        return; // Never send response headers/end to test APNs deadline
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
          string,
          unknown
        >;
        expect(parsed.hostId).toBe("host_h2");
        expect(req.headers["apns-topic"]).toBe("com.tamat.anyprojects.mobile");
        res.writeHead(200, { "apns-id": "h2-apns-id-1" });
        res.end();
      });
    });
    h2Server.on("session", () => {
      h2SessionCount += 1;
    });
    await new Promise<void>((resolve) => h2Server.listen(0, "127.0.0.1", resolve));
    const h2Port = (h2Server.address() as AddressInfo).port;
    try {
      const apnsClient = createApnsClient({
        teamId: "TEAM1",
        keyId: "KEY1",
        bundleId: "com.tamat.anyprojects.mobile",
        privateKeyPem,
        endpointBaseUrl: `http://127.0.0.1:${h2Port}`,
        requestTimeoutMs: 120,
      });
      const r1 = await apnsClient.send({
        hostId: "host_h2",
        platform: "ios",
        pushToken: "tok_h2",
        kind: "worker_finished",
        privacyMode: "redacted",
        title: "Worker update",
        body: "Open AnyProjects to view details",
        projectId: null,
      });
      const r2 = await apnsClient.send({
        hostId: "host_h2",
        platform: "ios",
        pushToken: "tok_h2_2",
        kind: "worker_finished",
        privacyMode: "redacted",
        title: "Worker update 2",
        body: "Open AnyProjects to view details 2",
        projectId: null,
      });
      expect(r1).toEqual({ ok: true, status: "sent", apnsId: "h2-apns-id-1" });
      expect(r2).toEqual({ ok: true, status: "sent", apnsId: "h2-apns-id-1" });
      expect(h2SessionCount).toBe(1);

      await expect(
        apnsClient.send({
          hostId: "host_h2",
          platform: "ios",
          pushToken: "tok_h2_stall",
          kind: "worker_finished",
          privacyMode: "redacted",
          title: "Stall",
          body: "stall",
          projectId: null,
        }),
      ).rejects.toThrow(/timed out/i);
    } finally {
      await new Promise<void>((resolve) => h2Server.close(() => resolve()));
    }

    // 6. Preserves encryptedRoutesHint v + hostId, returns 413 without awaiting hung reader.cancel(), and handles trusted x-real-ip & chunked 413
    const capturedHints: unknown[] = [];
    const hintHandler = createPushRelayHandler({
      maxBodyBytes: 64,
      fetch: async (_url, init) => {
        capturedHints.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ name: "ok" }), { status: 200 });
      },
      fcm: { projectId: "p", getAccessToken: async () => "t" },
    });
    const resPreserve = await hintHandler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_hint_preserve",
          platform: "android",
          pushToken: "tok_preserve",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "t",
          body: "b",
          projectId: null,
          encryptedRoutesHint: { v: 1, hostId: "host_hint_preserve", iv: "iv1", ct: "ct1" },
        }),
      }),
    );
    // Handler with normal maxBodyBytes to verify forwarding
    const hintHandlerFull = createPushRelayHandler({
      fetch: async (_url, init) => {
        capturedHints.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ name: "ok" }), { status: 200 });
      },
      fcm: { projectId: "p", getAccessToken: async () => "t" },
    });
    expect(resPreserve.status).toBe(413);
    const resFull = await hintHandlerFull(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "host_hint_preserve",
          platform: "android",
          pushToken: "tok_preserve",
          kind: "worker_finished",
          privacyMode: "summary",
          title: "t",
          body: "b",
          projectId: null,
          encryptedRoutesHint: { v: 1, hostId: "host_hint_preserve", iv: "iv1", ct: "ct1" },
        }),
      }),
    );
    expect(resFull.status).toBe(200);
    expect(
      (capturedHints[0] as { message?: { data?: { encryptedRoutesHint?: string } } }).message?.data
        ?.encryptedRoutesHint,
    ).toBe(JSON.stringify({ v: 1, hostId: "host_hint_preserve", iv: "iv1", ct: "ct1" }));

    // Slow cancel stream still returns 413 immediately
    const hungCancelStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(128).fill(0x61));
      },
      cancel() {
        return new Promise(() => {}); // Intentionally never resolves
      },
    });
    const hungCancelRes = await hintHandler(
      new Request("https://relay.example/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hungCancelStream,
        duplex: "half",
      } as RequestInit),
    );
    expect(hungCancelRes.status).toBe(413);

    // Node server with trustProxy: respects x-real-ip when x-forwarded-for is missing, falls back when blank, and returns 413 on mid-stream chunked overflow
    const trustedServer = await startPushRelayServer({
      host: "127.0.0.1",
      port: 0,
      trustProxy: true,
      config: {
        maxBodyBytes: 256,
        rateLimit: {
          ip: { capacity: 1, refillRatePerSecond: 0.01 },
          token: { capacity: 100, refillRatePerSecond: 10 },
        },
        fetch: async () => new Response(JSON.stringify({ name: "ok" }), { status: 200 }),
        fcm: { projectId: "p", getAccessToken: async () => "t" },
      },
    });
    try {
      const sendTrusted = (headers: Record<string, string>, token: string) =>
        fetch(`http://127.0.0.1:${trustedServer.port}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({
            hostId: "host_1",
            platform: "android",
            pushToken: token,
            kind: "worker_finished",
            privacyMode: "summary",
            title: "t",
            body: "b",
            projectId: null,
          }),
        });
      expect((await sendTrusted({ "x-real-ip": "198.51.100.10" }, "tok-xri-1")).status).toBe(200);
      expect((await sendTrusted({ "x-real-ip": "198.51.100.11" }, "tok-xri-2")).status).toBe(200);
      expect((await sendTrusted({ "x-forwarded-for": "   " }, "tok-blank-1")).status).toBe(200);
      expect((await sendTrusted({ "x-forwarded-for": "" }, "tok-blank-2")).status).toBe(429);

      // Mid-stream chunked request > 256 bytes returns HTTP 413 cleanly over TCP on a fresh IP,
      // AND consumes IP rate-limit capacity so a second oversized request from that IP returns 429 before reading body!
      const http = await import("node:http");
      const sendChunkedOverflow = (realIp: string) =>
        new Promise<number>((resolve) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: trustedServer.port,
              path: "/v1/push",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                "x-real-ip": realIp,
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", () => {
            // Early connection close on 413/429 may emit EPIPE/ECONNRESET on the client write side.
          });
          req.write("a".repeat(200));
          setTimeout(() => {
            if (!req.destroyed) {
              req.write("b".repeat(200));
              req.end();
            }
          }, 10);
        });
      expect(await sendChunkedOverflow("198.51.100.12")).toBe(413);
      expect(await sendChunkedOverflow("198.51.100.12")).toBe(429);
    } finally {
      await trustedServer.close();
    }

    // Env-configured trustProxy allowlist: right-to-left XFF ignores spoofed leftmost IPs,
    // ignores spoofed cf-connecting-ip unless ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER=true.
    const prevTrustProxyEnv = process.env["ANYPROJECTS_PUSH_RELAY_TRUST_PROXY"];
    const prevTrustCfEnv = process.env["ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER"];
    process.env["ANYPROJECTS_PUSH_RELAY_TRUST_PROXY"] = "127.0.0.1,10.0.0.1";
    delete process.env["ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER"];
    const envProxyServer = await startPushRelayServer({
      host: "127.0.0.1",
      port: 0,
      config: {
        rateLimit: {
          ip: { capacity: 1, refillRatePerSecond: 0.01 },
          token: { capacity: 100, refillRatePerSecond: 10 },
        },
        fetch: async () => new Response(JSON.stringify({ name: "ok" }), { status: 200 }),
        fcm: { projectId: "p", getAccessToken: async () => "t" },
      },
    });
    try {
      const sendViaEnvProxy = (headers: Record<string, string>, token: string) =>
        fetch(`http://127.0.0.1:${envProxyServer.port}/v1/push`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({
            hostId: "host_1",
            platform: "android",
            pushToken: token,
            kind: "worker_finished",
            privacyMode: "summary",
            title: "t",
            body: "b",
            projectId: null,
          }),
        });
      // Right-to-left XFF skips trusted proxy 10.0.0.1 and keys rate limit on real client 198.51.100.77,
      // so rotating spoofed leftmost IP + spoofed cf-connecting-ip still hits 429 on 198.51.100.77!
      expect(
        (
          await sendViaEnvProxy(
            {
              "cf-connecting-ip": "1.1.1.1",
              "x-forwarded-for": "9.9.9.9, 198.51.100.77, 10.0.0.1",
            },
            "tok-xff-1",
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await sendViaEnvProxy(
            {
              "cf-connecting-ip": "2.2.2.2",
              "x-forwarded-for": "8.8.8.8, 198.51.100.77, 10.0.0.1",
            },
            "tok-xff-2",
          )
        ).status,
      ).toBe(429);
      // Different real client IP gets its own bucket cleanly
      expect(
        (
          await sendViaEnvProxy(
            { "x-forwarded-for": "8.8.8.8, 198.51.100.88, 10.0.0.1" },
            "tok-xff-3",
          )
        ).status,
      ).toBe(200);
    } finally {
      await envProxyServer.close();
      if (prevTrustProxyEnv === undefined) {
        delete process.env["ANYPROJECTS_PUSH_RELAY_TRUST_PROXY"];
      } else {
        process.env["ANYPROJECTS_PUSH_RELAY_TRUST_PROXY"] = prevTrustProxyEnv;
      }
      if (prevTrustCfEnv === undefined) {
        delete process.env["ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER"];
      } else {
        process.env["ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER"] = prevTrustCfEnv;
      }
    }
  });

  it("evicts stale buckets in O(1) at capacity and coalesces concurrent APNs JWT signing", async () => {
    // 1. TokenBucketRateLimiter stops pruning at first non-stale entry and caps bucket count
    let clock = 1_000;
    const limiter = new TokenBucketRateLimiter({
      capacity: 5,
      refillRatePerSecond: 1,
      maxBuckets: 4,
      staleTtlMs: 100,
      now: () => clock,
    });
    for (let i = 0; i < 4; i += 1) {
      expect(limiter.consume(`k-${i}`, 1).allowed).toBe(true);
    }
    expect(limiter.size).toBe(4);
    // Advance clock slightly so buckets are still warm, then touch k-0 and insert k-4 -> LRU evicts k-1
    clock += 10;
    expect(limiter.consume("k-0", 1).allowed).toBe(true);
    expect(limiter.consume("k-4", 1).allowed).toBe(true);
    expect(limiter.size).toBe(4);
    // Advance past staleTtlMs -> inserting k-5 evicts stale oldest entry in O(1) while keeping capacity bounded
    clock += 500;
    expect(limiter.consume("k-5", 1).allowed).toBe(true);
    expect(limiter.size).toBe(4);
    // Re-consuming evicted k-1 starts fresh with full capacity (remainingTokens = 4)
    expect(limiter.consume("k-1", 1).remainingTokens).toBe(4);

    // 2. Concurrent APNs requests share a single in-flight JWT minting pass
    const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
    const privateKeyPem = derToPem(pkcs8, "PRIVATE KEY");
    const seenAuthHeaders = new Set<string>();
    const apns = createApnsClient({
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      bundleId: "dev.anyprojects.mobile",
      privateKeyPem,
      now: () => 1_700_000_000_000,
      fetch: async (_input, init) => {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.add(headers.get("authorization") ?? "");
        return new Response("", { status: 200 });
      },
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        apns.send({
          hostId: "host_1",
          platform: "ios",
          pushToken: `tok_${i}`,
          kind: "worker_finished",
          privacyMode: "summary",
          title: "Done",
          body: "Finished",
          projectId: null,
        }),
      ),
    );
    expect(results.every((r) => r.status === "sent")).toBe(true);
    // All 6 concurrent requests received the exact same coalesced Bearer JWT
    expect(seenAuthHeaders.size).toBe(1);

    // 3. FCM OAuth token refresh and send attach bounded AbortSignal timeouts and respect coalesceInflight=false
    const rsaKeyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const rsaPkcs8 = await crypto.subtle.exportKey("pkcs8", rsaKeyPair.privateKey);
    const rsaPem = derToPem(rsaPkcs8, "PRIVATE KEY");

    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const fcmClient = createFcmClient({
      projectId: "demo-timeout",
      requestTimeoutMs: 2_000,
      serviceAccount: {
        clientEmail: "svc@demo.iam.gserviceaccount.com",
        privateKeyPem: rsaPem,
      },
      fetch: async (input, init) => {
        seenSignals.push(init?.signal);
        if (String(input).includes("oauth2.googleapis.com")) {
          return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ name: "projects/demo/messages/1" }), { status: 200 });
      },
    });
    const fcmRes = await fcmClient.send({
      hostId: "host_1",
      platform: "android",
      pushToken: "fcm-tok-timeout",
      kind: "worker_finished",
      privacyMode: "summary",
      title: "Done",
      body: "Finished",
      projectId: null,
    });
    expect(fcmRes.status).toBe("sent");
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[1]).toBeInstanceOf(AbortSignal);

    // Non-coalesced Workers mode executes independent OAuth fetches while sharing resolved token afterward
    let oauthCalls = 0;
    const workersProvider = createServiceAccountTokenProvider(
      { clientEmail: "svc@demo.iam.gserviceaccount.com", privateKeyPem: rsaPem },
      {
        coalesceInflight: false,
        fetch: async () => {
          oauthCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(
            JSON.stringify({ access_token: `tok-${oauthCalls}`, expires_in: 3600 }),
            { status: 200 },
          );
        },
      },
    );
    await Promise.all([workersProvider(), workersProvider()]);
    expect(oauthCalls).toBe(2);
    await workersProvider();
    expect(oauthCalls).toBe(2);

    // Unified Node runtime detection excludes Cloudflare Workers (nodejs_compat) for both APNs & FCM
    expect(isNodeRuntime()).toBe(true);

    // FCM 401 invalidates cached OAuth access token and retries once; persistent 401 maps to retryable HTTP 502
    let fcm401OauthCount = 0;
    const fcm401AuthHeaders: string[] = [];
    const retry401Client = createFcmClient({
      projectId: "demo-401",
      serviceAccount: { clientEmail: "svc@demo.iam.gserviceaccount.com", privateKeyPem: rsaPem },
      fetch: async (input, init) => {
        if (String(input).includes("oauth2.googleapis.com")) {
          fcm401OauthCount += 1;
          return new Response(
            JSON.stringify({ access_token: `tok-${fcm401OauthCount}`, expires_in: 3600 }),
            { status: 200 },
          );
        }
        const headers = new Headers(init?.headers);
        const auth = headers.get("authorization") ?? "";
        fcm401AuthHeaders.push(auth);
        if (auth === "Bearer tok-1") {
          return new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED" } }), {
            status: 401,
          });
        }
        return new Response(JSON.stringify({ name: "projects/demo-401/messages/ok" }), {
          status: 200,
        });
      },
    });
    const recovered401 = await retry401Client.send({
      hostId: "host_1",
      platform: "android",
      pushToken: "fcm-tok-401",
      kind: "permission_requested",
      privacyMode: "summary",
      title: "Approve",
      body: "Pending",
      projectId: null,
    });
    expect(recovered401).toEqual({
      ok: true,
      status: "sent",
      messageName: "projects/demo-401/messages/ok",
    });
    expect(fcm401OauthCount).toBe(2);
    expect(fcm401AuthHeaders).toEqual(["Bearer tok-1", "Bearer tok-2"]);

    // Persistent 401 after refresh maps to HTTP 502 (retryable upstream auth failure, NOT 400 permanent drop)
    let persistent401OauthCount = 0;
    const persistent401Handler = createPushRelayHandler({
      fcm: {
        projectId: "demo-401-persist",
        serviceAccount: { clientEmail: "svc@demo.iam.gserviceaccount.com", privateKeyPem: rsaPem },
      },
      fetch: async (input) => {
        if (String(input).includes("oauth2.googleapis.com")) {
          persistent401OauthCount += 1;
          return new Response(
            JSON.stringify({ access_token: `bad-${persistent401OauthCount}`, expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED" } }), {
          status: 401,
        });
      },
    });
    const persist401Res = await persistent401Handler(
      new Request("https://relay.example.com/v1/push", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.201" },
        body: JSON.stringify({
          hostId: "host_1",
          platform: "android",
          pushToken: "fcm-tok-401-persist",
          kind: "permission_requested",
          privacyMode: "summary",
          title: "Approve",
          body: "Pending",
          projectId: null,
        }),
      }),
    );
    expect(persist401Res.status).toBe(502);
    expect(persistent401OauthCount).toBe(2);
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Cloudflare-Workers" },
      configurable: true,
    });
    try {
      expect(isNodeRuntime()).toBe(false);
    } finally {
      if (origNav) {
        Object.defineProperty(globalThis, "navigator", origNav);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });
});
