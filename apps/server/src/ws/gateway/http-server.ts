import {
  classifyConnection,
  isAllowedLocalOrigin,
  WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
} from "../remote-auth.js";
import { authenticateRequest } from "./auth.js";
import type { GatewayState } from "./gateway-state.js";
import { handleMediaHttpRequest } from "./media-http.js";
import { createServer, type IncomingMessage, WebSocketServer } from "./platform.js";
import { canAccessLocalSpaceAvatars, type DeliveryTransport } from "./protocol.js";

function buildAttachmentCorsHeaders(
  origin: string | string[] | undefined,
): Record<string, string> | null {
  const raw = Array.isArray(origin) ? origin[0] : origin;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  const trimmed = raw.trim();
  if (!isAllowedLocalOrigin(trimmed)) {
    return null;
  }
  return {
    "Access-Control-Allow-Origin": trimmed,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, X-AnyProjects-Local-Token, If-None-Match, Range",
    "Access-Control-Expose-Headers":
      "ETag, Content-Disposition, Content-Length, Content-Range, Accept-Ranges",
    "Access-Control-Max-Age": "600",
  };
}

function firstHeaderToken(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") {
    return null;
  }
  const first = value.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

export function resolveMediaBaseUrl(
  gateway: GatewayState,
  req: IncomingMessage,
  deliveryTransport: DeliveryTransport,
): string {
  const fallback = `http://${gateway.host}:${gateway.owner.port}`;
  let proto: "http" | "https" = "http";
  if (deliveryTransport === "direct_remote") {
    const forwardedProto = firstHeaderToken(req.headers["x-forwarded-proto"])?.toLowerCase();
    if (forwardedProto === "https" || forwardedProto === "wss") {
      proto = "https";
    } else if (forwardedProto === "http" || forwardedProto === "ws") {
      proto = "http";
    } else {
      const forwarded = req.headers.forwarded;
      const forwardedStr = Array.isArray(forwarded) ? forwarded[0] : forwarded;
      if (typeof forwardedStr === "string" && /\bproto=https\b/i.test(forwardedStr)) {
        proto = "https";
      } else if ((req.socket as { readonly encrypted?: boolean }).encrypted) {
        proto = "https";
      }
    }
  }
  const rawHost =
    deliveryTransport === "direct_remote"
      ? (firstHeaderToken(req.headers["x-forwarded-host"]) ?? firstHeaderToken(req.headers.host))
      : firstHeaderToken(req.headers.host);
  if (!rawHost) {
    return fallback;
  }
  try {
    const parsed = new URL(`${proto}://${rawHost}`);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return fallback;
    }
    return parsed.origin;
  } catch {
    return fallback;
  }
}

export function createGatewayServer(gateway: GatewayState) {
  const httpServer = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Malformed request URL" }));
      return;
    }
    if (url.pathname.startsWith("/media/")) {
      void handleMediaHttpRequest(gateway, req, res, url);
      return;
    }
    const isAttachmentsPath = url.pathname === "/api/attachments" && Boolean(gateway.attachments);
    const avatarPath = url.pathname === "/api/space/avatars";
    if (isAttachmentsPath || avatarPath) {
      const corsHeaders = buildAttachmentCorsHeaders(req.headers.origin);
      if (req.method === "OPTIONS") {
        if (corsHeaders) {
          if (avatarPath) {
            corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
            corsHeaders["Access-Control-Allow-Headers"] += ", X-Avatar-Name";
          }
          res.writeHead(204, corsHeaders).end();
        } else {
          res.writeHead(403).end();
        }
        return;
      }
      if (corsHeaders) {
        for (const [key, value] of Object.entries(corsHeaders)) {
          res.setHeader(key, value);
        }
      }
    }
    const auth = authenticateRequest(gateway, req);
    if (!auth.ok) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="anyprojects"',
      });
      res.end(JSON.stringify({ ok: false, error: WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON }));
      return;
    }
    if (avatarPath) {
      if (!canAccessLocalSpaceAvatars(auth.context)) {
        res.writeHead(403).end();
        return;
      }
      if (!gateway.avatars) {
        res.writeHead(404).end();
        return;
      }
      void gateway.avatars.http(req, res, url);
      return;
    }
    if (isAttachmentsPath && gateway.attachments) {
      if (auth.context.mode !== "local" && auth.context.scope !== "full") {
        res.writeHead(403).end();
        return;
      }
      void gateway.attachments.http(req, res, url);
      return;
    }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          epoch: gateway.epoch,
          safeMode: gateway.safeMode,
          authContext: auth.context,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 1 },
    },
  });
  gateway.httpServer = httpServer;
  gateway.wss = wss;

  httpServer.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", `http://${gateway.host}`);
    if (reqUrl.pathname !== "/ws" && reqUrl.pathname !== "/") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const classification = classifyConnection(req);
    if (classification.kind === "local" && !isAllowedLocalOrigin(req.headers.origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
  return { httpServer, wss };
}
