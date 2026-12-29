import {
  getMediaTicketTargetId,
  type MediaResolvedTarget,
  type MediaResolveResult,
  reconstructMediaTicketTarget,
} from "../media-ticket.js";
import { classifyConnection, isAllowedLocalOrigin } from "../remote-auth.js";
import { isClientStillAuthorized, resolveActiveRemoteContext } from "./auth.js";
import type { ActiveHttpMediaStream, ClientSubscriptionState } from "./client-state.js";
import type { GatewayState } from "./gateway-state.js";
import {
  canReadProjectMedia,
  isTargetHidden,
  resolveTranscodeStatus,
  sendMediaError,
} from "./media-access.js";
import {
  createReadStream,
  type FileHandle,
  fsRead,
  type IncomingMessage,
  Readable,
  type ServerResponse,
} from "./platform.js";
import {
  CHAT_SCOPE,
  type ClientFrame,
  classifyMediaMimeType,
  isMediaTicketTarget,
  LOCAL_AUTH_CONTEXT,
  type MediaErrorCode,
  type MediaTicketTarget,
  type RemoteAuthContext,
} from "./protocol.js";

const HTTP_MEDIA_READ_CHUNK_BYTES = 64 * 1024;
const MEDIA_CSP_HEADER = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox";
const IMMUTABLE_MEDIA_CACHE_CONTROL = "private, max-age=31536000, immutable";

function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return false;
  }
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (token === "*" || token === etag || token === `W/${etag}`) {
      return true;
    }
  }
  return false;
}

function buildMediaSecurityHeaders(
  extra: Record<string, string | number> = {},
): Record<string, string | number> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": MEDIA_CSP_HEADER,
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    ...extra,
  };
}

function mapMediaErrorCodeToHttpStatus(code: MediaErrorCode): number {
  switch (code) {
    case "FORBIDDEN":
    case "HIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "EVICTED":
      return 410;
    case "INVALID_REQUEST":
      return 400;
    case "RANGE_NOT_SATISFIABLE":
      return 416;
    case "TOO_LARGE":
      return 413;
    case "UNSUPPORTED_MEDIA_TYPE":
      return 415;
    case "TRANSFER_BUSY":
    case "TRANSCODE_UNAVAILABLE":
      return 503;
    case "INTERNAL":
      return 500;
  }
}

type ParsedByteRangeResult =
  | { readonly ok: true; readonly start: number; readonly end: number }
  | { readonly ok: false };

const RANGE_BYTES_PREFIX_RE = /^bytes=(.+)$/i;
const RANGE_EXPLICIT_RE = /^(\d+)-(\d+)$/;
const RANGE_SUFFIX_LENGTH_RE = /^-(\d+)$/;
const RANGE_OPEN_END_RE = /^(\d+)-$/;

/** Parses an RFC 9110 single byte range (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`). */
function parseHttpByteRange(rawHeader: string, totalBytes: number): ParsedByteRangeResult {
  if (totalBytes <= 0) {
    return { ok: false };
  }
  const prefixMatch = RANGE_BYTES_PREFIX_RE.exec(rawHeader.trim());
  if (!prefixMatch?.[1]) {
    return { ok: false };
  }
  const spec = prefixMatch[1].trim();
  if (spec.length === 0 || spec.includes(",")) {
    return { ok: false };
  }
  const explicit = RANGE_EXPLICIT_RE.exec(spec);
  if (explicit) {
    const start = Number(explicit[1]);
    const end = Number(explicit[2]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= totalBytes
    ) {
      return { ok: false };
    }
    return { ok: true, start, end: Math.min(end, totalBytes - 1) };
  }
  const openEnd = RANGE_OPEN_END_RE.exec(spec);
  if (openEnd) {
    const start = Number(openEnd[1]);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
      return { ok: false };
    }
    return { ok: true, start, end: totalBytes - 1 };
  }
  const suffix = RANGE_SUFFIX_LENGTH_RE.exec(spec);
  if (suffix) {
    const suffixLength = Number(suffix[1]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { ok: false };
    }
    return { ok: true, start: Math.max(0, totalBytes - suffixLength), end: totalBytes - 1 };
  }
  return { ok: false };
}

function openReadableForResolvedTarget(
  resolved: MediaResolvedTarget,
  range: { readonly start: number; readonly end: number },
): Readable {
  if (resolved.openReadStream) {
    return resolved.openReadStream(range);
  }
  if (resolved.filePath) {
    return createReadStream(resolved.filePath, { start: range.start, end: range.end });
  }
  if (resolved.openHandle) {
    let handle: FileHandle | null = null;
    let cursor = range.start;
    let reading = false;
    const openHandleFn = resolved.openHandle;
    return new Readable({
      async read() {
        if (reading) {
          return;
        }
        reading = true;
        try {
          if (!handle) {
            handle = await openHandleFn();
          }
          if (cursor > range.end) {
            this.push(null);
            return;
          }
          const toRead = Math.min(HTTP_MEDIA_READ_CHUNK_BYTES, range.end - cursor + 1);
          const buf = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await handle.read(buf, 0, toRead, cursor);
          if (bytesRead === 0) {
            this.push(null);
            return;
          }
          cursor += bytesRead;
          this.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        } finally {
          reading = false;
        }
      },
      destroy(err, cb) {
        const current = handle;
        handle = null;
        if (current) {
          void current.close().then(
            () => cb(err),
            () => cb(err),
          );
        } else {
          cb(err);
        }
      },
    });
  }
  if (resolved.fd !== undefined) {
    const fd = resolved.fd;
    let cursor = range.start;
    let reading = false;
    return new Readable({
      read() {
        if (reading) {
          return;
        }
        if (cursor > range.end) {
          this.push(null);
          return;
        }
        reading = true;
        const toRead = Math.min(HTTP_MEDIA_READ_CHUNK_BYTES, range.end - cursor + 1);
        const buf = Buffer.allocUnsafe(toRead);
        fsRead(fd, buf, 0, toRead, cursor, (err, bytesRead) => {
          reading = false;
          if (err) {
            this.destroy(err);
            return;
          }
          if (bytesRead === 0) {
            this.push(null);
            return;
          }
          cursor += bytesRead;
          this.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        });
      },
    });
  }
  if (resolved.readRange) {
    const readRangeFn = resolved.readRange;
    let cursor = range.start;
    let reading = false;
    return new Readable({
      async read() {
        if (reading) {
          return;
        }
        if (cursor > range.end) {
          this.push(null);
          return;
        }
        reading = true;
        try {
          const toRead = Math.min(HTTP_MEDIA_READ_CHUNK_BYTES, range.end - cursor + 1);
          const slice = await readRangeFn(cursor, toRead);
          if (slice.byteLength === 0) {
            this.push(null);
            return;
          }
          cursor += slice.byteLength;
          this.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        } finally {
          reading = false;
        }
      },
    });
  }
  throw new Error("MediaResolvedTarget has no readable data source");
}

function writeMediaHttpError(
  res: ServerResponse,
  status: number,
  code: MediaErrorCode,
  message: string,
): void {
  if (res.headersSent || res.destroyed) {
    return;
  }
  res.writeHead(status, buildMediaSecurityHeaders({ "Content-Type": "application/json" }));
  res.end(JSON.stringify({ ok: false, code, error: message }));
}

export async function handleMediaIssueTicket(
  gateway: GatewayState,
  client: ClientSubscriptionState,
  frame: Extract<ClientFrame, { t: "media.issueTicket" }>,
): Promise<void> {
  // INV-MED-001: Never issue plaintext HTTP media tickets over an E2EE connection.
  if (client.deliveryTransport === "e2ee") {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "FORBIDDEN",
      "Plaintext HTTP media tickets are forbidden on E2EE connections",
    );
    return;
  }
  if (!isMediaTicketTarget(frame.target)) {
    sendMediaError(gateway, client, frame.requestId, "INVALID_REQUEST", "Invalid media target");
    return;
  }
  if (!gateway.mediaBackend) {
    sendMediaError(
      gateway,
      client,
      frame.requestId,
      "NOT_FOUND",
      "Media backend is not configured",
    );
    return;
  }
  if (
    frame.target.kind === "project_file" &&
    !canReadProjectMedia(gateway, client, frame.target.projectId)
  ) {
    sendMediaError(gateway, client, frame.requestId, "FORBIDDEN", "Project file access denied");
    return;
  }
  const preferMp4 = frame.target.kind !== "diff_blob" ? Boolean(frame.target.preferMp4) : false;
  let resolved: MediaResolveResult;
  try {
    resolved = await gateway.mediaBackend.resolveTarget(client.authContext, frame.target, {
      preferMp4,
    });
  } catch (err) {
    if (gateway.clients.has(client.ws)) {
      sendMediaError(
        gateway,
        client,
        frame.requestId,
        "INTERNAL",
        err instanceof Error ? err.message : "Failed to resolve media target",
      );
    }
    return;
  }
  if (!resolved.ok) {
    if (gateway.clients.has(client.ws)) {
      sendMediaError(gateway, client, frame.requestId, resolved.code, resolved.message);
    }
    return;
  }
  const release = resolved.retain();
  try {
    if (!gateway.clients.has(client.ws) || !isClientStillAuthorized(gateway, client)) {
      return;
    }
    if (await isTargetHidden(gateway, frame.target.kind, resolved.projectId, resolved.threadId)) {
      sendMediaError(gateway, client, frame.requestId, "HIDDEN", "Media target is hidden");
      return;
    }
    if (!classifyMediaMimeType(resolved.mimeType)) {
      sendMediaError(
        gateway,
        client,
        frame.requestId,
        "UNSUPPORTED_MEDIA_TYPE",
        `Unsupported media MIME type: ${resolved.mimeType}`,
      );
      return;
    }
    const principal =
      client.authContext.mode === "local"
        ? ({ kind: "local", bootEpoch: gateway.epoch } as const)
        : ({ kind: "remote", deviceId: client.authContext.deviceId } as const);
    const { token, expiresAt } = gateway.mediaTicketSigner.sign({
      principal,
      target: frame.target,
      sha256: resolved.sha256,
      ...(resolved.fileVersion ? { fileVersion: resolved.fileVersion } : {}),
      threadId: resolved.threadId,
      nowMs: gateway.now.call(gateway.owner),
    });
    const targetId = getMediaTicketTargetId(frame.target);
    const url = `${client.mediaBaseUrl}/media/${encodeURIComponent(targetId)}?ticket=${encodeURIComponent(token)}`;
    gateway.hooks.sendFrame(client.ws, {
      t: "mediaTicket",
      requestId: frame.requestId,
      url,
      expiresAt,
      mimeType: resolved.mimeType,
      byteLength: resolved.byteLength,
      sha256: resolved.sha256,
      transcodeStatus: resolveTranscodeStatus(resolved, preferMp4),
    });
  } finally {
    try {
      release();
    } catch {
      // ignore retainer release error
    }
  }
}

export async function handleMediaHttpRequest(
  gateway: GatewayState,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (gateway.closed) {
    writeMediaHttpError(res, 503, "INTERNAL", "Server is shutting down");
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(
        405,
        buildMediaSecurityHeaders({
          Allow: "GET, HEAD",
          "Content-Type": "application/json",
        }),
      );
      res.end(JSON.stringify({ ok: false, code: "INVALID_REQUEST", error: "Method Not Allowed" }));
    }
    return;
  }
  const rawSegment = url.pathname.slice("/media/".length);
  if (!rawSegment || rawSegment.includes("/")) {
    writeMediaHttpError(res, 400, "INVALID_REQUEST", "Invalid media target path");
    return;
  }
  let targetId: string;
  try {
    targetId = decodeURIComponent(rawSegment);
  } catch {
    writeMediaHttpError(res, 400, "INVALID_REQUEST", "Malformed media target path");
    return;
  }
  if (!targetId || targetId.includes("/")) {
    writeMediaHttpError(res, 400, "INVALID_REQUEST", "Invalid media target id");
    return;
  }

  const ticketToken = url.searchParams.get("ticket");
  if (!ticketToken) {
    writeMediaHttpError(res, 401, "FORBIDDEN", "Missing media ticket");
    return;
  }
  const verified = gateway.mediaTicketSigner.verify(ticketToken, gateway.now.call(gateway.owner));
  if (!verified.ok) {
    writeMediaHttpError(
      res,
      401,
      "FORBIDDEN",
      verified.reason === "expired" ? "Media ticket expired" : "Invalid media ticket",
    );
    return;
  }
  const { claims } = verified;
  if (claims.targetId !== targetId) {
    writeMediaHttpError(res, 403, "FORBIDDEN", "Media ticket target mismatch");
    return;
  }

  let authContext: RemoteAuthContext;
  let remoteDeviceId: string | null = null;
  if (claims.principal.kind === "local") {
    if (claims.principal.bootEpoch !== gateway.epoch) {
      writeMediaHttpError(res, 401, "FORBIDDEN", "Media ticket boot epoch mismatch");
      return;
    }
    const classification = classifyConnection(req);
    if (classification.kind !== "local" || !isAllowedLocalOrigin(req.headers.origin)) {
      writeMediaHttpError(
        res,
        403,
        "FORBIDDEN",
        "Local media tickets require a direct loopback connection without proxy headers",
      );
      return;
    }
    authContext = LOCAL_AUTH_CONTEXT;
  } else {
    const resolvedCtx = resolveActiveRemoteContext(gateway, claims.principal.deviceId);
    if (!resolvedCtx) {
      writeMediaHttpError(res, 401, "FORBIDDEN", "Device token is revoked or expired");
      return;
    }
    authContext = resolvedCtx;
    remoteDeviceId = claims.principal.deviceId;
  }

  if (
    claims.threadId &&
    (await isTargetHidden(
      gateway,
      claims.targetKind,
      gateway.commandQueue.getState().threads[claims.threadId]?.projectId ?? null,
      claims.threadId,
    ))
  ) {
    writeMediaHttpError(res, 403, "HIDDEN", "Target thread or project is hidden");
    return;
  }
  if (!gateway.mediaBackend) {
    writeMediaHttpError(res, 404, "NOT_FOUND", "Media backend is not configured");
    return;
  }

  const target = reconstructMediaTicketTarget(claims);
  let resolved: MediaResolveResult;
  try {
    resolved = await gateway.mediaBackend.resolveTarget(authContext, target, {
      preferMp4: claims.preferMp4,
      ...(claims.fileVersion ? { fileVersion: claims.fileVersion } : {}),
    });
  } catch (err) {
    writeMediaHttpError(
      res,
      500,
      "INTERNAL",
      err instanceof Error ? err.message : "Failed to resolve media target",
    );
    return;
  }
  if (!resolved.ok) {
    writeMediaHttpError(
      res,
      mapMediaErrorCodeToHttpStatus(resolved.code),
      resolved.code,
      resolved.message,
    );
    return;
  }

  const rawRelease = resolved.retain();
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      try {
        rawRelease();
      } catch {
        // ignore retainer release error
      }
    }
  };
  let handedOffToStream = false;

  try {
    if (gateway.closed || req.destroyed || res.destroyed) {
      return;
    }
    if (remoteDeviceId !== null && !resolveActiveRemoteContext(gateway, remoteDeviceId)) {
      writeMediaHttpError(res, 401, "FORBIDDEN", "Device token is revoked or expired");
      return;
    }
    if (resolved.sha256 !== claims.sha256 || resolved.fileVersion !== claims.fileVersion) {
      writeMediaHttpError(res, 403, "FORBIDDEN", "Media digest mismatch");
      return;
    }
    if (await isTargetHidden(gateway, target.kind, resolved.projectId, resolved.threadId)) {
      writeMediaHttpError(res, 403, "HIDDEN", "Target thread or project is hidden");
      return;
    }
    if (!classifyMediaMimeType(resolved.mimeType)) {
      writeMediaHttpError(
        res,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        `Unsupported media MIME type: ${resolved.mimeType}`,
      );
      return;
    }

    const isImmutableCasTarget = target.kind === "artifact" || target.kind === "diff_blob";
    const etag = isImmutableCasTarget ? `"${resolved.sha256}"` : undefined;
    const cacheHeaders: Record<string, string> = isImmutableCasTarget
      ? {
          ETag: etag as string,
          "Cache-Control": IMMUTABLE_MEDIA_CACHE_CONTROL,
        }
      : {};
    if (etag !== undefined && ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
      res.writeHead(304, buildMediaSecurityHeaders(cacheHeaders));
      res.end();
      return;
    }

    const totalBytes = resolved.byteLength;
    const rangeHeader = req.headers.range;
    let statusCode = 200;
    let start = 0;
    let end = totalBytes > 0 ? totalBytes - 1 : -1;

    if (rangeHeader !== undefined) {
      const parsedRange = parseHttpByteRange(rangeHeader, totalBytes);
      if (!parsedRange.ok) {
        res.writeHead(
          416,
          buildMediaSecurityHeaders({
            "Content-Range": `bytes */${totalBytes}`,
            "Accept-Ranges": "bytes",
            "Content-Type": "application/json",
          }),
        );
        res.end(
          JSON.stringify({
            ok: false,
            code: "RANGE_NOT_SATISFIABLE",
            error: "Range Not Satisfiable",
          }),
        );
        return;
      }
      statusCode = 206;
      start = parsedRange.start;
      end = parsedRange.end;
    }

    const contentLength = totalBytes === 0 ? 0 : end - start + 1;
    const headers = buildMediaSecurityHeaders({
      ...cacheHeaders,
      "Content-Type": resolved.mimeType,
      "Accept-Ranges": "bytes",
      "Content-Length": contentLength,
      ...(statusCode === 206 ? { "Content-Range": `bytes ${start}-${end}/${totalBytes}` } : {}),
    });

    if (req.method === "HEAD" || totalBytes === 0) {
      res.writeHead(statusCode, headers);
      res.end();
      return;
    }

    const readStream = openReadableForResolvedTarget(resolved, { start, end });
    res.writeHead(statusCode, headers);
    trackAndPipeMediaStream(gateway, {
      targetKind: target.kind,
      req,
      res,
      readStream,
      deviceId: remoteDeviceId,
      projectId: resolved.projectId,
      threadId: resolved.threadId,
      release: releaseOnce,
    });
    handedOffToStream = true;
  } finally {
    if (!handedOffToStream) {
      releaseOnce();
    }
  }
}

function trackAndPipeMediaStream(
  gateway: GatewayState,
  input: {
    readonly targetKind: MediaTicketTarget["kind"];
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly readStream: Readable;
    readonly deviceId: string | null;
    readonly projectId: string | null;
    readonly threadId: string;
    readonly release: () => void;
  },
): void {
  const projectKey = input.projectId ?? CHAT_SCOPE;
  const addToIndex = <K>(
    map: Map<K, Set<ActiveHttpMediaStream>>,
    key: K,
    stream: ActiveHttpMediaStream,
  ) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(stream);
  };
  const removeFromIndex = <K>(
    map: Map<K, Set<ActiveHttpMediaStream>>,
    key: K,
    stream: ActiveHttpMediaStream,
  ) => {
    const set = map.get(key);
    if (set) {
      set.delete(stream);
      if (set.size === 0) {
        map.delete(key);
      }
    }
  };

  const cleanupCommon = () => {
    if (stream.idleTimer !== null) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    gateway.activeMediaStreams.delete(stream);
    if (stream.deviceId !== null) {
      removeFromIndex(gateway.mediaStreamsByDeviceId, stream.deviceId, stream);
    }
    removeFromIndex(gateway.mediaStreamsByProjectId, projectKey, stream);
    removeFromIndex(gateway.mediaStreamsByThreadId, stream.threadId, stream);
    stream.release();
  };

  const stream: ActiveHttpMediaStream = {
    targetKind: input.targetKind,
    req: input.req,
    res: input.res,
    deviceId: input.deviceId,
    projectId: input.projectId,
    threadId: input.threadId,
    readStream: input.readStream,
    release: input.release,
    idleTimer: null,
    destroyed: false,
    destroy: () => {
      if (stream.destroyed) {
        return;
      }
      stream.destroyed = true;
      cleanupCommon();
      if (!input.readStream.destroyed) {
        input.readStream.destroy();
      }
      if (!input.res.destroyed) {
        input.res.destroy();
      }
    },
  };

  const resetIdleTimer = () => {
    if (stream.destroyed || gateway.mediaStreamIdleTimeoutMs <= 0) {
      return;
    }
    if (stream.idleTimer !== null) {
      clearTimeout(stream.idleTimer);
    }
    stream.idleTimer = setTimeout(() => {
      stream.destroy("idle_timeout");
    }, gateway.mediaStreamIdleTimeoutMs);
    stream.idleTimer.unref();
  };

  gateway.activeMediaStreams.add(stream);
  if (input.deviceId !== null) {
    addToIndex(gateway.mediaStreamsByDeviceId, input.deviceId, stream);
  }
  addToIndex(gateway.mediaStreamsByProjectId, projectKey, stream);
  addToIndex(gateway.mediaStreamsByThreadId, input.threadId, stream);
  resetIdleTimer();

  const onFinished = () => {
    if (stream.destroyed) {
      return;
    }
    stream.destroyed = true;
    cleanupCommon();
    if (!input.readStream.destroyed) {
      input.readStream.destroy();
    }
  };

  input.readStream.on("data", resetIdleTimer);
  input.res.on("drain", resetIdleTimer);
  input.res.once("finish", onFinished);
  input.res.once("close", onFinished);
  input.req.once("close", () => {
    if (!input.res.writableFinished) {
      stream.destroy("client_aborted");
    }
  });
  input.readStream.once("error", () => {
    stream.destroy("read_error");
  });
  input.res.once("error", () => {
    stream.destroy("response_error");
  });

  input.readStream.pipe(input.res);
}
