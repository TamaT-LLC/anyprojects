import { createServer, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BodyPayloadTooLargeError,
  createConfigFromEnv,
  createPushRelayCoreHandler,
  DEFAULT_MAX_BODY_BYTES,
  type PushRelayConfig,
} from "./index.js";

export interface PushRelayServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly config?: PushRelayConfig;
  /**
   * Trust forwarded client IP headers (`x-forwarded-for`, `x-real-ip`) when connected from trusted
   * reverse proxies (`true` or allowlist of proxy IP addresses). Default `false` (or env
   * `ANYPROJECTS_PUSH_RELAY_TRUST_PROXY`).
   */
  readonly trustProxy?: boolean | readonly string[];
  /**
   * Explicitly trust `cf-connecting-ip` from a trusted proxy (only enable when Cloudflare sits
   * directly in front of the proxy and strips spoofed `cf-connecting-ip` headers). Default `false`
   * (or env `ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER`).
   */
  readonly trustCfConnectingIp?: boolean;
}

function normalizeIpAddress(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.startsWith("::ffff:") && trimmed.includes(".")) {
    return trimmed.slice("::ffff:".length);
  }
  return trimmed;
}

export function parseTrustProxyEnv(
  raw: string | undefined,
): boolean | readonly string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "false" || lower === "0") {
    return false;
  }
  if (lower === "true" || lower === "1") {
    return true;
  }
  const entries = trimmed
    .split(",")
    .map((entry) => normalizeIpAddress(entry))
    .filter((entry) => entry.length > 0);
  return entries.length > 0 ? entries : false;
}

function parseBooleanEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1") {
    return true;
  }
  if (lower === "false" || lower === "0" || lower.length === 0) {
    return false;
  }
  return false;
}

function isTrustedProxyAddress(
  remoteAddress: string | undefined,
  trustProxy: boolean | readonly string[] | undefined,
): boolean {
  if (trustProxy === true) {
    return true;
  }
  if (!trustProxy || !remoteAddress) {
    return false;
  }
  const normalizedRemote = normalizeIpAddress(remoteAddress);
  return trustProxy.some((allowed) => normalizeIpAddress(allowed) === normalizedRemote);
}

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0] ?? null;
  }
  return null;
}

function collectForwardedHops(value: string | string[] | undefined): string[] {
  const rawList = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const hops: string[] = [];
  for (const raw of rawList) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        hops.push(trimmed);
      }
    }
  }
  return hops;
}

function resolveNodeClientIp(
  req: IncomingMessage,
  trustProxy: boolean | readonly string[] | undefined,
  trustCfConnectingIp = false,
): string {
  const remoteAddress = req.socket.remoteAddress;
  if (isTrustedProxyAddress(remoteAddress, trustProxy)) {
    if (trustCfConnectingIp) {
      const cf = firstHeaderValue(req.headers["cf-connecting-ip"])?.trim();
      if (cf && cf.length > 0) {
        return cf;
      }
    }
    const hops = collectForwardedHops(req.headers["x-forwarded-for"]);
    if (hops.length > 0) {
      if (Array.isArray(trustProxy)) {
        // Walk from right to left so client-spoofed leftmost entries cannot bypass rate limits:
        // skip trusted proxy hops and return the rightmost untrusted client IP.
        for (let i = hops.length - 1; i >= 0; i -= 1) {
          const hop = hops[i];
          if (hop && !isTrustedProxyAddress(hop, trustProxy)) {
            return hop;
          }
        }
        return hops[0] ?? remoteAddress ?? "unknown";
      }
      // Single-hop trustProxy=true: pick the rightmost entry appended by the reverse proxy.
      return hops[hops.length - 1] ?? remoteAddress ?? "unknown";
    }
    const xri = firstHeaderValue(req.headers["x-real-ip"])?.trim();
    if (xri && xri.length > 0) {
      return xri;
    }
  }
  return remoteAddress ?? "unknown";
}

function extractNodePathname(rawUrl: string | undefined): string {
  if (!rawUrl || rawUrl.length === 0) {
    return "/";
  }
  if (rawUrl.charCodeAt(0) === 47 /* '/' */) {
    const queryIdx = rawUrl.indexOf("?");
    return queryIdx >= 0 ? rawUrl.slice(0, queryIdx) : rawUrl;
  }
  try {
    return new URL(rawUrl, "http://127.0.0.1").pathname;
  } catch {
    return "/";
  }
}

async function readIncomingBodyText(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  if (req.method === "GET" || req.method === "HEAD") {
    return "";
  }

  const rawContentLength = firstHeaderValue(req.headers["content-length"]);
  if (rawContentLength !== null) {
    const declaredLength = Number.parseInt(rawContentLength, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      req.pause();
      throw new BodyPayloadTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBodyBytes) {
      chunks.length = 0;
      req.pause();
      throw new BodyPayloadTooLargeError();
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return "";
  }
  if (chunks.length === 1) {
    return chunks[0]?.toString("utf8") ?? "";
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

export function createPushRelayNodeServer(
  config: PushRelayConfig = {},
  options: {
    readonly trustProxy?: boolean | readonly string[];
    readonly trustCfConnectingIp?: boolean;
  } = {},
): Server {
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const coreHandler = createPushRelayCoreHandler(config);

  return createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const pathname = extractNodePathname(req.url);
      const clientIp = resolveNodeClientIp(
        req,
        options.trustProxy,
        options.trustCfConnectingIp === true,
      );
      const contentLengthHeader = firstHeaderValue(req.headers["content-length"]);
      const result = await coreHandler({
        method,
        pathname,
        clientIp,
        contentLengthHeader,
        readBodyText: () => readIncomingBodyText(req, maxBodyBytes),
      });
      const closeEarly = !req.complete && method !== "GET" && method !== "HEAD";
      res.statusCode = result.status;
      res.setHeader("cache-control", "no-store");
      if (closeEarly) {
        res.setHeader("connection", "close");
      }
      if (result.headers) {
        for (const [name, value] of Object.entries(result.headers)) {
          res.setHeader(name, value);
        }
      }
      const finalize = closeEarly
        ? () => {
            req.destroy();
          }
        : undefined;
      if (result.bodyJson === undefined) {
        res.end(finalize);
      } else {
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(result.bodyJson, finalize);
      }
    } catch (error) {
      if (error instanceof BodyPayloadTooLargeError) {
        if (!res.headersSent) {
          res.statusCode = 413;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.setHeader("cache-control", "no-store");
          res.setHeader("connection", "close");
          res.end(JSON.stringify({ ok: false, error: "payload_too_large" }), () => {
            req.destroy();
          });
        } else {
          req.destroy();
        }
        return;
      }
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "internal_error" }));
      } else {
        res.end();
      }
    }
  });
}

export async function startPushRelayServer(
  options: PushRelayServerOptions = {},
): Promise<{ server: Server; port: number; host: string; close: () => Promise<void> }> {
  const host = options.host ?? process.env["ANYPROJECTS_PUSH_RELAY_HOST"] ?? "127.0.0.1";
  const envPortRaw = process.env["ANYPROJECTS_PUSH_RELAY_PORT"];
  const parsedEnvPort = envPortRaw !== undefined ? Number.parseInt(envPortRaw, 10) : 8787;
  const port = options.port ?? (Number.isFinite(parsedEnvPort) ? parsedEnvPort : 8787);
  const config = options.config ?? createConfigFromEnv(process.env);

  const trustProxy =
    options.trustProxy ?? parseTrustProxyEnv(process.env["ANYPROJECTS_PUSH_RELAY_TRUST_PROXY"]);
  const trustCfConnectingIp =
    options.trustCfConnectingIp ??
    parseBooleanEnv(process.env["ANYPROJECTS_PUSH_RELAY_TRUST_CF_HEADER"]);

  const server = createPushRelayNodeServer(config, {
    ...(trustProxy !== undefined ? { trustProxy } : {}),
    ...(trustCfConnectingIp !== undefined ? { trustCfConnectingIp } : {}),
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;

  return {
    server,
    port: actualPort,
    host,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) {
            rejectClose(err);
          } else {
            resolveClose();
          }
        });
      }),
  };
}

const isMainModule =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const instance = await startPushRelayServer();
  console.log(`anyprojects push-relay listening on http://${instance.host}:${instance.port}`);

  const shutdown = () => {
    void instance.close().then(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
