import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConfigFromEnv, createPushRelayHandler, type PushRelayConfig } from "./index.js";

export interface PushRelayServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly config?: PushRelayConfig;
}

function toWebHeaders(rawHeaders: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) {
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
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (req.method === "GET" || req.method === "HEAD") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  if (chunks.length === 0) {
    return undefined;
  }
  const combined = Buffer.concat(chunks);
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

export function createPushRelayNodeServer(config: PushRelayConfig = {}): Server {
  const handler = createPushRelayHandler(config);

  return createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const requestUrl = new URL(req.url ?? "/", `http://${host}`);
      const headers = toWebHeaders(req.headers);
      if (!headers.has("x-forwarded-for") && req.socket.remoteAddress) {
        headers.set("x-forwarded-for", req.socket.remoteAddress);
      }
      const body = await readIncomingBody(req);
      const init: RequestInit = {
        method: req.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
      };
      const webRequest = new Request(requestUrl, init);
      const webResponse = await handler(webRequest);
      await writeWebResponse(res, webResponse);
    } catch {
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

  const server = createPushRelayNodeServer(config);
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
