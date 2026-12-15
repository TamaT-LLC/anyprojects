import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConfigFromEnv,
  createPushRelayHandler,
  DEFAULT_MAX_BODY_BYTES,
  type PushRelayConfig,
} from "./index.js";

const FORWARDED_IP_HEADERS = new Set(["cf-connecting-ip", "x-forwarded-for", "x-real-ip"]);

export interface PushRelayServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly config?: PushRelayConfig;
  /** Trust forwarded client IP headers (`cf-connecting-ip`, `x-forwarded-for`, `x-real-ip`). Default `false`. */
  readonly trustProxy?: boolean | readonly string[];
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds maxBodyBytes");
    this.name = "PayloadTooLargeError";
  }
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
  return trustProxy.includes(remoteAddress);
}

function toWebHeaders(
  rawHeaders: IncomingMessage["headers"],
  preserveForwardedHeaders: boolean,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) {
      continue;
    }
    if (!preserveForwardedHeaders && FORWARDED_IP_HEADERS.has(name.toLowerCase())) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function readIncomingBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (req.method === "GET" || req.method === "HEAD") {
    return undefined;
  }

  const contentLengthHeader = req.headers["content-length"];
  const rawContentLength = Array.isArray(contentLengthHeader)
    ? contentLengthHeader[0]
    : contentLengthHeader;
  if (rawContentLength !== undefined) {
    const declaredLength = Number.parseInt(rawContentLength, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      req.pause();
      throw new PayloadTooLargeError();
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
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  const combined = Buffer.concat(chunks, totalBytes);
  const buffer = new ArrayBuffer(combined.byteLength);
  new Uint8Array(buffer).set(combined);
  return new Uint8Array(buffer);
}

async function writeWebResponse(res: ServerResponse, webResponse: Response): Promise<void> {
  res.statusCode = webResponse.status;
  webResponse.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (webResponse.body === null) {
    res.end();
    return;
  }
  const arrayBuffer = await webResponse.arrayBuffer();
  res.end(Buffer.from(arrayBuffer));
}

function hasValidForwardedIp(headers: Headers): boolean {
  const cf = headers.get("cf-connecting-ip")?.trim();
  if (cf && cf.length > 0) {
    return true;
  }
  const xff = headers.get("x-forwarded-for");
  if (xff !== null) {
    const first = xff.split(",")[0]?.trim();
    if (first && first.length > 0) {
      return true;
    }
    headers.delete("x-forwarded-for");
  }
  const xri = headers.get("x-real-ip")?.trim();
  if (xri && xri.length > 0) {
    return true;
  }
  return false;
}

export function createPushRelayNodeServer(
  config: PushRelayConfig = {},
  options: { readonly trustProxy?: boolean | readonly string[] } = {},
): Server {
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const handler = createPushRelayHandler(config);

  return createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const requestUrl = new URL(req.url ?? "/", `http://${host}`);
      const remoteAddress = req.socket.remoteAddress;
      const trustedProxy = isTrustedProxyAddress(remoteAddress, options.trustProxy);
      const headers = toWebHeaders(req.headers, trustedProxy);
      if (remoteAddress && (!trustedProxy || !hasValidForwardedIp(headers))) {
        headers.set("x-forwarded-for", remoteAddress);
      }
      const body = await readIncomingBody(req, maxBodyBytes);
      const init: RequestInit = {
        method: req.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
      };
      const webRequest = new Request(requestUrl, init);
      const webResponse = await handler(webRequest);
      await writeWebResponse(res, webResponse);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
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

  const server = createPushRelayNodeServer(config, {
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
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
