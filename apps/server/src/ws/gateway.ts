import { randomUUID } from "node:crypto";
import { createReadStream, constants as fsConstants, read as fsRead } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  ALL_ENGINE_IDS,
  ALL_ROUTING_SLOTS,
  authorizeDecisionResolution,
  authorizePermissionResolution,
  CHAT_SCOPE,
  type ClientCommandPayload,
  type ClientFrame,
  type CommandCatalog,
  type CompanionTransportStatus,
  canAccessLocalSpaceAvatars,
  classifyMediaMimeType,
  type DaemonStatusSnapshot,
  DEFAULT_TIMELINE_PAGE_LIMIT,
  type Decision,
  type DeliveryTransport,
  type EngineAuthResult,
  type EngineId,
  type EngineLoginView,
  type EngineUsageSnapshot,
  type ExecutionPlan,
  type FilePreviewResult,
  GLOBAL_SCOPE,
  type IntegrationTrain,
  type IssuedDeviceToken,
  isClientFrameAllowedForAuthContext,
  isElicitationAction,
  isEngineAuthAction,
  isFilePreviewAction,
  isHidden,
  isMcpProfileName,
  isMediaTicketTarget,
  isPermissionMode,
  isPrivilegedRequestFrame,
  isReservedScope,
  isSurfaceId,
  isSurfaceSubmission,
  isSurfaceValues,
  isSystemClientCommand,
  LOCAL_AUTH_CONTEXT,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MAX_INHERITED_MCP_SERVERS,
  MAX_INITIAL_REPOSITORIES,
  MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE,
  MEDIA_TICKET_TTL_MS,
  type MediaArtifact,
  type MediaDeliveryMode,
  type MediaErrorCode,
  type MediaTicketTarget,
  type MobilePairingTicketQrPayload,
  type ModelCatalog,
  type PairedDeviceRecord,
  type PrivilegedRequestFrame,
  type PrivilegedResult,
  type PrivilegedSessionView,
  type Project,
  type ProjectionOp,
  parseSlotRouteOverrideInput,
  projectFolderLocksForClient,
  projectRootConflict,
  REMOTE_COMMAND_ACCESS,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RemoteAuthContext,
  type RemoteScope,
  type ReviewGuideRequest,
  type SafeModeState,
  type ServerFrame,
  type SystemClientCommandPayload,
  type SystemEvent,
  type TailscaleStatus,
  type ThreadDiffPayload,
  type VerificationRun,
  type VerificationSandboxMode,
  type WorkspaceProjectionSnapshot,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { WebSocket, WebSocketServer } from "ws";
import type { AttachmentStore } from "../attachments.js";
import type { MainDb } from "../db/main-db.js";
import { runWithConcurrency } from "../git/checkpoint.js";
import { assertSafeSegment, resolveProjectFolderOrRepository } from "../git/worktree.js";
import { summarizeRecentRoutingOutcomes } from "../orchestrator/routing-recommendations.js";
import { OrchestratorError, type OrchestratorState } from "../orchestrator/state-machine.js";
import {
  DEFAULT_WS_FRAGMENT_BYTES,
  type PacedProgressSocket,
  PacedWebSocketSender,
} from "../remote/paced-ws-sender.js";
import type { ReviewGuideService } from "../review-guide/service.js";
import {
  type CommandQueue,
  CommandQueueError,
  type ExecutedCommandResult,
} from "../runtime/command-queue.js";
import type { EngineLoginService } from "../runtime/engine-login.js";
import type { PrivilegedCommandService } from "../runtime/privileged-command.js";
import type { FolderTurnLocks } from "../runtime/session-manager.js";
import { AvatarStore } from "../space/avatar-store.js";
import { readArtifact, scanCatalog, verificationRoot } from "../verification/catalog.js";
import {
  instructionRepositories,
  scanProjectInstructions,
} from "../verification/repo-instructions.js";
import {
  ArenaPreviewSession,
  buildInlineArenaPreviews,
  previewCandidates,
} from "./arena-preview.js";
import { readDirectFilePreview } from "./direct-file-preview.js";
import { generateEphemeralLocalWsToken, isValidLocalWsToken } from "./local-token.js";
import {
  getMediaTicketTargetId,
  isMediaTargetHidden,
  type MediaGatewayBackend,
  type MediaResolvedTarget,
  type MediaResolveResult,
  MediaTicketSigner,
  reconstructMediaTicketTarget,
} from "./media-ticket.js";
import {
  pickNativeDirectories as defaultPickNativeDirectories,
  type NativeDirectoryPicker,
} from "./native-directory-picker.js";
import {
  authenticateConnection,
  classifyConnection,
  isAllowedLocalOrigin,
  type RemoteAuthenticator,
  WS_CLOSE_DEVICE_TOKEN_REVOKED,
  WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
  WS_CLOSE_REMOTE_AUTH_REQUIRED,
  WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
} from "./remote-auth.js";

import { isAllowedSharedFilePath, SharedFileStore } from "./shared-file-store.js";

const DEFAULT_FLUSH_INTERVAL_MS = 16;
const DEFAULT_HIGH_WATER_MARK_BYTES = 64 * 1024;
const DEFAULT_MAX_SOCKET_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_STALL_GRACE_MS = 15_000;
const DEFAULT_EXTREME_BUFFERED_MULTIPLIER = 8;
const DEFAULT_AUTH_SWEEP_INTERVAL_MS = 15_000;
const DEFAULT_REMOTE_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_MEDIA_STREAM_IDLE_TIMEOUT_MS = 60_000;
const MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT = 4;
const MAX_IN_FLIGHT_HTML_READS_PER_CLIENT = 8;
const MAX_IN_FLIGHT_MEDIA_READS_PER_CLIENT = 4;
const E2EE_MEDIA_BACKPRESSURE_WATERMARK_BYTES = MAX_E2EE_MEDIA_CHUNK_BYTES;
const HTTP_MEDIA_READ_CHUNK_BYTES = 64 * 1024;
const MEDIA_CSP_HEADER = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox";
const IMMUTABLE_MEDIA_CACHE_CONTROL = "private, max-age=31536000, immutable";
const MAX_DELTA_REPLAY_BATCH = 200;
const MAX_DELTA_HISTORY_PROJECTS = 12;
const MAX_COMPLETED_MESSAGES = 10_000;
const DEVICE_CONTEXT_CACHE_TTL_MS = 5_000;
const MAX_DEVICE_CONTEXT_CACHE_ENTRIES = 256;
const VALID_ENGINE_IDS: ReadonlySet<unknown> = new Set(ALL_ENGINE_IDS);
const VALID_ROUTING_SLOTS: ReadonlySet<unknown> = new Set(ALL_ROUTING_SLOTS);
const VALID_PROOF_MODES: ReadonlySet<unknown> = new Set(["standard", "red_green"]);
const VALID_NETWORK_MODES: ReadonlySet<unknown> = new Set(["none", "loopback", "full"]);

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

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

function firstHeaderToken(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") {
    return null;
  }
  const first = value.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

function resolveTranscodeStatus(
  resolved: MediaResolvedTarget,
  preferMp4: boolean,
): "native" | "transcoded" | "transcode_unavailable" {
  if (resolved.transcodeStatus !== undefined) {
    return resolved.transcodeStatus;
  }
  if (resolved.transcoded === true) {
    return "transcoded";
  }
  if (resolved.transcoded === false && preferMp4 && resolved.mimeType === "video/webm") {
    return "transcode_unavailable";
  }
  return "native";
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

function readFromFd(fd: number, offset: number, length: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    const step = () => {
      if (totalRead >= length) {
        resolvePromise(buf);
        return;
      }
      fsRead(fd, buf, totalRead, length - totalRead, offset + totalRead, (err, bytesRead) => {
        if (err) {
          reject(err);
          return;
        }
        if (bytesRead === 0) {
          reject(new Error("Unexpected EOF while reading media fd"));
          return;
        }
        totalRead += bytesRead;
        step();
      });
    };
    step();
  });
}

function readFromStreamExact(stream: Readable, expectedLength: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      chunks.push(buf);
    });
    stream.once("error", reject);
    stream.once("end", () => {
      if (total !== expectedLength) {
        reject(new Error(`Expected ${expectedLength} bytes from media stream, got ${total}`));
        return;
      }
      resolvePromise(Buffer.concat(chunks, total));
    });
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateClientCommandPayloadFields(payload: ClientCommandPayload): void {
  if (!Object.hasOwn(REMOTE_COMMAND_ACCESS, payload.type)) {
    throw new CommandQueueError(
      "UNSUPPORTED_COMMAND",
      `Unsupported command "${String(payload.type)}". Restart the AnyProjects daemon to finish updating.`,
    );
  }
  switch (payload.type) {
    case "RecordBackgroundTurnFeedback":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.turnId)
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid feedback target");
      break;
    case "SendPrompt":
      if (payload.surfaceSubmission === undefined) break;
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.userMessageId) ||
        typeof payload.text !== "string" ||
        (payload.turnId !== undefined && !isNonEmptyString(payload.turnId)) ||
        !isSurfaceSubmission(payload.surfaceSubmission) ||
        payload.attachments !== undefined
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid SendPrompt command");
      break;
    case "GenerateReviewGuide":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        !isNonEmptyString(payload.repoId) ||
        !isNonEmptyString(payload.prUrl) ||
        (payload.locale !== "ja" && payload.locale !== "en") ||
        (payload.model !== undefined &&
          (!isNonEmptyString(payload.model) || payload.model.length > 256))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid review guide command");
      break;
    case "SetFolderSharedWrite":
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.repoId) ||
        typeof payload.sharedWrite !== "boolean"
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid folder settings");
      break;
    case "AttachRepository":
      if (
        !isNonEmptyString(payload.rootPath) ||
        (payload.kind !== undefined && payload.kind !== "git" && payload.kind !== "folder")
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid folder path or kind");
      break;
    case "ReviewContextCuration":
    case "RevertContextCuration":
      if (
        !isNonEmptyString(payload.projectId) ||
        (payload.type === "ReviewContextCuration"
          ? !isNonEmptyString(payload.proposalId) ||
            !["accept", "reject"].includes(payload.decision)
          : !isNonEmptyString(payload.curationId))
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid curation command");
      break;
    case "TrashPastArenas": {
      if (!isNonEmptyString(payload.projectId))
        throw new CommandQueueError("INVALID_COMMAND", "TrashPastArenas requires projectId");
      const ids = payload.arenaGroupIds;
      if (ids !== undefined && (!Array.isArray(ids) || !ids.every(isNonEmptyString)))
        throw new CommandQueueError("INVALID_STATE", "Invalid comparison IDs.");
      break;
    }
    case "TrashArchivedWorkers": {
      if (!isNonEmptyString(payload.projectId))
        throw new CommandQueueError("INVALID_COMMAND", "TrashArchivedWorkers requires projectId");
      const ids = payload.workerThreadIds;
      if (ids !== undefined && (!Array.isArray(ids) || !ids.every(isNonEmptyString)))
        throw new CommandQueueError("INVALID_STATE", "Invalid worker IDs.");
      break;
    }
    case "ManageLibraryItem": {
      const { projectId, target, action, expectedVersion } = payload;
      if (
        !isNonEmptyString(projectId) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0 ||
        !(
          target?.kind === "project" ||
          (target?.kind === "arena" && isNonEmptyString(target.arenaGroupId)) ||
          ((target?.kind === "worker" || target?.kind === "chat") &&
            isNonEmptyString(target.threadId))
        ) ||
        !(
          action?.kind === "archive" ||
          action?.kind === "restore" ||
          action?.kind === "delete" ||
          (action?.kind === "rename" && typeof action.name === "string") ||
          (action?.kind === "trash" &&
            (action.chats === undefined || action.chats === "keep" || action.chats === "trash"))
        )
      )
        throw new CommandQueueError("INVALID_COMMAND", "Invalid library item command");
      break;
    }
    case "RunIntegrationTrain": {
      if (!isNonEmptyString(payload.projectId)) {
        throw new CommandQueueError("INVALID_COMMAND", "RunIntegrationTrain requires projectId");
      }
      if (
        !Array.isArray(payload.threadIds) ||
        payload.threadIds.length === 0 ||
        !payload.threadIds.every((id) => isNonEmptyString(id))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunIntegrationTrain requires a non-empty threadIds string array",
        );
      }
      if (
        payload.repoId !== undefined &&
        payload.repoId !== null &&
        !isNonEmptyString(payload.repoId)
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "RunIntegrationTrain repoId must be valid");
      }
      if (
        payload.planId !== undefined &&
        payload.planId !== null &&
        !isNonEmptyString(payload.planId)
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "RunIntegrationTrain planId must be valid");
      }
      if (
        payload.targetNodeId !== undefined &&
        payload.targetNodeId !== null &&
        !isNonEmptyString(payload.targetNodeId)
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunIntegrationTrain targetNodeId must be valid",
        );
      }
      if (
        payload.baseTarget !== undefined &&
        payload.baseTarget !== "local" &&
        payload.baseTarget !== "remote"
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunIntegrationTrain baseTarget must be local or remote",
        );
      }
      break;
    }

    case "RunWorkspaceVerification": {
      if (!isNonEmptyString(payload.projectId) || !isNonEmptyString(payload.threadId)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunWorkspaceVerification requires projectId and threadId",
        );
      }
      if (!Array.isArray(payload.commands) || payload.commands.length === 0) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunWorkspaceVerification requires a non-empty commands array",
        );
      }
      for (const cmd of payload.commands) {
        if (
          !cmd ||
          typeof cmd !== "object" ||
          !isNonEmptyString(cmd.id) ||
          !isNonEmptyString(cmd.label) ||
          !isNonEmptyString(cmd.executable) ||
          !Array.isArray(cmd.args) ||
          !cmd.args.every((arg: unknown) => typeof arg === "string") ||
          (cmd.networkMode !== undefined && !VALID_NETWORK_MODES.has(cmd.networkMode))
        ) {
          throw new CommandQueueError(
            "INVALID_COMMAND",
            "RunWorkspaceVerification contains an invalid VerificationCommandSpec",
          );
        }
      }
      break;
    }

    case "RunVerification": {
      if (payload.proofMode !== undefined && !VALID_PROOF_MODES.has(payload.proofMode)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          `Invalid proofMode "${String(payload.proofMode)}"`,
        );
      }
      if (
        payload.reproCommandIds !== undefined &&
        (!Array.isArray(payload.reproCommandIds) ||
          !payload.reproCommandIds.every((id) => isNonEmptyString(id)))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "RunVerification reproCommandIds must be an array of non-empty strings",
        );
      }
      break;
    }

    case "UpdateThreadPermissionMode": {
      if (
        !isNonEmptyString(payload.projectId) ||
        !isNonEmptyString(payload.threadId) ||
        (payload.permissionMode !== null && !isPermissionMode(payload.permissionMode))
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid thread permission mode update");
      }
      break;
    }

    case "ArchiveWorkers": {
      if (
        !isNonEmptyString(payload.projectId) ||
        !Array.isArray(payload.threadIds) ||
        payload.threadIds.length === 0 ||
        !payload.threadIds.every((id) => isNonEmptyString(id))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ArchiveWorkers requires a non-empty array of worker thread IDs",
        );
      }
      break;
    }

    case "UpdateProjectSettings": {
      if (payload.permissionMode !== undefined && !isPermissionMode(payload.permissionMode)) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid project permission mode");
      }
      if (payload.slotProfileOverrides !== undefined) {
        if (
          typeof payload.slotProfileOverrides !== "object" ||
          payload.slotProfileOverrides === null ||
          Array.isArray(payload.slotProfileOverrides)
        ) {
          throw new CommandQueueError(
            "INVALID_COMMAND",
            "UpdateProjectSettings slotProfileOverrides must be a plain object",
          );
        }
        for (const [slot, profileId] of Object.entries(payload.slotProfileOverrides)) {
          if (!VALID_ROUTING_SLOTS.has(slot)) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid routing slot "${slot}" in slotProfileOverrides`,
            );
          }
          if (profileId !== null && profileId !== undefined && !isNonEmptyString(profileId)) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid profileId for slot "${slot}" in slotProfileOverrides`,
            );
          }
        }
      }
      if (payload.slotRouteOverrides !== undefined) {
        const overrides: unknown = payload.slotRouteOverrides;
        if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
          throw new CommandQueueError(
            "INVALID_COMMAND",
            "UpdateProjectSettings slotRouteOverrides must be a plain object",
          );
        }
        for (const [slot, override] of Object.entries(overrides)) {
          if (!VALID_ROUTING_SLOTS.has(slot)) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid routing slot "${slot}" in slotRouteOverrides`,
            );
          }
          if (override === null) continue;
          const parsed = parseSlotRouteOverrideInput(override);
          if (!parsed.ok) {
            throw new CommandQueueError(
              "INVALID_COMMAND",
              `Invalid slotRouteOverrides for slot "${slot}": ${parsed.error}`,
            );
          }
        }
      }
      break;
    }

    case "ResolveElicitation": {
      if (!isNonEmptyString(payload.projectId) || !isNonEmptyString(payload.elicitationId)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ResolveElicitation requires projectId and elicitationId",
        );
      }
      if (!isElicitationAction(payload.action)) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ResolveElicitation action must be accept, decline, or cancel",
        );
      }
      if (
        payload.content !== undefined &&
        (typeof payload.content !== "object" ||
          payload.content === null ||
          Array.isArray(payload.content))
      ) {
        throw new CommandQueueError(
          "INVALID_COMMAND",
          "ResolveElicitation content must be a plain object when provided",
        );
      }
      break;
    }

    default:
      break;
  }
}

interface CachedDbSnapshot {
  readonly seq: number;
  readonly state: WorkspaceProjectionSnapshot;
  readonly streamingLengths: readonly (readonly [string, number])[];
}

interface SnapshotBroadcastCache {
  spaceCatalog?: string;
  liveTextMap?: ReadonlyMap<string, string>;
  extras?: SnapshotExtras;
  readonly dbSnapshots: Map<string, CachedDbSnapshot>;
  readonly compactDbSnapshots?: Map<string, CachedDbSnapshot>;
  readonly localDirectFrames: Map<string, string>;
  localRedirectedFrames?: Map<string, Map<string, string>>;
  readonly compactLocalDirectFrames?: Map<string, string>;
  compactLocalRedirectedFrames?: Map<string, Map<string, string>>;
}

interface LiveStreamEntry {
  readonly messageId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  chunks: string[];
  chunkEnds: number[];
  totalLen: number;
  materialized: string | null;
  completed: boolean;
}

function appendLiveChunk(entry: LiveStreamEntry, chunk: string): void {
  entry.totalLen += chunk.length;
  entry.chunks.push(chunk);
  entry.chunkEnds.push(entry.totalLen);
  entry.materialized = null;
}

function getLiveEntryText(entry: LiveStreamEntry): string {
  if (entry.materialized !== null) {
    return entry.materialized;
  }
  if (entry.chunks.length === 0) {
    entry.materialized = "";
    return "";
  }
  if (entry.chunks.length === 1) {
    const only = entry.chunks[0] ?? "";
    entry.materialized = only;
    return only;
  }
  const text = entry.chunks.join("");
  entry.chunks = [text];
  entry.chunkEnds = [text.length];
  entry.materialized = text;
  return text;
}

function findChunkIndex(chunkEnds: readonly number[], offset: number): number {
  let lo = 0;
  let hi = chunkEnds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((chunkEnds[mid] ?? 0) <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function charCodeAtLiveEntry(entry: LiveStreamEntry, index: number): number {
  if (entry.materialized !== null) {
    return entry.materialized.charCodeAt(index);
  }
  const lastIdx = entry.chunks.length - 1;
  if (lastIdx >= 0) {
    const prevEnd = lastIdx > 0 ? (entry.chunkEnds[lastIdx - 1] ?? 0) : 0;
    if (index >= prevEnd) {
      return (entry.chunks[lastIdx] ?? "").charCodeAt(index - prevEnd);
    }
  }
  const idx = findChunkIndex(entry.chunkEnds, index);
  const chunkStart = idx > 0 ? (entry.chunkEnds[idx - 1] ?? 0) : 0;
  return (entry.chunks[idx] ?? "").charCodeAt(index - chunkStart);
}

function clampUtf16LiveEntryEnd(entry: LiveStreamEntry, start: number, desiredEnd: number): number {
  const clamped = Math.min(desiredEnd, entry.totalLen);
  if (clamped <= start || clamped >= entry.totalLen) {
    return clamped;
  }
  const lastCodeUnit = charCodeAtLiveEntry(entry, clamped - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    if (clamped - 1 <= start) {
      return Math.min(clamped + 1, entry.totalLen);
    }
    return clamped - 1;
  }
  return clamped;
}

function sliceLiveEntry(entry: LiveStreamEntry, start: number, end: number): string {
  if (end <= start) {
    return "";
  }
  if (entry.materialized !== null) {
    return entry.materialized.slice(start, end);
  }
  const startIdx = findChunkIndex(entry.chunkEnds, start);
  const startChunkOffset = startIdx > 0 ? (entry.chunkEnds[startIdx - 1] ?? 0) : 0;
  const firstChunk = entry.chunks[startIdx] ?? "";
  const firstChunkEnd = entry.chunkEnds[startIdx] ?? 0;
  if (end <= firstChunkEnd) {
    return start === startChunkOffset && end === firstChunkEnd
      ? firstChunk
      : firstChunk.slice(start - startChunkOffset, end - startChunkOffset);
  }
  const parts: string[] = [
    start === startChunkOffset ? firstChunk : firstChunk.slice(start - startChunkOffset),
  ];
  for (let i = startIdx + 1; i < entry.chunks.length; i += 1) {
    const chunk = entry.chunks[i] ?? "";
    const chunkEnd = entry.chunkEnds[i] ?? 0;
    if (chunkEnd < end) {
      parts.push(chunk);
    } else {
      const chunkStart = entry.chunkEnds[i - 1] ?? 0;
      parts.push(end === chunkEnd ? chunk : chunk.slice(0, end - chunkStart));
      break;
    }
  }
  return parts.join("");
}

interface OpenE2eeMediaTransfer {
  readonly targetKind: MediaTicketTarget["kind"];
  readonly transferId: string;
  readonly client: ClientSubscriptionState;
  readonly artifactId: string;
  readonly resolved: MediaResolvedTarget;
  readonly projectId: string | null;
  readonly threadId: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly release: () => void;
  handle: FileHandle | null;
  handlePromise: Promise<FileHandle> | null;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  released: boolean;
}

interface InFlightE2eeMediaRead {
  readonly requestId: string;
  readonly transferId: string;
  readonly offset: number;
  readonly length: number;
  deferred: boolean;
  executing: boolean;
  cancelled: boolean;
}

interface ActiveHttpMediaStream {
  readonly targetKind: MediaTicketTarget["kind"];
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly deviceId: string | null;
  readonly projectId: string | null;
  readonly threadId: string;
  readonly readStream: Readable;
  readonly release: () => void;
  readonly destroy: (reason?: string) => void;
  idleTimer: ReturnType<typeof setTimeout> | null;
  destroyed: boolean;
}

interface ClientSubscriptionState {
  pendingSpaceCatalog?: boolean;
  readonly ws: WebSocket;
  readonly authContext: RemoteAuthContext;
  readonly deliveryTransport: DeliveryTransport;
  readonly mediaBaseUrl: string;
  readonly mediaTransfers: Map<string, OpenE2eeMediaTransfer>;
  pendingMediaOpens: number;
  pendingFilePreviews: number;
  pendingHtmlReads: number;
  scanningInstructions: boolean;
  readonly inFlightMediaReads: Set<InFlightE2eeMediaRead>;
  foreground: boolean;
  alive: boolean;
  preview: ArenaPreviewSession | null;
  subscribed: boolean;
  excludeArchivedHistory: boolean;
  projectId: string;
  liveThreads: Set<string>;
  sentOff: Map<string, number>;
  lastSentSeq: number;
  readonly pacedSender: PacedWebSocketSender | null;
  backpressureOverSince: number | null;
  backpressureMinBufferedBytes: number;
  backpressureLastFlushedBytes: number;
  heartbeatLastFlushedBytes: number;
}

interface DeltaHistoryEntry {
  readonly projectId: string;
  readonly prevSeq: number;
  readonly seq: number;
  readonly ops: readonly ProjectionOp[];
}

export type ThreadDiffHandler = (threadId: string) => Promise<ThreadDiffPayload>;

export type CreatePullRequestHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
  decisionResolution?: {
    readonly decisionId: string;
    readonly optionId: string;
    readonly responseNote?: string | null;
    readonly recordToDecisionsDoc?: boolean;
  },
) => Promise<ExecutedCommandResult>;

export type CoordinatorPromptHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "SendPrompt" }>,
) => Promise<ExecutedCommandResult>;

export type StartArenaHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
) => Promise<ExecutedCommandResult>;

export type AdoptArenaWinnerHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
) => Promise<ExecutedCommandResult>;

export type DiscardArenaHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
) => Promise<ExecutedCommandResult>;

export type UpdateRepositoryVerificationSpecHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "UpdateRepositoryVerificationSpec" }>,
) => Promise<ExecutedCommandResult>;

export type RunVerificationHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "RunVerification" }>,
) => Promise<ExecutedCommandResult>;

export type AdoptWorktreeDecisionHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
) => Promise<ExecutedCommandResult>;

export type SyncAndRepairDecisionHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
) => Promise<ExecutedCommandResult>;

interface MainDbPhase7Reader {
  getDecision?(decisionId: string): Decision | null | undefined;
  listDecisions?(projectId?: string | null): readonly Decision[];
  getVerificationRun?(runId: string): VerificationRun | null | undefined;
  listVerificationRuns?(
    filter?: string | { readonly projectId?: string },
  ): readonly VerificationRun[];
  getExecutionPlan?(planId: string): ExecutionPlan | null | undefined;
  listExecutionPlans?(projectId?: string): readonly ExecutionPlan[];
  getIntegrationTrain?(trainId: string): IntegrationTrain | null | undefined;
  listIntegrationTrains?(projectId?: string): readonly IntegrationTrain[];
  getWorkspaceVerificationRun?(runId: string): WorkspaceVerificationRun | null | undefined;
  listWorkspaceVerificationRuns?(projectId?: string): readonly WorkspaceVerificationRun[];
}

interface OrchestratorPhase7State {
  readonly decisions?: Readonly<Record<string, Decision>>;
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>>;
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>>;
  readonly integrationTrains?: Readonly<Record<string, IntegrationTrain>>;
  readonly workspaceVerificationRuns?: Readonly<Record<string, WorkspaceVerificationRun>>;
}

/** Outcome of a daemon-wide (system) command handled outside the orchestrator. */
export interface SystemCommandOutcome {
  /** Present for `IssueDeviceToken`: delivered ONLY to the issuing client before its ack. */
  readonly issued?: IssuedDeviceToken;
  /** Present for `IssueMobilePairingTicket`: delivered ONLY to the issuing client before its ack. */
  readonly pairingTicket?: MobilePairingTicketQrPayload;
}

export type SystemCommandHandler = (
  commandId: string,
  payload: SystemClientCommandPayload,
  authContext: RemoteAuthContext,
) => Promise<SystemCommandOutcome>;

export type SubscriptionPollHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "TriggerSubscriptionPoll" }>,
) => Promise<void>;

export type ResolveElicitationHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveElicitation" }>,
  authContext: RemoteAuthContext,
) => Promise<ExecutedCommandResult>;

/** Throws (e.g. `CommandQueueError("daemon_draining")`) to reject a client command up front. */
export type CommandAdmissionGuard = (payload: ClientCommandPayload) => void;

/** Daemon-wide snapshot extras merged into every `WorkspaceProjectionSnapshot`. */
export interface SnapshotExtras {
  readonly pairedDevices?: Readonly<Record<string, PairedDeviceRecord>>;
  readonly tailscaleStatus?: TailscaleStatus | null;
  readonly companionStatus?: CompanionTransportStatus | null;
  readonly daemonStatus?: DaemonStatusSnapshot | null;
  readonly liveManifestSha256ByThread?: Readonly<Record<string, string>>;
}

export type SnapshotExtrasProvider = () => SnapshotExtras;

export interface WsGatewayOptions {
  readonly antigravityMcp?: import("../runtime/antigravity-mcp-profile.js").AntigravityMcpProfileService;
  readonly reviewGuides?: ReviewGuideService;
  readonly dataDir?: string;
  readonly getModelCatalog?: (
    engine: EngineId,
    threadId?: string,
    forceRefresh?: boolean,
  ) => Promise<ModelCatalog>;
  readonly getCommandCatalog?: (
    engine: EngineId,
    projectId: string,
    threadId?: string,
  ) => Promise<CommandCatalog>;
  readonly getEngineUsageSnapshot?: () => EngineUsageSnapshot;
  readonly refreshEngineUsage?: (options: {
    readonly refresh: boolean;
    readonly force?: boolean;
    readonly engine?: EngineId;
    readonly allowSubprocessProbe: boolean;
  }) => Promise<EngineUsageSnapshot>;
  readonly epoch: string;
  readonly mainDb: MainDb;
  readonly commandQueue: CommandQueue;
  readonly host?: string;
  readonly port?: number;
  readonly safeMode?: SafeModeState;
  /** Pull-flush cadence in ms for ephemeral stream frames (default: 16ms). */
  readonly streamFlushIntervalMs?: number;
  /** Backpressure threshold on ws.bufferedAmount for pull-conflation (default: 64KB). */
  readonly bufferedAmountHighWaterMark?: number;
  /** Soft stall threshold on ws.bufferedAmount before tracking sustained drain stall (default: 8MB). */
  readonly maxSocketBufferedBytes?: number;
  /** Grace window in ms a socket may remain above maxSocketBufferedBytes without draining (default: 15_000ms). */
  readonly backpressureStallGraceMs?: number;
  /** Hard OOM fuse on ws.bufferedAmount closing immediately regardless of grace window (default: 8x maxSocketBufferedBytes = 64MB). */
  readonly extremeSocketBufferedBytes?: number;
  /** Optional max UTF-16 code units per stream frame (used to test I4 surrogate boundary safety). */
  readonly maxStreamChunkChars?: number;
  /** Optional handler serving `{ t: "requestDiff" }` frames via `GitWorktreeService.extractDiff`. */
  readonly getThreadDiff?: ThreadDiffHandler;
  /** Optional handler serving `CreatePullRequest` commands via `GitHubPrService`. */
  readonly createPullRequest?: CreatePullRequestHandler;
  /** Optional handler routing Coordinator user `SendPrompt` through `InboxScheduler`. */
  readonly coordinatorPrompt?: CoordinatorPromptHandler;
  /** Optional handler resolving shared `baseCommit` + launching Arena via `SessionManager`. */
  readonly startArena?: StartArenaHandler;
  /** Optional handler adopting an Arena winner branch/PR and cleaning up losers via `SessionManager`. */
  readonly adoptArenaWinner?: AdoptArenaWinnerHandler;
  /** Optional handler discarding an Arena with mutual exclusion against active adoption. */
  readonly discardArena?: DiscardArenaHandler;
  /** Phase 5: validates remote device tokens. `null`/omitted = every remote connection is rejected. */
  readonly remoteAuthenticator?: RemoteAuthenticator | null;
  /** Phase 7: local loopback WS token (`apl_...`). Defaults to an ephemeral token so auth is always active. */
  readonly localWsToken?: string;
  /** Optional handler routing `UpdateRepositoryVerificationSpec` commands. */
  readonly updateRepositoryVerificationSpec?: UpdateRepositoryVerificationSpecHandler;
  /** Optional handler routing `RunVerification` commands (e.g. capturing manual checkpoints first). */
  readonly runVerification?: RunVerificationHandler;
  /** Optional handler routing `adopt` Decision `merge_local` resolutions through worktree adoption. */
  readonly adoptWorktree?: AdoptWorktreeDecisionHandler;
  /** Optional handler running `prepareWorktreeBaseMerge` before `sync_and_repair` resolution. */
  readonly syncAndRepairDecision?: SyncAndRepairDecisionHandler;
  /** Optional handler creating an integrated PR for an `IntegrationTrain` adopt decision. */
  readonly createIntegrationTrainPullRequest?: AdoptWorktreeDecisionHandler;
  /** Optional handler creating linked PRs across repositories for a cross-repo `ExecutionPlan`. */
  readonly createLinkedPullRequests?: AdoptWorktreeDecisionHandler;
  /** Optional handler validating, redacting, and flushing structured ACP form elicitation responses. */
  readonly resolveElicitation?: ResolveElicitationHandler;
  /** Interval in ms between periodic device-token expiry sweeps (default: 15_000ms). */
  readonly authSweepIntervalMs?: number;
  /** Interval in ms for remote WebSocket ping/pong heartbeat probes (default: 30_000ms; 0 disables). */
  readonly remoteHeartbeatIntervalMs?: number;
  /** Phase 9: Media CAS / Diff Blob / Transcoder backend for HTTP and E2EE chunk delivery. */
  readonly mediaBackend?: MediaGatewayBackend;
  /** Phase 9: Idle timeout in ms for active HTTP media streams (default: 60_000ms). */
  readonly mediaStreamIdleTimeoutMs?: number;
  /** Phase 9: Inactivity TTL in ms for open E2EE media transfers (default: MEDIA_TICKET_TTL_MS). */
  readonly mediaTransferTtlMs?: number;
  /** Optional clock override for media ticket expiry and transfer TTLs. */
  readonly now?: () => number;
  /** Optional native folder picker override for local WS clients (defaults to macOS osascript). */
  readonly pickNativeDirectories?: NativeDirectoryPicker;
}

const DIR_NAME_COLLATOR = new Intl.Collator();

/**
 * Ensures we never slice a UTF-16 string between a high surrogate (0xD800-0xDBFF)
 * and its trailing low surrogate (0xDC00-0xDFFF) (Invariant I4).
 */
export function clampUtf16SliceEnd(text: string, start: number, desiredEnd: number): number {
  const clamped = Math.min(desiredEnd, text.length);
  if (clamped <= start || clamped >= text.length) {
    return clamped;
  }
  const lastCodeUnit = text.charCodeAt(clamped - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    // Avoid splitting a surrogate pair; if start === clamped - 1, include the pair instead of returning 0-length
    if (clamped - 1 <= start) {
      return Math.min(clamped + 1, text.length);
    }
    return clamped - 1;
  }
  return clamped;
}

function isPlainMediaRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMediaRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isClientFrame(value: unknown): value is ClientFrame {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as { t?: unknown; requestId?: unknown; commandId?: unknown; arenaId?: unknown };
  if (obj.t === "requestVerificationCatalog" || obj.t === "requestVerificationArtifact") {
    const f = value as { repoId?: unknown; threadId?: unknown; path?: unknown };
    return (
      isValidMediaRequestId(obj.requestId) &&
      (f.repoId === undefined || isValidMediaRequestId(f.repoId)) &&
      (f.threadId === undefined || isValidMediaRequestId(f.threadId)) &&
      (obj.t === "requestVerificationCatalog" ||
        (typeof f.path === "string" && f.path.length <= 1024))
    );
  }
  if (obj.t === "requestProjectInstructions")
    return (
      isValidMediaRequestId(obj.requestId) &&
      "projectId" in value &&
      isValidMediaRequestId(value.projectId)
    );
  if (obj.t === "resolveMcpReadiness")
    return (
      "threadId" in value &&
      isValidMediaRequestId(value.threadId) &&
      value.threadId.trim() !== "" &&
      "turnId" in value &&
      isValidMediaRequestId(value.turnId) &&
      value.turnId.trim() !== "" &&
      (!("attempt" in value) ||
        (typeof value.attempt === "number" &&
          Number.isSafeInteger(value.attempt) &&
          value.attempt > 0)) &&
      "action" in value &&
      (value.action === "retry" || value.action === "continue")
    );
  if (obj.t === "requestAntigravityMcpStatus") return isValidMediaRequestId(obj.requestId);
  if (obj.t === "updateAntigravityMcpInheritance") {
    const f = value as Record<string, unknown>;
    return (
      isValidMediaRequestId(obj.requestId) &&
      (f.mode === "default_user" || f.mode === "managed_profile") &&
      (f.action === undefined || f.action === "save" || f.action === "unlink") &&
      Array.isArray(f.inheritedServerNames) &&
      f.inheritedServerNames.length <= MAX_INHERITED_MCP_SERVERS &&
      f.inheritedServerNames.every(isMcpProfileName)
    );
  }
  if (obj.t === "privileged.request") return isPrivilegedRequestFrame(value);
  if (obj.t === "engineAuth.request") {
    return (
      isValidMediaRequestId(obj.requestId) && "action" in value && isEngineAuthAction(value.action)
    );
  }
  if (obj.t === "filePreview.request") {
    return (
      isValidMediaRequestId(obj.requestId) &&
      isFilePreviewAction((value as { action?: unknown }).action)
    );
  }
  if (obj.t === "requestArenaPreview" || obj.t === "releaseArenaPreview") {
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (obj.t === "releaseArenaPreview" ||
        (typeof obj.arenaId === "string" && obj.arenaId.length > 0 && obj.arenaId.length <= 128))
    );
  }
  if (obj.t === "requestRepositoryDirectory") {
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length <= 128 &&
      "path" in value &&
      typeof value.path === "string" &&
      value.path.length <= 4096
    );
  }
  if (obj.t === "requestPickRepositoryDirectories") {
    const { defaultPath, multiple } = value as { defaultPath?: unknown; multiple?: unknown };
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (defaultPath === undefined ||
        (typeof defaultPath === "string" && defaultPath.length <= 4096)) &&
      (multiple === undefined || typeof multiple === "boolean")
    );
  }
  if (obj.t === "attachment") return isValidMediaRequestId(obj.requestId);
  if (obj.t === "requestModelCatalog" || obj.t === "requestCommandCatalog") {
    const { threadId, engine, forceRefresh } = value as {
      threadId?: unknown;
      engine?: unknown;
      forceRefresh?: unknown;
    };
    return (
      VALID_ENGINE_IDS.has(engine) &&
      (obj.t !== "requestModelCatalog" ||
        forceRefresh === undefined ||
        typeof forceRefresh === "boolean") &&
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (threadId === undefined || (typeof threadId === "string" && threadId.length <= 256))
    );
  }
  if (obj.t === "requestEngineUsage") {
    const { refresh, force, engine } = value as {
      refresh?: unknown;
      force?: unknown;
      engine?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      obj.requestId.length > 0 &&
      obj.requestId.length <= 128 &&
      (refresh === undefined || typeof refresh === "boolean") &&
      (force === undefined || typeof force === "boolean") &&
      (engine === undefined || VALID_ENGINE_IDS.has(engine))
    );
  }
  if (obj.t === "requestRoutingOutcomes") {
    return (
      isValidMediaRequestId(obj.requestId) &&
      isValidMediaRequestId((value as { projectId?: unknown }).projectId)
    );
  }
  if (obj.t === "requestReviewGuide" || obj.t === "requestReviewGuideFile") {
    const f = value as ReviewGuideRequest;
    return (
      (obj.requestId === undefined || isValidMediaRequestId(obj.requestId)) &&
      isValidMediaRequestId(f.repoId) &&
      isNonEmptyString(f.prUrl) &&
      f.prUrl.length <= 2048 &&
      (f.t === "requestReviewGuide"
        ? f.refresh === undefined || typeof f.refresh === "boolean"
        : isNonEmptyString(f.path) && f.path.length <= 4096)
    );
  }
  if (obj.t === "requestDiff") {
    return obj.requestId === undefined || typeof obj.requestId === "string";
  }
  if (obj.t === "clientPresence") {
    return (
      "foreground" in value &&
      typeof (value as { readonly foreground?: unknown }).foreground === "boolean"
    );
  }
  if (obj.t === "media.issueTicket") {
    const target = (value as { readonly target?: unknown }).target;
    return isValidMediaRequestId(obj.requestId) && isPlainMediaRecord(target);
  }
  if (obj.t === "media.open") {
    const { artifactId, target, preferMp4 } = value as {
      artifactId?: unknown;
      target?: unknown;
      preferMp4?: unknown;
    };
    const hasArtifactId =
      typeof artifactId === "string" && artifactId.length > 0 && artifactId.length <= 256;
    const hasTarget = target !== undefined && isPlainMediaRecord(target);
    return (
      isValidMediaRequestId(obj.requestId) &&
      (hasArtifactId || hasTarget) &&
      (artifactId === undefined || hasArtifactId) &&
      (target === undefined || hasTarget) &&
      (preferMp4 === undefined || typeof preferMp4 === "boolean")
    );
  }
  if (obj.t === "media.readChunk") {
    const { transferId, offset, length } = value as {
      transferId?: unknown;
      offset?: unknown;
      length?: unknown;
    };
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof transferId === "string" &&
      transferId.length > 0 &&
      transferId.length <= 128 &&
      typeof offset === "number" &&
      typeof length === "number"
    );
  }
  if (obj.t === "media.close") {
    const { transferId } = value as { transferId?: unknown };
    return (
      typeof transferId === "string" &&
      transferId.length > 0 &&
      transferId.length <= 128 &&
      (obj.requestId === undefined || isValidMediaRequestId(obj.requestId))
    );
  }
  if (obj.t === "media.listHistory") {
    const { threadId, beforeCreatedAt, limit } = value as {
      threadId?: unknown;
      beforeCreatedAt?: unknown;
      limit?: unknown;
    };
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256 &&
      (beforeCreatedAt === undefined ||
        (typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt))) &&
      (limit === undefined || (typeof limit === "number" && Number.isFinite(limit)))
    );
  }
  if (obj.t === "command") {
    return typeof obj.commandId === "string";
  }
  if (obj.t === "subscribe") {
    const excludeArchived = (value as { readonly excludeArchivedHistory?: unknown })
      .excludeArchivedHistory;
    return (
      (obj.requestId === undefined || isValidMediaRequestId(obj.requestId)) &&
      (excludeArchived === undefined || typeof excludeArchived === "boolean")
    );
  }
  if (obj.t === "requestSurfaceDraft" || obj.t === "saveSurfaceDraft") {
    const f = value as Record<string, unknown>;
    return (
      isValidMediaRequestId(obj.requestId) &&
      isSurfaceId(f["surfaceId"]) &&
      ["projectId", "threadId"].every(
        (k) => typeof f[k] === "string" && f[k].length > 0 && f[k].length <= 256,
      ) &&
      (obj.t === "requestSurfaceDraft" ||
        (Number.isSafeInteger(f["baseRevision"]) &&
          Number(f["baseRevision"]) > 0 &&
          Number.isSafeInteger(f["expectedDraftVersion"]) &&
          Number(f["expectedDraftVersion"]) >= 0 &&
          isSurfaceValues(f["values"])))
    );
  }
  if (obj.t === "requestHtmlArtifact") {
    const frame = value as Record<string, unknown>;
    return (
      isValidMediaRequestId(obj.requestId) &&
      ["projectId", "threadId", "artifactId"].every((key) => {
        const id = frame[key];
        return typeof id === "string" && id.length > 0 && id.length <= 256;
      })
    );
  }
  if (obj.t === "requestThreadHistory") {
    const threadId = (value as { readonly threadId?: unknown }).threadId;
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256
    );
  }
  if (obj.t === "requestTimelinePage") {
    const { threadId, beforeOrdinal, limit } = value as {
      readonly threadId?: unknown;
      readonly beforeOrdinal?: unknown;
      readonly limit?: unknown;
    };
    return (
      isValidMediaRequestId(obj.requestId) &&
      typeof threadId === "string" &&
      threadId.length > 0 &&
      threadId.length <= 256 &&
      typeof beforeOrdinal === "number" &&
      Number.isSafeInteger(beforeOrdinal) &&
      beforeOrdinal >= 0 &&
      (limit === undefined ||
        (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1))
    );
  }
  return obj.t === "requestBody";
}

/**
 * WebSocket synchronization gateway implementing docs/04-frontend-sync-and-roadmap.md §1
 * and enforcing Server Invariants I1-I5:
 * - I1: `message.started` is committed & broadcast before any `stream` frame for that `mid`.
 * - I2: Per-connection `sentOff[mid]` pull-flush with `ws.bufferedAmount` conflation.
 * - I3: Tail stream flush strictly precedes `message.completed`; zero `stream` frames after.
 * - I4: UTF-16 code-unit offsets/lengths never split surrogate pairs.
 * - I5: Durable `MessageCompleted` text matches accumulated ephemeral stream text identically.
 */
export class WsGateway {
  readonly epoch: string;
  readonly localWsToken: string;
  private readonly mainDb: MainDb;
  private readonly reviewGuides: ReviewGuideService | undefined;
  private readonly commandQueue: CommandQueue;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly streamFlushIntervalMs: number;
  private readonly bufferedAmountHighWaterMark: number;
  private readonly maxSocketBufferedBytes: number;
  private readonly backpressureStallGraceMs: number;
  private readonly extremeSocketBufferedBytes: number;
  private readonly maxStreamChunkChars: number | undefined;
  private readonly authSweepIntervalMs: number;
  private readonly remoteHeartbeatIntervalMs: number;

  private safeMode: SafeModeState;
  private getThreadDiffHandler: ThreadDiffHandler | undefined;
  private createPullRequestHandler: CreatePullRequestHandler | undefined;
  private coordinatorPromptHandler: CoordinatorPromptHandler | undefined;
  private startArenaHandler: StartArenaHandler | undefined;
  private adoptArenaWinnerHandler: AdoptArenaWinnerHandler | undefined;
  private discardArenaHandler: DiscardArenaHandler | undefined;
  private updateRepositoryVerificationSpecHandler:
    | UpdateRepositoryVerificationSpecHandler
    | undefined;
  private runVerificationHandler: RunVerificationHandler | undefined;
  private adoptWorktreeHandler: AdoptWorktreeDecisionHandler | undefined;
  private syncAndRepairDecisionHandler: SyncAndRepairDecisionHandler | undefined;
  private rerunDecisionHandler: SyncAndRepairDecisionHandler | undefined;
  private createIntegrationTrainPullRequestHandler: AdoptWorktreeDecisionHandler | undefined;
  private createLinkedPullRequestsHandler: AdoptWorktreeDecisionHandler | undefined;
  private resolveElicitationHandler: ResolveElicitationHandler | undefined;
  private readonly activeDecisionOps = new Set<string>();
  private privileged?: PrivilegedCommandService;
  private engineLogin?: EngineLoginService;
  private remoteAuthenticator: RemoteAuthenticator | null;
  private systemCommandHandler: SystemCommandHandler | undefined;
  private subscriptionPollHandler: SubscriptionPollHandler | undefined;
  private commandAdmissionGuard: CommandAdmissionGuard | undefined;
  private snapshotExtrasProvider: SnapshotExtrasProvider | undefined;
  private subscribeRefreshHandler: ((projectId: string) => void) | undefined;
  private mediaBackend: MediaGatewayBackend | undefined;
  private readonly mediaTicketSigner: MediaTicketSigner;
  private readonly mediaStreamIdleTimeoutMs: number;
  private readonly mediaTransferTtlMs: number;
  private readonly now: () => number;
  private readonly sharedFiles: SharedFileStore;
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private listeningPort: number | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private authSweepTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  private readonly antigravityMcp:
    | import("../runtime/antigravity-mcp-profile.js").AntigravityMcpProfileService
    | undefined;
  private readonly getModelCatalog: WsGatewayOptions["getModelCatalog"];
  private readonly getCommandCatalog: WsGatewayOptions["getCommandCatalog"];
  private readonly getEngineUsageSnapshot: WsGatewayOptions["getEngineUsageSnapshot"];
  private readonly refreshEngineUsage: WsGatewayOptions["refreshEngineUsage"];
  private readonly pickNativeDirectoriesHandler: NativeDirectoryPicker;
  private pickingNativeDirectories = false;
  private readonly localProjectsPath: string | undefined;
  private readonly localChatsPath: string | undefined;
  private readonly clients = new Map<WebSocket, ClientSubscriptionState>();
  private readonly clientsByDeviceId = new Map<string, Set<ClientSubscriptionState>>();
  private readonly subscribedClients = new Set<ClientSubscriptionState>();
  private readonly clientsByProject = new Map<string, Set<ClientSubscriptionState>>();
  private readonly clientsByLiveThread = new Map<string, Set<ClientSubscriptionState>>();
  private readonly previewClients = new Set<ClientSubscriptionState>();
  private readonly activeMediaStreams = new Set<ActiveHttpMediaStream>();
  private readonly mediaStreamsByDeviceId = new Map<string, Set<ActiveHttpMediaStream>>();
  private readonly mediaStreamsByProjectId = new Map<string, Set<ActiveHttpMediaStream>>();
  private readonly mediaStreamsByThreadId = new Map<string, Set<ActiveHttpMediaStream>>();
  private readonly liveBuffers = new Map<string, LiveStreamEntry>();
  private readonly dirtyLiveBuffers = new Set<LiveStreamEntry>();
  private readonly completedMessages = new Set<string>();
  private readonly deltaHistory = new Map<string, DeltaHistoryEntry[]>();
  private readonly lastSeqByProject = new Map<string, number>();
  private readonly deviceContextCache = new Map<
    string,
    {
      readonly scope: RemoteScope;
      readonly deviceName: string;
      readonly expiresAt: number | null;
      readonly cachedAt: number;
    }
  >();
  private unsubscribeQueue: (() => void) | null = null;

  readonly attachments?: AttachmentStore;
  private readonly attachmentTimer?: ReturnType<typeof setInterval>;
  private readonly dataDir: string | undefined;
  private readonly disallowedRoots: readonly string[];
  constructor(options: WsGatewayOptions) {
    this.antigravityMcp = options.antigravityMcp;
    this.dataDir = options.dataDir;
    this.disallowedRoots = options.dataDir ? [options.dataDir] : [];
    if (options.dataDir) {
      const store = options.commandQueue.getAttachmentStore(options.dataDir);
      const html = options.commandQueue.getHtmlArtifactStore(options.dataDir);
      this.attachments = store;
      const runCollect = () => {
        void html
          .collect((hash) => options.mainDb.referencesHtmlArtifact(hash))
          .catch((error) => {
            if (!this.closed) console.error("HTML の回収に失敗しました", error);
          });
        void store.collect().catch((error) => {
          if (!this.closed) {
            console.error("添付の回収に失敗しました", error);
          }
        });
      };
      runCollect();
      this.attachmentTimer = setInterval(runCollect, 300000);
      this.attachmentTimer.unref();
    }
    this.getModelCatalog = options.getModelCatalog;
    this.getCommandCatalog = options.getCommandCatalog;
    this.getEngineUsageSnapshot = options.getEngineUsageSnapshot;
    this.refreshEngineUsage = options.refreshEngineUsage;
    this.pickNativeDirectoriesHandler =
      options.pickNativeDirectories ?? defaultPickNativeDirectories;
    this.epoch = options.epoch;
    this.mainDb = options.mainDb;
    if (options.dataDir) this.avatars = new AvatarStore(options.dataDir, this.mainDb);
    if (options.mainDb.dbPath && options.mainDb.dbPath !== ":memory:") {
      const dbDir = dirname(options.mainDb.dbPath);
      this.localProjectsPath = resolve(dbDir, "projects");
      this.localChatsPath = resolve(dbDir, "chats");
    }
    this.reviewGuides = options.reviewGuides;
    this.commandQueue = options.commandQueue;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 43120;
    this.safeMode = options.safeMode ?? { active: false };
    this.streamFlushIntervalMs = options.streamFlushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.bufferedAmountHighWaterMark =
      options.bufferedAmountHighWaterMark ?? DEFAULT_HIGH_WATER_MARK_BYTES;
    this.maxSocketBufferedBytes =
      options.maxSocketBufferedBytes ?? DEFAULT_MAX_SOCKET_BUFFERED_BYTES;
    this.backpressureStallGraceMs =
      options.backpressureStallGraceMs ?? DEFAULT_BACKPRESSURE_STALL_GRACE_MS;
    this.extremeSocketBufferedBytes =
      options.extremeSocketBufferedBytes ??
      this.maxSocketBufferedBytes * DEFAULT_EXTREME_BUFFERED_MULTIPLIER;
    this.maxStreamChunkChars = options.maxStreamChunkChars;
    this.getThreadDiffHandler = options.getThreadDiff;
    this.createPullRequestHandler = options.createPullRequest;
    this.coordinatorPromptHandler = options.coordinatorPrompt;
    this.startArenaHandler = options.startArena;
    this.adoptArenaWinnerHandler = options.adoptArenaWinner;
    this.discardArenaHandler = options.discardArena;
    this.updateRepositoryVerificationSpecHandler = options.updateRepositoryVerificationSpec;
    this.runVerificationHandler = options.runVerification;
    this.adoptWorktreeHandler = options.adoptWorktree;
    this.syncAndRepairDecisionHandler = options.syncAndRepairDecision;
    this.createIntegrationTrainPullRequestHandler = options.createIntegrationTrainPullRequest;
    this.createLinkedPullRequestsHandler = options.createLinkedPullRequests;
    this.resolveElicitationHandler = options.resolveElicitation;
    if (options.localWsToken !== undefined && !isValidLocalWsToken(options.localWsToken)) {
      throw new Error("Invalid localWsToken: expected apl_ prefix token");
    }
    this.localWsToken = options.localWsToken ?? generateEphemeralLocalWsToken();
    this.remoteAuthenticator = options.remoteAuthenticator ?? null;
    this.authSweepIntervalMs = options.authSweepIntervalMs ?? DEFAULT_AUTH_SWEEP_INTERVAL_MS;
    this.remoteHeartbeatIntervalMs =
      options.remoteHeartbeatIntervalMs ?? DEFAULT_REMOTE_HEARTBEAT_INTERVAL_MS;
    this.mediaBackend = options.mediaBackend;
    this.mediaStreamIdleTimeoutMs =
      options.mediaStreamIdleTimeoutMs ?? DEFAULT_MEDIA_STREAM_IDLE_TIMEOUT_MS;
    this.mediaTransferTtlMs = options.mediaTransferTtlMs ?? MEDIA_TICKET_TTL_MS;
    this.now = options.now ?? Date.now;
    this.sharedFiles = new SharedFileStore(this.now);
    this.mediaTicketSigner = new MediaTicketSigner({ now: this.now });

    this.unsubscribeQueue = this.commandQueue.onCommitted((result) => {
      this.handleCommittedCommand(result);
    });
  }

  get port(): number {
    return this.listeningPort ?? this.requestedPort;
  }

  get baseWsUrl(): string {
    return `ws://${this.host}:${this.port}/ws`;
  }

  get wsUrl(): string {
    return `${this.baseWsUrl}?${LOCAL_WS_TOKEN_QUERY_PARAM}=${encodeURIComponent(this.localWsToken)}`;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  getActivePreviewPorts(): number[] {
    const ports: number[] = [];
    for (const client of this.previewClients) {
      const port = client.preview?.port;
      if (typeof port === "number" && port > 0) {
        ports.push(port);
      }
    }
    return ports;
  }

  setSafeMode(next: SafeModeState): void {
    this.safeMode = next;
  }

  setThreadDiffHandler(handler: ThreadDiffHandler): void {
    this.getThreadDiffHandler = handler;
  }

  setCreatePullRequestHandler(handler: CreatePullRequestHandler): void {
    this.createPullRequestHandler = handler;
  }

  setCoordinatorPromptHandler(handler: CoordinatorPromptHandler): void {
    this.coordinatorPromptHandler = handler;
  }

  setStartArenaHandler(handler: StartArenaHandler): void {
    this.startArenaHandler = handler;
  }

  setAdoptArenaWinnerHandler(handler: AdoptArenaWinnerHandler): void {
    this.adoptArenaWinnerHandler = handler;
  }

  setDiscardArenaHandler(handler: DiscardArenaHandler): void {
    this.discardArenaHandler = handler;
  }

  setUpdateRepositoryVerificationSpecHandler(
    handler: UpdateRepositoryVerificationSpecHandler,
  ): void {
    this.updateRepositoryVerificationSpecHandler = handler;
  }

  setRunVerificationHandler(handler: RunVerificationHandler): void {
    this.runVerificationHandler = handler;
  }

  setAdoptWorktreeHandler(handler: AdoptWorktreeDecisionHandler): void {
    this.adoptWorktreeHandler = handler;
  }

  setSyncAndRepairDecisionHandler(handler: SyncAndRepairDecisionHandler): void {
    this.syncAndRepairDecisionHandler = handler;
  }

  setRerunDecisionHandler(handler: SyncAndRepairDecisionHandler): void {
    this.rerunDecisionHandler = handler;
  }

  setCreateIntegrationTrainPullRequestHandler(handler: AdoptWorktreeDecisionHandler): void {
    this.createIntegrationTrainPullRequestHandler = handler;
  }

  setCreateLinkedPullRequestsHandler(handler: AdoptWorktreeDecisionHandler): void {
    this.createLinkedPullRequestsHandler = handler;
  }

  setResolveElicitationHandler(handler: ResolveElicitationHandler): void {
    this.resolveElicitationHandler = handler;
  }

  setRemoteAuthenticator(authenticator: RemoteAuthenticator | null): void {
    this.remoteAuthenticator = authenticator;
  }

  setSystemCommandHandler(handler: SystemCommandHandler): void {
    this.systemCommandHandler = handler;
  }

  setSubscriptionPollHandler(handler: SubscriptionPollHandler): void {
    this.subscriptionPollHandler = handler;
  }

  setCommandAdmissionGuard(guard: CommandAdmissionGuard): void {
    this.commandAdmissionGuard = guard;
  }

  setSnapshotExtrasProvider(provider: SnapshotExtrasProvider): void {
    this.snapshotExtrasProvider = provider;
  }

  setSubscribeRefreshHandler(handler: (projectId: string) => void): void {
    this.subscribeRefreshHandler = handler;
  }

  setMediaBackend(backend: MediaGatewayBackend | undefined): void {
    this.mediaBackend = backend;
  }

  getClientDeliveryTransport(ws: WebSocket): DeliveryTransport | null {
    return this.clients.get(ws)?.deliveryTransport ?? null;
  }

  getActiveMediaStreamCount(): number {
    return this.activeMediaStreams.size;
  }

  /** Broadcasts a daemon-wide `{ t: "system" }` frame (device & host transport events are local-only). */
  broadcastSystemEvent(event: SystemEvent): void {
    if (this.clients.size === 0) {
      return;
    }
    const localOnly =
      event.type === "DeviceTokenIssued" ||
      event.type === "DeviceTokenRevoked" ||
      event.type === "CompanionTransportStatusUpdated";
    let serialized: string | null = null;
    for (const client of Array.from(this.clients.values())) {
      if (localOnly && client.authContext.mode !== "local") {
        continue;
      }
      if (client.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (serialized === null) {
        serialized = JSON.stringify({ t: "system", event });
      }
      this.sendSerializedFrame(client, serialized);
    }
  }

  /** Immediately closes every connection and active media transfer/stream authenticated by `deviceId`. */
  disconnectDevice(
    deviceId: string,
    code = WS_CLOSE_DEVICE_TOKEN_REVOKED,
    reason = WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
  ): number {
    this.deviceContextCache.delete(deviceId);
    this.mainDb.invalidateDeviceTokenCache?.(deviceId);
    this.privileged?.revoke(`device:${deviceId}`);
    this.engineLogin?.revoke(`device:${deviceId}`);
    this.sharedFiles.revokeDevice(deviceId);
    const deviceStreams = this.mediaStreamsByDeviceId.get(deviceId);
    if (deviceStreams) {
      for (const stream of Array.from(deviceStreams)) {
        stream.destroy("device_disconnected");
      }
    }
    const deviceClients = this.clientsByDeviceId.get(deviceId);
    if (!deviceClients || deviceClients.size === 0) {
      return 0;
    }
    let closed = 0;
    for (const client of Array.from(deviceClients)) {
      this.removeClient(client);
      try {
        client.ws.close(code, reason);
      } catch {
        client.ws.terminate();
      }
      closed += 1;
    }
    return closed;
  }

  /** Auth contexts of currently connected clients (diagnostics/tests). */
  listClientAuthContexts(): RemoteAuthContext[] {
    return Array.from(this.clients.values(), (client) => client.authContext);
  }

  /** Delivery transports of currently connected clients (diagnostics/tests). */
  listClientDeliveryTransports(): DeliveryTransport[] {
    return Array.from(this.clients.values(), (client) => client.deliveryTransport);
  }

  /** True when at least one active connection for `deviceId` reported `clientPresence.foreground: true`. */
  isDeviceForeground(deviceId: string): boolean {
    const deviceClients = this.clientsByDeviceId.get(deviceId);
    if (!deviceClients || deviceClients.size === 0) {
      return false;
    }
    for (const client of deviceClients) {
      if (client.ws.readyState === WebSocket.OPEN && client.foreground) {
        return true;
      }
    }
    return false;
  }

  /**
   * Attaches a pre-authenticated external socket (e.g. `E2eeCompanionGateway` virtual socket)
   * so snapshot caching, delta replay, pull-conflation, and revocation work identically.
   */
  attachExternalAuthenticatedClient(
    ws: WebSocket,
    authContext: RemoteAuthContext,
    options?: { readonly deliveryTransport?: DeliveryTransport },
  ): () => void {
    if (this.closed) {
      try {
        ws.close(1001, "server shutting down");
      } catch {
        ws.terminate();
      }
      return () => undefined;
    }
    const deliveryTransport: DeliveryTransport =
      options?.deliveryTransport ?? (authContext.mode === "local" ? "local" : "e2ee");
    const client = this.registerClientSocket(ws, authContext, {
      deliveryTransport,
      mediaBaseUrl: `http://${this.host}:${this.port}`,
    });
    return () => {
      if (this.clients.get(ws) === client) {
        this.removeClient(client);
      }
    };
  }

  /** Returns a point-in-time map of active streaming message texts for synchronous snapshot merging. */
  getLiveTextMap(): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const [mid, entry] of this.liveBuffers.entries()) {
      if (!entry.completed) {
        out.set(mid, getLiveEntryText(entry));
      }
    }
    return out;
  }

  getLiveText(messageId: string): string | undefined {
    const entry = this.liveBuffers.get(messageId);
    return entry ? getLiveEntryText(entry) : undefined;
  }

  getInflightMessagesForTurn(
    turnId: string,
  ): Array<{ readonly messageId: string; readonly text: string }> {
    const out: Array<{ readonly messageId: string; readonly text: string }> = [];
    for (const entry of this.liveBuffers.values()) {
      if (!entry.completed && entry.turnId === turnId) {
        out.push({ messageId: entry.messageId, text: getLiveEntryText(entry) });
      }
    }
    return out;
  }

  /**
   * Registers an in-flight streaming message buffer (called only after `MessageStarted` commits — I1).
   */
  registerLiveMessage(
    messageId: string,
    projectId: string,
    threadId: string,
    turnId: string,
  ): void {
    if (this.completedMessages.has(messageId)) {
      return;
    }
    if (!this.liveBuffers.has(messageId)) {
      this.liveBuffers.set(messageId, {
        messageId,
        projectId,
        threadId,
        turnId,
        chunks: [],
        chunkEnds: [],
        totalLen: 0,
        materialized: "",
        completed: false,
      });
    }
  }

  /**
   * Appends ephemeral stream text for an active message and schedules pull-flush (I2, I4).
   * Silently drops chunks if the message has already completed or was not started (I1, I3).
   */
  appendStreamDelta(messageId: string, projectId: string, threadId: string, chunk: string): void {
    if (chunk.length === 0 || this.completedMessages.has(messageId)) {
      return;
    }
    const entry = this.liveBuffers.get(messageId);
    if (!entry || entry.completed) {
      return;
    }
    if (entry.projectId !== projectId || entry.threadId !== threadId) {
      return;
    }
    appendLiveChunk(entry, chunk);
    this.dirtyLiveBuffers.add(entry);
    this.scheduleFlush();
  }

  /** Immediately runs pull-flush across all connected clients for all active messages and deferred E2EE media reads. */
  flushAllStreams(forceIgnoreBackpressure = false): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    let hasDeferredWork = false;
    if (this.dirtyLiveBuffers.size > 0) {
      const batch = Array.from(this.dirtyLiveBuffers);
      this.dirtyLiveBuffers.clear();
      for (const entry of batch) {
        if (entry.completed) {
          continue;
        }
        const deferred = this.flushMessageToClients(entry, forceIgnoreBackpressure);
        if (deferred) {
          this.dirtyLiveBuffers.add(entry);
          hasDeferredWork = true;
        }
      }
    }
    if (this.flushDeferredMediaReads(forceIgnoreBackpressure)) {
      hasDeferredWork = true;
    }
    if (hasDeferredWork && !this.closed) {
      this.scheduleFlush();
    }
  }

  async start(): Promise<{
    readonly host: string;
    readonly port: number;
    readonly wsUrl: string;
    readonly baseWsUrl: string;
  }> {
    if (this.httpServer) {
      return { host: this.host, port: this.port, wsUrl: this.wsUrl, baseWsUrl: this.baseWsUrl };
    }

    try {
      await this.avatars?.sweep();
    } catch (error) {
      console.warn("アバターの孤立ファイルを整理できませんでした", error);
    }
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
        void this.handleMediaHttpRequest(req, res, url);
        return;
      }
      const isAttachmentsPath = url.pathname === "/api/attachments" && Boolean(this.attachments);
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
      const auth = this.authenticateRequest(req);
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
        if (!this.avatars) {
          res.writeHead(404).end();
          return;
        }
        void this.avatars.http(req, res, url);
        return;
      }
      if (isAttachmentsPath && this.attachments) {
        if (auth.context.mode !== "local" && auth.context.scope !== "full") {
          res.writeHead(403).end();
          return;
        }
        void this.attachments.http(req, res, url);
        return;
      }
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            epoch: this.epoch,
            safeMode: this.safeMode,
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
    this.httpServer = httpServer;
    this.wss = wss;

    httpServer.on("upgrade", (req, socket, head) => {
      const reqUrl = new URL(req.url ?? "/", `http://${this.host}`);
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

    wss.on("connection", (ws, req: IncomingMessage) => {
      const auth = this.authenticateRequest(req);
      if (!auth.ok) {
        // Browsers cannot read an HTTP 401 on upgrade, so accept and close with an app code.
        ws.close(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        return;
      }
      const deliveryTransport: DeliveryTransport =
        auth.context.mode === "local" ? "local" : "direct_remote";
      const mediaBaseUrl = this.resolveMediaBaseUrl(req, deliveryTransport);
      const client = this.registerClientSocket(ws, auth.context, {
        deliveryTransport,
        mediaBaseUrl,
      });
      void client;
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(this.requestedPort, this.host, () => {
        httpServer.off("error", reject);
        const addr = httpServer.address() as AddressInfo | null;
        this.listeningPort = addr?.port ?? this.requestedPort;
        resolve();
      });
    });

    this.ensureAuthSweepTimer();
    this.ensureRemoteHeartbeatTimer();

    return { host: this.host, port: this.port, wsUrl: this.wsUrl, baseWsUrl: this.baseWsUrl };
  }

  private ensureRemoteHeartbeatTimer(): void {
    if (this.remoteHeartbeatIntervalMs <= 0 || this.heartbeatTimer !== null) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      for (const client of Array.from(this.clients.values())) {
        if (client.authContext.mode !== "remote" || client.ws.readyState !== WebSocket.OPEN) {
          continue;
        }
        const flushed = this.getClientFlushedBytes(client.ws, client);
        if (!client.alive) {
          // Do not terminate a healthy slow remote client while multi-fragment outbound data
          // (>= 1 fragment) is actively draining through the OS TCP buffer ahead of the pending ping.
          if (flushed - client.heartbeatLastFlushedBytes >= DEFAULT_WS_FRAGMENT_BYTES) {
            client.heartbeatLastFlushedBytes = flushed;
            continue;
          }
          this.removeClient(client);
          try {
            client.ws.terminate();
          } catch {
            // ignore terminate failure
          }
          continue;
        }
        if (typeof client.ws.ping === "function") {
          client.alive = false;
          client.heartbeatLastFlushedBytes = flushed;
          try {
            client.ws.ping();
          } catch {
            this.removeClient(client);
            try {
              client.ws.terminate();
            } catch {
              // ignore terminate failure
            }
          }
        }
      }
    }, this.remoteHeartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private ensureAuthSweepTimer(): void {
    if (this.authSweepTimer !== null) {
      return;
    }
    this.authSweepTimer = setInterval(() => {
      this.sharedFiles.pruneExpired();
      this.privileged?.checkOwners(
        (owner) => owner === "local" || this.fullDevice(owner.slice("device:".length)),
      );
      this.engineLogin?.checkOwners(
        (owner) => owner === "local" || this.fullDevice(owner.slice("device:".length)),
      );
      for (const client of Array.from(this.clients.values())) {
        if (client.authContext.mode === "remote" && !this.isClientStillAuthorized(client)) {
          continue;
        }
        if (
          client.ws.readyState === WebSocket.OPEN &&
          (client.backpressureOverSince !== null ||
            (this.maxSocketBufferedBytes > 0 &&
              this.getClientBufferedAmount(client.ws, client) > this.maxSocketBufferedBytes))
        ) {
          this.enforceHardBackpressure(client.ws, client);
        }
      }
      for (const deviceId of Array.from(this.mediaStreamsByDeviceId.keys())) {
        if (!this.resolveActiveRemoteContext(deviceId)) {
          this.disconnectDevice(deviceId);
        }
      }
    }, this.authSweepIntervalMs);
    this.authSweepTimer.unref();
  }

  private registerClientSocket(
    ws: WebSocket,
    authContext: RemoteAuthContext,
    transportInfo: {
      readonly deliveryTransport: DeliveryTransport;
      readonly mediaBaseUrl: string;
    },
  ): ClientSubscriptionState {
    this.ensureAuthSweepTimer();
    this.ensureRemoteHeartbeatTimer();
    const pacedSender = ws instanceof WebSocket ? new PacedWebSocketSender(ws) : null;
    const client: ClientSubscriptionState = {
      ws,
      authContext,
      deliveryTransport: transportInfo.deliveryTransport,
      mediaBaseUrl: transportInfo.mediaBaseUrl,
      mediaTransfers: new Map(),
      pendingMediaOpens: 0,
      pendingFilePreviews: 0,
      pendingHtmlReads: 0,
      scanningInstructions: false,
      inFlightMediaReads: new Set(),
      foreground: false,
      alive: true,
      preview: null,
      subscribed: false,
      excludeArchivedHistory: false,
      projectId: "",
      liveThreads: new Set(),
      sentOff: new Map(),
      lastSentSeq: 0,
      pacedSender,
      backpressureOverSince: null,
      backpressureMinBufferedBytes: 0,
      backpressureLastFlushedBytes: 0,
      heartbeatLastFlushedBytes: 0,
    };
    const onSendProgress = () => {
      this.onClientSendProgress(client);
    };
    if (pacedSender) {
      pacedSender.setOnProgress(onSendProgress);
    } else {
      const progressSocket = ws as unknown as PacedProgressSocket;
      progressSocket.setOnPacedProgress?.(onSendProgress);
    }
    this.clients.set(ws, client);
    if (authContext.mode === "remote") {
      let deviceSet = this.clientsByDeviceId.get(authContext.deviceId);
      if (!deviceSet) {
        deviceSet = new Set();
        this.clientsByDeviceId.set(authContext.deviceId, deviceSet);
      }
      deviceSet.add(client);
    }

    ws.on("pong", () => {
      client.alive = true;
    });

    ws.on("message", (raw) => {
      client.alive = true;
      this.handleClientRawMessage(client, raw);
    });

    ws.on("close", () => {
      this.removeClient(client);
    });

    ws.on("error", () => {
      this.removeClient(client);
    });

    return client;
  }

  async close(): Promise<void> {
    clearInterval(this.attachmentTimer);
    this.sharedFiles.clear();
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.authSweepTimer !== null) {
      clearInterval(this.authSweepTimer);
      this.authSweepTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }

    for (const stream of Array.from(this.activeMediaStreams)) {
      stream.destroy("server_shutdown");
    }
    this.activeMediaStreams.clear();
    this.mediaStreamsByDeviceId.clear();
    this.mediaStreamsByProjectId.clear();
    this.mediaStreamsByThreadId.clear();

    for (const client of Array.from(this.clients.values())) {
      this.closeAllClientMediaTransfers(client);
      this.releasePreview(client);
      try {
        client.ws.close(1001, "server shutting down");
      } catch {
        // ignore close errors
      }
    }
    this.clients.clear();
    this.clientsByDeviceId.clear();
    this.subscribedClients.clear();
    this.clientsByProject.clear();
    this.clientsByLiveThread.clear();
    this.previewClients.clear();
    this.dirtyLiveBuffers.clear();
    this.deltaHistory.clear();
    this.lastSeqByProject.clear();
    this.deviceContextCache.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushTimer !== null) {
      return;
    }
    if (this.streamFlushIntervalMs <= 0) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushAllStreams(false);
      }, 0);
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushAllStreams(false);
    }, this.streamFlushIntervalMs);
  }

  private markMessageCompleted(messageId: string): void {
    this.completedMessages.add(messageId);
    if (this.completedMessages.size > MAX_COMPLETED_MESSAGES) {
      const oldest = this.completedMessages.values().next().value;
      if (oldest !== undefined) {
        this.completedMessages.delete(oldest);
      }
    }
  }

  private removeClient(client: ClientSubscriptionState): void {
    client.pacedSender?.clear();
    const progressSocket = client.ws as unknown as PacedProgressSocket;
    progressSocket.setOnPacedProgress?.(null);
    this.closeAllClientMediaTransfers(client);
    this.releasePreview(client);
    this.unindexClientSubscription(client);
    this.attachments?.release(client);
    this.clients.delete(client.ws);
    if (client.authContext.mode === "remote") {
      const deviceSet = this.clientsByDeviceId.get(client.authContext.deviceId);
      if (deviceSet) {
        deviceSet.delete(client);
        if (deviceSet.size === 0) {
          this.clientsByDeviceId.delete(client.authContext.deviceId);
        }
      }
    }
  }

  private unindexClientSubscription(client: ClientSubscriptionState): void {
    this.subscribedClients.delete(client);
    const projSet = this.clientsByProject.get(client.projectId);
    if (projSet) {
      projSet.delete(client);
      if (projSet.size === 0) {
        this.clientsByProject.delete(client.projectId);
      }
    }
    for (const tid of client.liveThreads) {
      const threadSet = this.clientsByLiveThread.get(tid);
      if (threadSet) {
        threadSet.delete(client);
        if (threadSet.size === 0) {
          this.clientsByLiveThread.delete(tid);
        }
      }
    }
  }

  private readonly readiness = new Map<
    string,
    {
      projectId: string;
      frame: import("@anyprojects/contracts").McpReadiness;
      choose?: (action: "retry" | "continue") => void;
    }
  >();
  private sendReadiness(
    client: ClientSubscriptionState,
    projectId: string,
    frame: import("@anyprojects/contracts").McpReadiness,
  ) {
    if (
      client.subscribed &&
      client.projectId === projectId &&
      client.liveThreads.has(frame.threadId) &&
      this.isClientStillAuthorized(client)
    ) {
      const allowed = isClientFrameAllowedForAuthContext(
        {
          t: "resolveMcpReadiness",
          threadId: frame.threadId,
          turnId: frame.turnId,
          action: "retry",
        },
        client.authContext,
        client.deliveryTransport,
      );
      this.sendFrame(
        client.ws,
        allowed ? frame : { ...frame, canContinue: false, canRetry: false },
      );
    }
  }
  broadcastMcpReadiness(
    projectId: string,
    frame: import("@anyprojects/contracts").McpReadiness,
    choose?: (action: "retry" | "continue") => void,
  ) {
    if (frame.phase === "cleared") {
      const previous = this.readiness.get(frame.threadId);
      if (previous && previous.frame.turnId !== frame.turnId) return;
      this.readiness.delete(frame.threadId);
    } else this.readiness.set(frame.threadId, { projectId, frame, ...(choose ? { choose } : {}) });
    for (const client of this.clientsByLiveThread.get(frame.threadId) ?? [])
      this.sendReadiness(client, projectId, frame);
  }
  // 初回 snapshot の受信前はホスト確認中のクライアントが通知を破棄する。
  private replayReadiness(client: ClientSubscriptionState) {
    for (const id of client.liveThreads) {
      const pending = this.readiness.get(id);
      if (pending) this.sendReadiness(client, pending.projectId, pending.frame);
    }
  }
  private updateClientSubscription(
    client: ClientSubscriptionState,
    subscribed: boolean,
    nextProjectId: string,
    nextLiveThreads: Set<string>,
  ): void {
    const tracked = this.clients.has(client.ws);
    if (tracked) {
      this.unindexClientSubscription(client);
    }
    client.subscribed = subscribed;
    client.projectId = nextProjectId;
    client.liveThreads = nextLiveThreads;
    if (tracked && subscribed) {
      this.subscribedClients.add(client);
      let projSet = this.clientsByProject.get(nextProjectId);
      if (!projSet) {
        projSet = new Set();
        this.clientsByProject.set(nextProjectId, projSet);
      }
      projSet.add(client);
      for (const tid of nextLiveThreads) {
        let threadSet = this.clientsByLiveThread.get(tid);
        if (!threadSet) {
          threadSet = new Set();
          this.clientsByLiveThread.set(tid, threadSet);
        }
        threadSet.add(client);
      }
    }
  }

  private closeStalledClient(ws: WebSocket, client?: ClientSubscriptionState): false {
    const target = client ?? this.clients.get(ws);
    if (target && this.clients.has(ws)) {
      this.removeClient(target);
    }
    try {
      ws.close(1008, "Slow consumer backpressure limit exceeded");
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignore terminate failure
      }
    }
    return false;
  }

  private getClientBufferedAmount(ws: WebSocket, client?: ClientSubscriptionState): number {
    const target = client ?? this.clients.get(ws);
    if (target?.pacedSender) {
      return target.pacedSender.bufferedAmount;
    }
    return typeof ws.bufferedAmount === "number" ? ws.bufferedAmount : 0;
  }

  private getClientFlushedBytes(ws: WebSocket, client?: ClientSubscriptionState): number {
    const target = client ?? this.clients.get(ws);
    if (target?.pacedSender) {
      return target.pacedSender.flushedBytes;
    }
    const progressSocket = ws as unknown as PacedProgressSocket;
    return typeof progressSocket.pacedFlushedBytes === "number"
      ? progressSocket.pacedFlushedBytes
      : 0;
  }

  private onClientSendProgress(client: ClientSubscriptionState): void {
    if (!this.clients.has(client.ws)) {
      return;
    }
    const flushed = this.getClientFlushedBytes(client.ws, client);
    if (client.backpressureOverSince !== null) {
      const buffered = this.getClientBufferedAmount(client.ws, client);
      if (this.maxSocketBufferedBytes <= 0 || buffered <= this.maxSocketBufferedBytes) {
        client.backpressureOverSince = null;
        client.backpressureMinBufferedBytes = 0;
      } else {
        client.backpressureOverSince = this.now();
        client.backpressureMinBufferedBytes = buffered;
      }
    }
    client.backpressureLastFlushedBytes = flushed;
    if (
      client.pendingSpaceCatalog &&
      this.getClientBufferedAmount(client.ws, client) <= this.maxSocketBufferedBytes
    ) {
      client.pendingSpaceCatalog = false;
      this.sendFrame(client.ws, {
        t: "threadSummaries",
        summaries: [],
        ...this.mainDb.readSpaceCatalogSummaries(),
      });
      this.broadcastLocks(new Set([client]), false);
    }
  }

  private writeToClientSocket(
    ws: WebSocket,
    serialized: string,
    client?: ClientSubscriptionState,
  ): void {
    const target = client ?? this.clients.get(ws);
    if (target?.pacedSender) {
      target.pacedSender.send(serialized);
    } else {
      ws.send(serialized);
    }
    this.notePostSendBackpressure(ws, target);
  }

  private enforceHardBackpressure(ws: WebSocket, client?: ClientSubscriptionState): boolean {
    if (this.maxSocketBufferedBytes <= 0 || typeof ws.bufferedAmount !== "number") {
      return true;
    }
    const target = client ?? this.clients.get(ws);
    const buffered = this.getClientBufferedAmount(ws, target);
    const flushed = this.getClientFlushedBytes(ws, target);
    if (buffered <= this.maxSocketBufferedBytes) {
      if (target) {
        target.backpressureOverSince = null;
        target.backpressureMinBufferedBytes = 0;
        target.backpressureLastFlushedBytes = flushed;
      }
      return true;
    }
    if (this.extremeSocketBufferedBytes > 0 && buffered > this.extremeSocketBufferedBytes) {
      return this.closeStalledClient(ws, target);
    }
    if (!target) {
      return true;
    }
    const nowMs = this.now();
    if (target.backpressureOverSince === null) {
      target.backpressureOverSince = nowMs;
      target.backpressureMinBufferedBytes = buffered;
      target.backpressureLastFlushedBytes = flushed;
      return true;
    }
    if (
      flushed > target.backpressureLastFlushedBytes ||
      buffered < target.backpressureMinBufferedBytes
    ) {
      // Socket is actively flushing fragments or draining buffered bytes; reset stall clock.
      target.backpressureOverSince = nowMs;
      target.backpressureMinBufferedBytes = buffered;
      target.backpressureLastFlushedBytes = flushed;
      return true;
    }
    if (nowMs - target.backpressureOverSince >= this.backpressureStallGraceMs) {
      return this.closeStalledClient(ws, target);
    }
    return true;
  }

  private notePostSendBackpressure(ws: WebSocket, client?: ClientSubscriptionState): void {
    if (this.maxSocketBufferedBytes <= 0 || typeof ws.bufferedAmount !== "number") {
      return;
    }
    const target = client ?? this.clients.get(ws);
    if (!target) {
      return;
    }
    const buffered = this.getClientBufferedAmount(ws, target);
    if (buffered > this.maxSocketBufferedBytes && target.backpressureOverSince === null) {
      target.backpressureOverSince = this.now();
      target.backpressureMinBufferedBytes = buffered;
      target.backpressureLastFlushedBytes = this.getClientFlushedBytes(ws, target);
    }
  }

  private sendSerializedFrame(client: ClientSubscriptionState, serialized: string): boolean {
    if (!this.isClientStillAuthorized(client)) {
      return false;
    }
    if (client.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (!this.enforceHardBackpressure(client.ws, client)) {
      return false;
    }
    this.writeToClientSocket(client.ws, serialized, client);
    return true;
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    const client = this.clients.get(ws);
    if (client && !this.isClientStillAuthorized(client)) {
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!this.enforceHardBackpressure(ws, client)) {
      return;
    }
    this.writeToClientSocket(ws, JSON.stringify(frame), client);
  }

  /**
   * Pull-flushes pending UTF-16 slice for a single live message to subscribed clients.
   * Returns true if any client deferred due to backpressure (`ws.bufferedAmount`).
   */
  private flushMessageToClients(entry: LiveStreamEntry, forceIgnoreBackpressure: boolean): boolean {
    const threadClients = this.clientsByLiveThread.get(entry.threadId);
    if (!threadClients || threadClients.size === 0) {
      return false;
    }

    let anyDeferred = false;
    const totalLen = entry.totalLen;
    let cachedStart = -1;
    let cachedEnd = -1;
    let cachedJson = "";

    for (const client of threadClients) {
      if (client.projectId !== entry.projectId || client.ws.readyState !== WebSocket.OPEN) {
        continue;
      }

      const sent = client.sentOff.get(entry.messageId) ?? 0;
      if (sent >= totalLen) {
        continue;
      }

      // Invariant I2: Pull conflation when ws.bufferedAmount exceeds high-water mark
      if (
        !forceIgnoreBackpressure &&
        this.getClientBufferedAmount(client.ws, client) > this.bufferedAmountHighWaterMark
      ) {
        if (this.isClientStillAuthorized(client)) {
          anyDeferred = true;
        }
        continue;
      }

      let cursor = sent;
      while (cursor < totalLen) {
        const desiredEnd =
          this.maxStreamChunkChars !== undefined ? cursor + this.maxStreamChunkChars : totalLen;
        // Invariant I4: Never split a UTF-16 surrogate pair
        const safeEnd = clampUtf16LiveEntryEnd(entry, cursor, desiredEnd);
        if (safeEnd <= cursor) {
          break;
        }
        if (cursor !== cachedStart || safeEnd !== cachedEnd) {
          const slice = sliceLiveEntry(entry, cursor, safeEnd);
          cachedJson = JSON.stringify({
            t: "stream",
            mid: entry.messageId,
            off: cursor,
            text: slice,
          });
          cachedStart = cursor;
          cachedEnd = safeEnd;
        }
        if (!this.sendSerializedFrame(client, cachedJson)) {
          break;
        }
        cursor = safeEnd;
        client.sentOff.set(entry.messageId, cursor);

        if (
          !forceIgnoreBackpressure &&
          cursor < totalLen &&
          this.getClientBufferedAmount(client.ws, client) > this.bufferedAmountHighWaterMark
        ) {
          anyDeferred = true;
          break;
        }
      }
    }

    return anyDeferred;
  }

  private createSnapshotBroadcastCache(): SnapshotBroadcastCache {
    return {
      dbSnapshots: new Map(),
      compactDbSnapshots: new Map(),
      localDirectFrames: new Map(),
      compactLocalDirectFrames: new Map(),
    };
  }

  private readonly avatars?: AvatarStore;
  private folderLocks?: FolderTurnLocks;
  private folderLocksRevision = 1;
  bindFolderLocks(locks: FolderTurnLocks) {
    this.folderLocks = locks;
    locks.onChange = () => this.broadcastLocks();
  }
  private broadcastLocks(clients = this.subscribedClients, advance = true) {
    if (advance) this.folderLocksRevision++;
    if (!clients.size || !this.folderLocks) return;
    try {
      const locks = this.folderLocks.snapshot();
      const repositories = locks.size ? this.mainDb.listActiveProjectRepositories() : [];
      const input = {
        locks,
        repositories,
        activeProjectIds: new Set(repositories.map((r) => r.projectId)),
        visibleRepoIds: new Set(repositories.map((r) => r.id)),
        visibleThreadIds: locks.size
          ? this.mainDb.visibleSpaceThreadIds(
              [...locks.values()].flatMap((lock) =>
                lock.ownerThreadId
                  ? [lock.ownerThreadId, ...lock.waitingThreadIds]
                  : lock.waitingThreadIds,
              ),
            )
          : new Set<string>(),
      };
      for (const client of clients) {
        if (client.pendingSpaceCatalog) continue;
        const authScope = client.authContext.mode === "local" ? "local" : client.authContext.scope;
        this.sendFrame(client.ws, {
          t: "space.folderLocks",
          epoch: this.epoch,
          revision: this.folderLocksRevision,
          byRepoId: projectFolderLocksForClient({ ...input, authScope }),
        });
      }
    } catch (error) {
      console.error("Space lock broadcast failed", error);
    }
  }
  private sidebarFrame(): Extract<ServerFrame, { t: "threadSummaries" }> {
    const { projects, threadSummaries, libraryItems } = this.mainDb.readSidebar();
    return {
      t: "threadSummaries",
      ...this.mainDb.readSpaceCatalogSummaries(),
      projects: Object.values(projects),
      summaries: Object.values(threadSummaries),
      libraryItems,
    };
  }

  private refreshLibrary(result: ExecutedCommandResult): void {
    this.evictHiddenMediaSessions(result.state);
    if (result.events.length === 0) {
      return;
    }
    const affected = new Set<string>();
    for (const event of result.events) {
      affected.add(event.projectId);
    }
    const singleAffectedSameCommand = affected.size === 1 && affected.has(result.command.projectId);
    for (const id of affected) {
      this.deltaHistory.delete(id);
      this.lastSeqByProject.set(
        id,
        singleAffectedSameCommand ? result.seq : this.mainDb.readLatestSeq(id),
      );
    }
    if (this.subscribedClients.size === 0) {
      return;
    }
    const snapshotCache = this.createSnapshotBroadcastCache();
    let serializedSidebar: string | null = null;
    for (const client of Array.from(this.subscribedClients)) {
      if (
        !this.clients.has(client.ws) ||
        !client.subscribed ||
        client.ws.readyState !== WebSocket.OPEN
      ) {
        continue;
      }
      if (affected.has(client.projectId)) {
        const liveThreads: string[] = [];
        for (const id of client.liveThreads) {
          const thread = result.state.threads[id];
          if (thread?.projectId === client.projectId && !isHidden(thread)) {
            liveThreads.push(id);
          }
        }
        this.handleSubscribe(
          client,
          {
            t: "subscribe",
            projectId: client.projectId,
            liveThreads,
            ...(client.excludeArchivedHistory ? { excludeArchivedHistory: true } : {}),
          },
          { snapshotCache },
        );
      } else {
        if (serializedSidebar === null) {
          serializedSidebar = JSON.stringify(this.sidebarFrame());
        }
        this.sendSerializedFrame(client, serializedSidebar);
      }
    }
  }

  private handleCommittedCommand(result: ExecutedCommandResult): void {
    // 移動や非表示の差分だけでは履歴を再構成できない。関係する購読を同じコミットで更新する。
    if (
      result.command.type === "TrashPastArenas" ||
      result.command.type === "TrashArchivedWorkers" ||
      result.command.type === "ManageLibraryItem" ||
      result.command.type === "MoveChat"
    ) {
      this.broadcastLocks();
      this.refreshLibrary(result);
      return;
    }
    const ops = result.ops;
    if (ops.length === 0 && result.prevSeq >= result.seq) {
      return;
    }

    // Invariant I3: Flush remaining stream tail BEFORE emitting `message.completed`,
    // and finalize/delete live buffers so no stream frame can ever follow completion.
    for (const op of ops) {
      if (op.op === "message.completed") {
        const entry = this.liveBuffers.get(op.id);
        if (entry && !entry.completed) {
          this.flushMessageToClients(entry, true);
          entry.completed = true;
        }
        if (entry) {
          this.dirtyLiveBuffers.delete(entry);
        }
        this.liveBuffers.delete(op.id);
        this.markMessageCompleted(op.id);
      } else if (op.op === "message.interrupted") {
        const entry = this.liveBuffers.get(op.id);
        if (entry) {
          entry.completed = true;
          this.dirtyLiveBuffers.delete(entry);
        }
        this.liveBuffers.delete(op.id);
        this.markMessageCompleted(op.id);
      }
    }

    if (this.previewClients.size > 0) {
      for (const client of this.previewClients) {
        if (
          client.preview &&
          !client.preview.isCurrent(result.state, client.projectId, this.dataDir)
        ) {
          this.releasePreview(client);
        }
      }
    }

    const defaultProjectId = result.command.projectId;
    const resolveOpProjectId = (op: ProjectionOp): string | null => {
      switch (op.op) {
        case "circuit.updated":
          return null;
        case "repositories.changed":
          return op.projectId;
        case "project.upserted":
          return op.project.id;
        case "thread.upserted":
          return op.thread.projectId;
        case "turn.upserted":
          return result.state.threads[op.turn.threadId]?.projectId ?? defaultProjectId;
        case "message.started":
          return result.state.threads[op.item.threadId]?.projectId ?? defaultProjectId;
        case "message.modelUpdated":
        case "message.completed":
        case "message.interrupted": {
          const msg = result.state.messages[op.id];
          return (
            (msg ? result.state.threads[msg.threadId]?.projectId : undefined) ?? defaultProjectId
          );
        }
        case "htmlArtifact.presented":
        case "toolCall.upserted":
          return result.state.threads[op.item.threadId]?.projectId ?? defaultProjectId;
        case "privilegedCommand.upserted":
          return op.command.projectId;
        case "permission.upserted":
          return result.state.threads[op.permission.threadId]?.projectId ?? defaultProjectId;
        case "elicitation.upserted":
          return result.state.threads[op.elicitation.threadId]?.projectId ?? defaultProjectId;
        case "btw.spawned":
        case "btw.updated":
          return (
            result.state.threads[op.chip.threadId]?.projectId ??
            result.state.threads[op.chip.workerThreadId]?.projectId ??
            defaultProjectId
          );
        case "task.upserted":
          return op.task.projectId;
        case "arena.upserted":
          return op.arena.projectId;
        case "failover.upserted":
          return op.suggestion.projectId;
        case "pr.created":
          return result.state.threads[op.pr.threadId]?.projectId ?? defaultProjectId;
        case "worktree.created":
          return result.state.threads[op.worktree.threadId]?.projectId ?? defaultProjectId;
        case "worktree.removed":
        case "conflicts.updated":
        case "inbox.summaryUpdated":
          return result.state.threads[op.threadId]?.projectId ?? defaultProjectId;
        case "context.docUpdated":
          return op.doc.projectId;
        case "context.entryAppended":
          return op.entry.projectId;
        case "context.curated":
          return op.change.proposal.projectId;
        case "context.curationProposalUpserted":
        case "context.proposalUpserted":
          return op.proposal.projectId;
        case "coordinator.violationRecorded":
          return op.violation.projectId;
        case "verificationSpec.upserted":
          return op.spec.projectId;
        case "verificationRun.upserted":
          return op.run.projectId;
        case "reviewVerdict.recorded":
          return op.verdict.projectId;
        case "decision.upserted":
          return op.decision.projectId ?? CHAT_SCOPE;
        case "plan.upserted":
          return op.plan.projectId;
        case "integrationTrain.upserted":
          return op.train.projectId;
        case "workspaceVerificationRun.upserted":
          return op.run.projectId;
        case "mediaArtifact.recorded":
        case "mediaArtifact.evicted":
          return op.projectId ?? CHAT_SCOPE;
        default:
          return defaultProjectId;
      }
    };

    const opsByProject = new Map<string, ProjectionOp[]>();
    const globalCircuitOps: ProjectionOp[] = [];
    for (const op of ops) {
      const targetProj = resolveOpProjectId(op);
      if (targetProj === null) {
        globalCircuitOps.push(op);
        continue;
      }
      const list = opsByProject.get(targetProj) ?? [];
      list.push(op);
      opsByProject.set(targetProj, list);
    }

    if (globalCircuitOps.length > 0) {
      const targetProjects = new Set<string>([
        defaultProjectId,
        ...opsByProject.keys(),
        ...Object.keys(result.state.projects),
      ]);
      for (const client of this.clients.values()) {
        if (client.subscribed && client.ws.readyState === WebSocket.OPEN && client.projectId) {
          targetProjects.add(client.projectId);
        }
      }
      for (const projId of targetProjects) {
        const list = opsByProject.get(projId) ?? [];
        opsByProject.set(projId, [...globalCircuitOps, ...list]);
      }
    }

    if (opsByProject.size === 0 && result.prevSeq < result.seq) {
      opsByProject.set(defaultProjectId, []);
    }

    const singleProjectSameCommand = opsByProject.size === 1 && opsByProject.has(defaultProjectId);
    const firstCommitSeq = Math.max(1, result.seq - Math.max(0, result.events.length - 1));
    let snapshotCache: SnapshotBroadcastCache | undefined;

    for (const [projId, projOps] of opsByProject.entries()) {
      const projSeq = singleProjectSameCommand ? result.seq : this.mainDb.readLatestSeq(projId);
      const trackedPrevSeq = this.lastSeqByProject.get(projId);
      const projPrevSeq =
        projId === defaultProjectId
          ? result.prevSeq
          : this.mainDb.readLatestSeqBefore(projId, firstCommitSeq);

      if (projPrevSeq !== undefined && projPrevSeq < projSeq) {
        let history = this.deltaHistory.get(projId);
        if (history) {
          this.deltaHistory.delete(projId);
        } else {
          history = [];
        }
        history.push({
          projectId: projId,
          prevSeq: projPrevSeq,
          seq: projSeq,
          ops: projOps,
        });
        if (history.length >= MAX_DELTA_REPLAY_BATCH * 2) {
          history.splice(0, history.length - MAX_DELTA_REPLAY_BATCH);
        }
        this.deltaHistory.set(projId, history);
        while (this.deltaHistory.size > MAX_DELTA_HISTORY_PROJECTS) {
          const oldestProjectId = this.deltaHistory.keys().next().value;
          if (oldestProjectId === undefined) {
            break;
          }
          this.deltaHistory.delete(oldestProjectId);
        }
      }
      this.lastSeqByProject.set(projId, Math.max(trackedPrevSeq ?? 0, projSeq));

      let hasMessageLifecycleOp = false;
      for (const op of projOps) {
        if (op.op === "message.started" && op.item.status === "streaming") {
          this.registerLiveMessage(op.item.id, projId, op.item.threadId, op.item.turnId);
          hasMessageLifecycleOp = true;
        } else if (op.op === "message.completed" || op.op === "message.interrupted") {
          hasMessageLifecycleOp = true;
        }
      }

      // If any client was subscribed to empty "" before any project existed and a project was just created,
      // attach them to the newly created project automatically so they receive the delta seamlessly.
      if (result.command.type === "CreateProject" && projId === defaultProjectId) {
        const emptyClients = this.clientsByProject.get("");
        if (emptyClients && emptyClients.size > 0) {
          for (const client of Array.from(emptyClients)) {
            if (!this.clients.has(client.ws) || client.ws.readyState !== WebSocket.OPEN) {
              continue;
            }
            if (!this.isClientStillAuthorized(client)) {
              continue;
            }
            const nextThreads = new Set(client.liveThreads);
            nextThreads.add(result.command.primaryThreadId);
            this.updateClientSubscription(client, true, projId, nextThreads);
          }
        }
      }

      const projectClients = this.clientsByProject.get(projId);
      if (!projectClients || projectClients.size === 0) {
        continue;
      }

      let serializedDelta: string | null = null;
      const canSendDelta = projPrevSeq !== undefined && projPrevSeq < projSeq;

      for (const client of projectClients) {
        if (client.ws.readyState !== WebSocket.OPEN) {
          continue;
        }

        if (canSendDelta && client.lastSentSeq === projPrevSeq) {
          if (serializedDelta === null) {
            const deltaFrame: ServerFrame = {
              t: "delta",
              prevSeq: projPrevSeq,
              seq: projSeq,
              ops: projOps,
            };
            serializedDelta = JSON.stringify(deltaFrame);
          }
          if (!this.sendSerializedFrame(client, serializedDelta)) {
            continue;
          }
          client.lastSentSeq = projSeq;

          if (hasMessageLifecycleOp) {
            for (const op of projOps) {
              if (op.op === "message.started" && op.item.status === "streaming") {
                client.sentOff.set(op.item.id, op.item.text.length);
              } else if (op.op === "message.completed" || op.op === "message.interrupted") {
                client.sentOff.delete(op.id);
              }
            }
          }
        } else if (client.lastSentSeq < projSeq) {
          snapshotCache ??= this.createSnapshotBroadcastCache();
          const snap = this.buildSerializedSnapshotFrame(
            client,
            projId,
            undefined,
            snapshotCache,
            undefined,
            client.excludeArchivedHistory === true,
            client.liveThreads,
          );
          if (!this.sendSerializedFrame(client, snap.json)) {
            continue;
          }
          client.lastSentSeq = snap.seq;
          this.lastSeqByProject.set(
            projId,
            Math.max(this.lastSeqByProject.get(projId) ?? 0, snap.seq),
          );
          client.sentOff.clear();
          for (const [mid, len] of snap.streamingLengths) {
            client.sentOff.set(mid, len);
          }
          this.replayReadiness(client);
        }
      }
    }

    if (this.subscribedClients.size === 0) {
      return;
    }

    if (ops.some((op) => op.op === "repositories.changed" || op.op === "arena.upserted")) {
      const sidebar = JSON.stringify(this.sidebarFrame());
      for (const client of this.subscribedClients) this.sendSerializedFrame(client, sidebar);
    }
    if (
      ops.some(
        (op) =>
          op.op === "repositories.changed" ||
          op.op === "thread.upserted" ||
          op.op === "project.upserted",
      )
    )
      this.broadcastLocks();
    const summaryThreadIdsByProject = new Map<string, Set<string>>();
    const addSummaryThread = (projectId: string, threadId: string) => {
      let set = summaryThreadIdsByProject.get(projectId);
      if (!set) {
        set = new Set();
        summaryThreadIdsByProject.set(projectId, set);
      }
      set.add(threadId);
    };
    const upsertedProjects = new Map<string, Project>();
    for (const op of ops) {
      if (op.op === "thread.upserted") {
        addSummaryThread(op.thread.projectId, op.thread.id);
      } else if (op.op === "turn.upserted") {
        addSummaryThread(
          result.state.threads[op.turn.threadId]?.projectId ?? defaultProjectId,
          op.turn.threadId,
        );
      } else if (op.op === "privilegedCommand.upserted") {
        addSummaryThread(op.command.projectId, op.command.threadId);
      } else if (op.op === "permission.upserted") {
        addSummaryThread(
          result.state.threads[op.permission.threadId]?.projectId ?? defaultProjectId,
          op.permission.threadId,
        );
      } else if (op.op === "htmlArtifact.presented" && op.item.kind === "interactive") {
        addSummaryThread(op.item.projectId, op.item.threadId);
      } else if (op.op === "elicitation.upserted") {
        addSummaryThread(
          result.state.threads[op.elicitation.threadId]?.projectId ?? defaultProjectId,
          op.elicitation.threadId,
        );
      } else if (op.op === "conflicts.updated") {
        addSummaryThread(
          result.state.threads[op.threadId]?.projectId ?? defaultProjectId,
          op.threadId,
        );
      } else if (op.op === "worktree.created") {
        addSummaryThread(
          result.state.threads[op.worktree.threadId]?.projectId ?? defaultProjectId,
          op.worktree.threadId,
        );
      } else if (op.op === "worktree.removed") {
        addSummaryThread(
          result.state.threads[op.threadId]?.projectId ?? defaultProjectId,
          op.threadId,
        );
      } else if (op.op === "project.upserted") {
        upsertedProjects.set(op.project.id, op.project);
      }
    }

    if (summaryThreadIdsByProject.size > 0 || upsertedProjects.size > 0) {
      const affectedProjectIds = new Set<string>([
        ...summaryThreadIdsByProject.keys(),
        ...upsertedProjects.keys(),
      ]);
      const recipientClients: ClientSubscriptionState[] = [];
      const neededProjects = new Set<string>();
      for (const client of this.subscribedClients) {
        if (client.ws.readyState !== WebSocket.OPEN) {
          continue;
        }
        let clientNeedsCrossProjectUpdate = false;
        for (const affectedProjId of affectedProjectIds) {
          if (client.projectId !== affectedProjId) {
            clientNeedsCrossProjectUpdate = true;
            neededProjects.add(affectedProjId);
          }
        }
        if (clientNeedsCrossProjectUpdate) {
          recipientClients.push(client);
        }
      }
      if (recipientClients.length === 0) {
        return;
      }

      const neededThreadIds: string[] = [];
      for (const projId of neededProjects) {
        const ids = summaryThreadIdsByProject.get(projId);
        if (ids) {
          for (const id of ids) {
            neededThreadIds.push(id);
          }
        }
      }
      const summaries =
        neededThreadIds.length > 0 ? this.mainDb.readThreadSummariesByIds(neededThreadIds) : [];
      const projects = Array.from(upsertedProjects.values());
      if (summaries.length > 0 || projects.length > 0) {
        if (affectedProjectIds.size === 1) {
          const onlyAffectedProjectId = affectedProjectIds.values().next().value;
          const serializedSummaries = JSON.stringify({
            t: "threadSummaries",
            ...this.mainDb.readSpaceCatalogSummaries(),
            summaries,
            ...(projects.length > 0 ? { projects } : {}),
          } satisfies ServerFrame);
          for (const client of recipientClients) {
            if (client.projectId !== onlyAffectedProjectId) {
              this.sendSerializedFrame(client, serializedSummaries);
            }
          }
        } else {
          const serializedByExcludedProject = new Map<string, string | null>();
          for (const client of recipientClients) {
            const excludedProj = client.projectId;
            let serialized = serializedByExcludedProject.get(excludedProj);
            if (serialized === undefined) {
              const filteredSummaries = summaries.filter((s) => s.projectId !== excludedProj);
              const filteredProjects = projects.filter((p) => p.id !== excludedProj);
              serialized =
                filteredSummaries.length > 0 || filteredProjects.length > 0
                  ? JSON.stringify({
                      t: "threadSummaries",
                      ...this.mainDb.readSpaceCatalogSummaries(),
                      summaries: filteredSummaries,
                      ...(filteredProjects.length > 0 ? { projects: filteredProjects } : {}),
                    } satisfies ServerFrame)
                  : null;
              serializedByExcludedProject.set(excludedProj, serialized);
            }
            if (serialized !== null) {
              this.sendSerializedFrame(client, serialized);
            }
          }
        }
      }
    }
  }

  private async listDirectory(
    client: ClientSubscriptionState,
    parsed: Extract<ClientFrame, { t: "requestRepositoryDirectory" }>,
  ) {
    const path = resolve(homedir(), parsed.path);
    const entries = await readdir(path, { withFileTypes: true }).catch(() => null);
    let isRepository = false;
    const folders: { name: string; path: string }[] = [];
    if (entries !== null) {
      const symlinks: Array<{ readonly name: string; readonly target: string }> = [];
      for (const entry of entries) {
        const name = entry.name;
        if (name === ".git") {
          isRepository = true;
          continue;
        }
        if (name.charCodeAt(0) === 46 /* '.' */) {
          continue;
        }
        if (entry.isDirectory()) {
          folders.push({ name, path: resolve(path, name) });
        } else if (entry.isSymbolicLink()) {
          symlinks.push({ name, target: resolve(path, name) });
        }
      }
      if (symlinks.length > 0) {
        await runWithConcurrency(symlinks, 8, async (link) => {
          if ((await stat(link.target).catch(() => null))?.isDirectory()) {
            folders.push({ name: link.name, path: link.target });
          }
        });
      }
      folders.sort((a, b) => DIR_NAME_COLLATOR.compare(a.name, b.name));
    }
    this.sendFrame(client.ws, {
      t: "repositoryDirectory",
      requestId: parsed.requestId,
      directory: entries
        ? {
            path,
            parent: dirname(path) === path ? null : dirname(path),
            isRepository,
            folders,
          }
        : null,
    });
  }

  private async handlePickRepositoryDirectories(
    client: ClientSubscriptionState,
    parsed: Extract<ClientFrame, { t: "requestPickRepositoryDirectories" }>,
  ) {
    if (client.authContext.mode !== "local") {
      this.sendFrame(client.ws, {
        t: "repositoryDirectoryPickResult",
        requestId: parsed.requestId,
        supported: false,
        cancelled: true,
        paths: [],
      });
      return;
    }
    if (this.pickingNativeDirectories) {
      this.sendFrame(client.ws, {
        t: "repositoryDirectoryPickResult",
        requestId: parsed.requestId,
        supported: false,
        cancelled: true,
        paths: [],
        reason: "busy",
      });
      return;
    }
    this.pickingNativeDirectories = true;
    try {
      const result = await this.pickNativeDirectoriesHandler({
        ...(parsed.defaultPath !== undefined ? { defaultPath: parsed.defaultPath } : {}),
        ...(parsed.multiple !== undefined ? { multiple: parsed.multiple } : {}),
      });
      this.sendFrame(client.ws, {
        t: "repositoryDirectoryPickResult",
        requestId: parsed.requestId,
        supported: result.supported,
        cancelled: result.cancelled,
        paths: result.paths,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
    } catch {
      this.sendFrame(client.ws, {
        t: "repositoryDirectoryPickResult",
        requestId: parsed.requestId,
        supported: false,
        cancelled: true,
        paths: [],
        reason: "error",
      });
    } finally {
      this.pickingNativeDirectories = false;
    }
  }

  private handleClientRawMessage(client: ClientSubscriptionState, raw: WebSocket.RawData): void {
    const text =
      typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (!isClientFrame(parsed)) {
      return;
    }

    if (!this.isClientStillAuthorized(client)) {
      return;
    }

    if (parsed.t === "command") {
      const payload = (parsed as { readonly payload?: unknown }).payload;
      if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload) ||
        typeof (payload as { readonly type?: unknown }).type !== "string"
      ) {
        this.sendFrame(client.ws, {
          t: "command.error",
          commandId: parsed.commandId,
          code: "INVALID_COMMAND",
          message: "Malformed command frame: payload must be an object with a string type",
        });
        return;
      }
      if (!Object.hasOwn(REMOTE_COMMAND_ACCESS, parsed.payload.type)) {
        this.sendFrame(client.ws, {
          t: "command.error",
          commandId: parsed.commandId,
          code: "UNSUPPORTED_COMMAND",
          message: `Unsupported command "${parsed.payload.type}". Restart the AnyProjects daemon to finish updating.`,
        });
        return;
      }
    }

    if (!isClientFrameAllowedForAuthContext(parsed, client.authContext, client.deliveryTransport)) {
      if (parsed.t === "command") {
        this.sendFrame(client.ws, {
          t: "command.error",
          commandId: parsed.commandId,
          code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
          message: `Command ${parsed.payload.type} is not allowed for remote scope "${client.authContext.scope}"`,
        });
      } else if (parsed.t === "saveSurfaceDraft") {
        this.sendFrame(client.ws, {
          t: "surfaceDraft",
          requestId: parsed.requestId,
          ok: false,
          code: "FORBIDDEN",
        });
      } else if (parsed.t === "attachment") {
        this.sendFrame(client.ws, {
          t: "attachment.result",
          requestId: parsed.requestId,
          error: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        });
      } else if (parsed.t === "privileged.request") {
        this.sendFrame(client.ws, {
          t: "privileged.result",
          requestId: parsed.requestId,
          ok: false,
          failure: "forbidden",
        });
      } else if (parsed.t === "engineAuth.request") {
        this.sendFrame(client.ws, {
          t: "engineAuth.result",
          requestId: parsed.requestId,
          ok: false,
          failure: "forbidden",
        });
      } else if (parsed.t === "filePreview.request") {
        this.sendFrame(client.ws, {
          t: "filePreview.result",
          requestId: parsed.requestId,
          result:
            parsed.action.kind === "open"
              ? { kind: "unavailable", reason: "forbidden" }
              : { kind: "unavailable" },
        });
      } else if (parsed.t === "requestPickRepositoryDirectories") {
        this.sendFrame(client.ws, {
          t: "repositoryDirectoryPickResult",
          requestId: parsed.requestId,
          supported: false,
          cancelled: true,
          paths: [],
        });
      } else if (parsed.t === "requestProjectInstructions") {
        this.sendFrame(client.ws, {
          t: "projectInstructions",
          requestId: parsed.requestId,
          ok: false,
          code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        });
      }
      return;
    }

    switch (parsed.t) {
      case "attachment":
        if (this.attachments)
          void this.attachments.request(client, parsed).then((reply) => {
            if (this.isClientStillAuthorized(client)) this.sendFrame(client.ws, reply);
          });
        break;
      case "resolveMcpReadiness": {
        const pending = this.readiness.get(parsed.threadId);
        if (
          pending?.frame.turnId === parsed.turnId &&
          pending.frame.phase === "timed_out" &&
          pending.frame.attempt === parsed.attempt &&
          pending.choose &&
          client.liveThreads.has(parsed.threadId) &&
          client.projectId === pending.projectId
        ) {
          this.readiness.delete(parsed.threadId);
          pending.choose(parsed.action);
        }
        return;
      }
      case "requestAntigravityMcpStatus":
      case "updateAntigravityMcpInheritance": {
        const service = this.antigravityMcp;
        if (!service) return;
        const { requestId } = parsed;
        void service
          .request(parsed.t === "updateAntigravityMcpInheritance" ? parsed : undefined)
          .then(
            (status) => {
              if (this.isClientStillAuthorized(client))
                this.sendFrame(client.ws, { t: "antigravityMcpStatus", requestId, status });
            },
            () => {
              if (this.isClientStillAuthorized(client))
                this.sendFrame(client.ws, {
                  t: "antigravityMcpStatus",
                  requestId,
                  error: "PROFILE_UNAVAILABLE",
                  status: {
                    mode: "default_user",
                    sourceState: "invalid",
                    profileState: "invalid",
                    customConfigProtected: true,
                    canUnlink: false,
                    inheritedServerNames: [],
                    sourceServers: [],
                  },
                });
            },
          );
        return;
      }
      case "privileged.request":
        void this.handlePrivileged(client, parsed);
        return;
      case "engineAuth.request":
        void this.handleEngineAuth(client, parsed);
        return;
      case "filePreview.request":
        this.handleFilePreview(client, parsed);
        break;
      case "requestRepositoryDirectory": {
        void this.listDirectory(client, parsed);
        break;
      }
      case "requestPickRepositoryDirectories": {
        void this.handlePickRepositoryDirectories(client, parsed);
        break;
      }
      case "requestModelCatalog":
        void this.handleModelCatalog(client, parsed);
        break;
      case "requestCommandCatalog":
        void this.handleCommandCatalog(client, parsed);
        break;
      case "requestEngineUsage":
        void this.handleEngineUsage(client, parsed);
        break;
      case "requestRoutingOutcomes":
        this.handleRoutingOutcomes(client, parsed);
        break;
      case "subscribe":
        this.handleSubscribe(client, parsed);
        break;
      case "requestBody":
        this.handleRequestBody(client, parsed.mid);
        break;
      case "requestSurfaceDraft":
      case "saveSurfaceDraft": {
        const { projectId, threadId, requestId } = parsed;
        const failure = { t: "surfaceDraft", requestId, ok: false } as const;
        const thread = this.commandQueue.getState().threads[threadId];
        if (
          !client.subscribed ||
          client.projectId !== projectId ||
          thread?.projectId !== projectId ||
          !this.clients.has(client.ws) ||
          !this.isClientStillAuthorized(client) ||
          this.hiddenThread(threadId)
        ) {
          this.sendFrame(client.ws, { ...failure, code: "NOT_FOUND" });
        } else if (
          parsed.t === "saveSurfaceDraft" &&
          this.commandQueue.getLatestTurnForThread(threadId)?.trustLevel === "untrusted"
        ) {
          this.sendFrame(client.ws, { ...failure, code: "FORBIDDEN" });
        } else {
          this.sendFrame(client.ws, this.mainDb.surfaceDraft(parsed));
        }
        break;
      }
      case "requestHtmlArtifact":
        void this.handleHtmlArtifact(client, parsed);
        break;
      case "requestThreadHistory":
        this.handleRequestThreadHistory(client, parsed);
        break;
      case "requestTimelinePage":
        this.handleRequestTimelinePage(client, parsed);
        break;
      case "requestVerificationCatalog":
      case "requestVerificationArtifact":
        void this.handleVerification(client, parsed);
        break;
      case "requestProjectInstructions":
        void this.handleProjectInstructions(client, parsed);
        break;
      case "requestArenaPreview":
        void this.handlePreview(client, parsed);
        break;
      case "releaseArenaPreview":
        if (client.preview?.requestId === parsed.requestId) this.releasePreview(client);
        break;
      case "requestReviewGuide":
      case "requestReviewGuideFile":
        void this.handleReviewGuide(client, parsed);
        return;
      case "requestDiff":
        void this.handleRequestDiff(client, parsed.threadId, parsed.requestId);
        break;
      case "clientPresence":
        client.foreground = parsed.foreground;
        break;
      case "media.issueTicket":
        void this.handleMediaIssueTicket(client, parsed);
        break;
      case "media.open":
        void this.handleMediaOpen(client, parsed);
        break;
      case "media.readChunk":
        this.handleMediaReadChunk(client, parsed);
        break;
      case "media.close":
        this.handleMediaClose(client, parsed);
        break;
      case "media.listHistory":
        void this.handleMediaListHistory(client, parsed);
        break;
      case "command":
        void this.handleClientCommand(client, parsed.commandId, parsed.payload);
        break;
    }
  }

  setPrivilegedCommandService(service: PrivilegedCommandService) {
    this.privileged = service;
  }
  notifyPrivileged(owner: string, session: PrivilegedSessionView) {
    for (const target of this.clients.values()) {
      if (this.secretOwner(target) === owner)
        this.sendFrame(target.ws, { t: "privileged.session", session });
    }
  }
  private async handlePrivileged(
    client: ClientSubscriptionState,
    { requestId, action }: PrivilegedRequestFrame,
  ) {
    const owner = this.secretOwner(client);
    let result: PrivilegedResult = { ok: false, failure: "forbidden" };
    if (owner && !this.safeMode.active) {
      result = this.privileged?.supported
        ? await this.privileged
            .handle(owner, action, () => this.secretOwner(client) === owner)
            .catch((): PrivilegedResult => ({ ok: false, failure: "input_unavailable" }))
        : { ok: false, failure: "unsupported" };
    }
    if (this.clients.get(client.ws) !== client || (owner && this.secretOwner(client) !== owner))
      return;
    this.sendFrame(client.ws, { t: "privileged.result", requestId, ...result });
  }
  setEngineLogin(service: EngineLoginService) {
    this.engineLogin = service;
  }

  private fullDevice(deviceId: string) {
    this.deviceContextCache.delete(deviceId);
    return this.resolveActiveRemoteContext(deviceId)?.scope === "full";
  }

  private secretOwner(client: ClientSubscriptionState) {
    const ctx = client.authContext;
    if (ctx.mode === "local") return client.deliveryTransport === "local" ? "local" : null;
    if (client.deliveryTransport !== "e2ee" || ctx.scope !== "full") return null;
    if (!this.fullDevice(ctx.deviceId)) {
      this.privileged?.revoke(`device:${ctx.deviceId}`);
      this.engineLogin?.revoke(`device:${ctx.deviceId}`);
      return null;
    }
    return `device:${ctx.deviceId}`;
  }

  notifyEngineLogin(owner: string, session: EngineLoginView) {
    for (const target of this.clients.values()) {
      if (this.secretOwner(target) === owner)
        this.sendFrame(target.ws, { t: "engineAuth.session", session });
    }
  }

  private async handleEngineAuth(
    client: ClientSubscriptionState,
    { requestId, action }: Extract<ClientFrame, { t: "engineAuth.request" }>,
  ) {
    const owner = this.secretOwner(client);
    const ctx = client.authContext;
    let result: EngineAuthResult = { ok: false, failure: "forbidden" };
    if (owner && !this.safeMode.active) {
      result = this.engineLogin
        ? await this.engineLogin
            .request(owner, ctx.mode === "local" ? "local" : ctx.deviceName, action)
            .catch((): EngineAuthResult => ({ ok: false, failure: "input_unavailable" }))
        : { ok: false, failure: "unsupported" };
    }
    if (this.clients.get(client.ws) !== client) return;
    if (owner && this.secretOwner(client) !== owner) return;
    this.sendFrame(client.ws, { t: "engineAuth.result", requestId, ...result });
  }

  private notifyFilePreviewRevoked(deviceId: string, id: string): void {
    for (const target of this.clientsByDeviceId.get(deviceId) ?? []) {
      if (target.deliveryTransport === "e2ee")
        this.sendFrame(target.ws, { t: "filePreview.revoked", id });
    }
  }

  private handleFilePreview(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "filePreview.request" }>,
  ): void {
    const respond = (result: FilePreviewResult) =>
      this.sendFrame(client.ws, { t: "filePreview.result", requestId: frame.requestId, result });
    const unavailable = () => respond({ kind: "unavailable" });
    const { action } = frame;
    const projectId = client.projectId;
    const state = this.commandQueue.getState();
    const project = state.projects[projectId];
    const ctx = client.authContext;
    const canReadRemote = () =>
      ctx.mode === "remote" &&
      client.deliveryTransport === "e2ee" &&
      ctx.scope === "full" &&
      client.foreground &&
      this.resolveActiveRemoteContext(ctx.deviceId)?.scope === "full";
    if (action.kind === "open") {
      const allowed = () => {
        const current = this.commandQueue.getState().projects[projectId];
        return (
          client.subscribed &&
          client.projectId === projectId &&
          action.projectId === projectId &&
          projectId !== CHAT_SCOPE &&
          current &&
          !isHidden(current) &&
          (ctx.mode === "local" ? client.deliveryTransport === "local" : canReadRemote())
        );
      };
      const forbidden = { kind: "unavailable", reason: "forbidden" } as const;
      if (!allowed()) return void respond(forbidden);
      if (client.pendingFilePreviews >= MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT)
        return void unavailable();
      client.pendingFilePreviews++;
      void readDirectFilePreview(state, action, this.dataDir, this.mainDb)
        .finally(() => {
          client.pendingFilePreviews--;
        })
        .then(
          (result) => respond(allowed() ? result : forbidden),
          () => respond(forbidden),
        );
      return;
    }
    if (
      !client.subscribed ||
      !project ||
      projectId === CHAT_SCOPE ||
      isHidden(project) ||
      ("projectId" in action && action.projectId !== projectId)
    ) {
      unavailable();
      return;
    }

    const roots = [
      ...Object.values(state.repositories)
        .filter((repo) => repo.projectId === projectId)
        .map((repo) => repo.rootPath),
      ...Object.values(state.worktrees)
        .filter((worktree) => {
          const thread = state.threads[worktree.threadId];
          return (
            thread?.projectId === projectId &&
            !isHidden(thread) &&
            state.repositories[worktree.repoId]?.projectId === projectId
          );
        })
        .map((worktree) => worktree.worktreePath),
    ];

    if (ctx.mode === "remote") {
      if (!canReadRemote()) {
        unavailable();
        return;
      }
      const files = this.sharedFiles
        .list(projectId, ctx.deviceId)
        .filter((file) => isAllowedSharedFilePath(file.path, roots));
      if (action.kind === "list") {
        respond({ kind: "list", files });
      } else if (action.kind === "read" && files.some((file) => file.id === action.id)) {
        const file = this.sharedFiles.read(action.id, projectId, ctx.deviceId);
        if (!file) unavailable();
        else respond({ kind: "read", file });
      } else {
        unavailable();
      }
      return;
    }

    if (client.deliveryTransport !== "local") {
      unavailable();
      return;
    }
    switch (action.kind) {
      case "list":
        respond({ kind: "list", files: this.sharedFiles.list(projectId) });
        break;
      case "share": {
        const device = this.mainDb.getDeviceToken(action.deviceId);
        if (
          device?.authMethod !== "e2ee_key" ||
          this.resolveActiveRemoteContext(action.deviceId)?.scope !== "full" ||
          !isAllowedSharedFilePath(action.path, roots)
        ) {
          unavailable();
          return;
        }
        const shared = this.sharedFiles.share(action);
        if (!shared) unavailable();
        else if (shared === "limit") respond({ kind: "limit" });
        else {
          if (shared.replacedId) this.notifyFilePreviewRevoked(action.deviceId, shared.replacedId);
          respond({ kind: "share", file: shared.file });
        }
        break;
      }
      case "revoke": {
        const revoked = this.sharedFiles.revoke(action.id, projectId);
        if (!revoked) {
          unavailable();
          return;
        }
        this.notifyFilePreviewRevoked(revoked.deviceId, revoked.id);
        respond({ kind: "revoked" });
        break;
      }
      case "read":
        unavailable();
        break;
    }
  }

  private async handleModelCatalog(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "requestModelCatalog" }>,
  ) {
    if (!client.subscribed) return;
    const project = client.projectId;
    const threadId = frame.threadId;
    const inScope = () =>
      client.projectId === project &&
      (!threadId ||
        (this.commandQueue.getState().threads[threadId]?.projectId === project &&
          !this.hiddenThread(threadId)));
    if (!inScope()) return;
    const catalog =
      (await this.getModelCatalog?.(frame.engine, threadId, frame.forceRefresh).catch(() => ({
        [frame.engine]: { models: [], fetchFailed: true },
      }))) ?? {};
    if (this.clients.has(client.ws) && inScope()) {
      this.sendFrame(client.ws, { t: "modelCatalog", requestId: frame.requestId, catalog });
    }
  }

  private async handleEngineUsage(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "requestEngineUsage" }>,
  ): Promise<void> {
    if (!client.subscribed) return;
    const allowSubprocessProbe =
      client.authContext.mode === "local" || client.authContext.scope === "full";
    const usage =
      frame.refresh === true && this.refreshEngineUsage
        ? await this.refreshEngineUsage({
            refresh: true,
            ...(frame.force !== undefined ? { force: frame.force } : {}),
            ...(frame.engine ? { engine: frame.engine } : {}),
            allowSubprocessProbe,
          }).catch(() => this.getEngineUsageSnapshot?.())
        : this.getEngineUsageSnapshot?.();
    if (!usage || !this.clients.has(client.ws)) {
      return;
    }
    this.sendFrame(client.ws, { t: "engineUsage", requestId: frame.requestId, usage });
  }

  private handleRoutingOutcomes(
    client: ClientSubscriptionState,
    { requestId, projectId }: Extract<ClientFrame, { t: "requestRoutingOutcomes" }>,
  ): void {
    const { projects, routingOutcomes } = this.commandQueue.getState();
    const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
    const allowed =
      !isReservedScope(projectId) &&
      client.subscribed &&
      client.projectId === projectId &&
      project !== undefined &&
      !isHidden(project);
    this.sendFrame(client.ws, {
      t: "routingOutcomes",
      requestId,
      projectId,
      summary: allowed
        ? summarizeRecentRoutingOutcomes(Object.values(routingOutcomes), projectId)
        : null,
    });
  }

  private async handleCommandCatalog(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "requestCommandCatalog" }>,
  ) {
    if (!client.subscribed) return;
    const project = client.projectId;
    const threadId = frame.threadId;
    const inScope = () =>
      client.projectId === project &&
      (!threadId ||
        (this.commandQueue.getState().threads[threadId]?.projectId === project &&
          !this.hiddenThread(threadId)));
    if (!inScope()) return;
    const catalog =
      (await this.getCommandCatalog?.(frame.engine, project, threadId).catch(() => ({}))) ?? {};
    if (this.clients.has(client.ws) && inScope()) {
      this.sendFrame(client.ws, { t: "commandCatalog", requestId: frame.requestId, catalog });
    }
  }

  private releasePreview(client: ClientSubscriptionState): void {
    this.previewClients.delete(client);
    client.preview?.close();
    client.preview = null;
  }

  private async handleVerification(
    client: ClientSubscriptionState,
    frame: Extract<
      ClientFrame,
      { t: "requestVerificationCatalog" | "requestVerificationArtifact" }
    >,
  ) {
    const { projectId } = client;
    if (!client.subscribed || projectId === CHAT_SCOPE) return;
    const resolve = () => verificationRoot(this.commandQueue.getState(), projectId, frame);
    const target = await resolve();
    const { requestId } = frame;
    const respond = async (response: ServerFrame) => {
      const current = await resolve();
      if (
        client.subscribed &&
        client.projectId === projectId &&
        client.ws.readyState === WebSocket.OPEN &&
        current?.root === target?.root &&
        current?.repoId === target?.repoId
      )
        this.sendFrame(client.ws, response);
    };
    if (frame.t === "requestVerificationCatalog" && target) {
      const catalog = await scanCatalog(target).catch(() => null);
      if (catalog) {
        await respond({ t: "verificationCatalog", requestId, catalog });
        return;
      }
    }
    const path = frame.t === "requestVerificationArtifact" ? frame.path : "";
    const content = target && path ? await readArtifact(target.root, path).catch(() => null) : null;
    await respond({
      t: "verificationArtifact",
      requestId,
      path,
      content,
      ...(content === null && { error: "Verification unavailable" }),
    });
  }

  private async handleProjectInstructions(
    client: ClientSubscriptionState,
    { requestId, projectId }: Extract<ClientFrame, { t: "requestProjectInstructions" }>,
  ) {
    const lookup = () =>
      !isReservedScope(projectId) &&
      client.subscribed &&
      client.projectId === projectId &&
      this.clients.has(client.ws) &&
      this.isClientStillAuthorized(client)
        ? instructionRepositories(this.commandQueue.getState(), projectId)
        : null;
    const repositories = lookup();
    if (repositories && client.scanningInstructions) {
      this.sendFrame(client.ws, { t: "projectInstructions", requestId, ok: false, code: "BUSY" });
      return;
    }
    if (repositories) {
      client.scanningInstructions = true;
      const results = await scanProjectInstructions(repositories, this.dataDir)
        .catch(() => null)
        .finally(() => {
          client.scanningInstructions = false;
        });
      // 走査中の購読変更、ゴミ箱への移動、接続解除、端末失効も反映する。
      const current = lookup();
      if (results && current) {
        const unchanged = (repoId: string) => {
          const rootPath = repositories.find((repo) => repo.id === repoId)?.rootPath;
          return current.some((repo) => repo.id === repoId && repo.rootPath === rootPath);
        };
        this.sendFrame(client.ws, {
          t: "projectInstructions",
          requestId,
          ok: true,
          projectId,
          repositories: results.filter(({ repoId }) => unchanged(repoId)),
        });
        return;
      }
    }
    if (this.clients.has(client.ws) && this.isClientStillAuthorized(client))
      this.sendFrame(client.ws, {
        t: "projectInstructions",
        requestId,
        ok: false,
        code: "NOT_FOUND",
      });
  }

  private async handlePreview(
    client: ClientSubscriptionState,
    { arenaId, requestId }: Extract<ClientFrame, { t: "requestArenaPreview" }>,
  ): Promise<void> {
    if (!client.subscribed) return;
    this.releasePreview(client);
    const candidates = previewCandidates(
      this.commandQueue.getState(),
      client.projectId,
      arenaId,
      this.dataDir,
    );
    const session = new ArenaPreviewSession(requestId, arenaId, candidates);
    client.preview = session;
    this.previewClients.add(client);
    const previews = await (client.authContext.mode === "remote"
      ? buildInlineArenaPreviews(candidates, () => client.preview !== session)
      : session.start()
    ).catch(() => {
      session.close();
      return [];
    });
    if (client.preview !== session || client.ws.readyState !== WebSocket.OPEN) return;
    this.sendFrame(client.ws, { t: "arenaPreview", arenaId, requestId, previews });
  }

  private handleSubscribe(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "subscribe" }>,
    options?: {
      readonly snapshotCache?: SnapshotBroadcastCache;
    },
  ): void {
    const wasSubscribed = client.subscribed;
    const prevProjectId = client.projectId;
    const prevLiveThreads = new Set(client.liveThreads);

    // Resolve default project when client sends empty projectId on first connect
    const currentState = this.commandQueue.getState();
    let targetProjectId = frame.projectId;
    if (!targetProjectId) {
      let hasAnyProject = false;
      for (const id in currentState.projects) {
        const project = currentState.projects[id];
        if (!project) continue;
        hasAnyProject = true;
        if (!isHidden(project)) {
          targetProjectId = project.id;
          break;
        }
      }
      if (!targetProjectId && hasAnyProject) {
        targetProjectId = CHAT_SCOPE;
      }
    }
    const redirected = isHidden(currentState.projects[targetProjectId]);
    if (redirected) targetProjectId = CHAT_SCOPE;

    if (targetProjectId !== prevProjectId) this.releasePreview(client);
    if (frame.excludeArchivedHistory !== undefined) {
      client.excludeArchivedHistory = frame.excludeArchivedHistory;
    }
    const excludeArchivedHistory = client.excludeArchivedHistory === true;
    const nextLiveThreads = new Set<string>(redirected ? [] : frame.liveThreads);
    const sameEpoch = !redirected && frame.epoch === this.epoch;
    const sameProject =
      targetProjectId !== "" &&
      (prevProjectId === targetProjectId || (frame.lastSeq !== undefined && sameEpoch));

    if (sameEpoch && sameProject && frame.lastSeq !== undefined) {
      const latestSeq = this.mainDb.readLatestSeq(targetProjectId);
      const catchUpDeltas = this.findCatchUpDeltas(targetProjectId, frame.lastSeq, latestSeq);

      if (catchUpDeltas !== null) {
        this.updateClientSubscription(client, true, targetProjectId, nextLiveThreads);

        for (const delta of catchUpDeltas) {
          this.sendFrame(client.ws, {
            t: "delta",
            prevSeq: delta.prevSeq,
            seq: delta.seq,
            ops: delta.ops,
          });
        }
        client.lastSentSeq = latestSeq;
        this.lastSeqByProject.set(
          targetProjectId,
          Math.max(this.lastSeqByProject.get(targetProjectId) ?? 0, latestSeq),
        );

        // Send `stream.reset` for any live streaming message in subscribed liveThreads
        // that was newly subscribed or during reconnect catch-up.
        for (const entry of this.liveBuffers.values()) {
          if (entry.completed || entry.projectId !== targetProjectId) {
            continue;
          }
          if (!nextLiveThreads.has(entry.threadId)) {
            continue;
          }
          const newlyAddedThread = !prevLiveThreads.has(entry.threadId);
          const needsReconnectSync = catchUpDeltas.length > 0 || !prevProjectId;
          if (newlyAddedThread || needsReconnectSync) {
            const fullText = getLiveEntryText(entry);
            this.sendFrame(client.ws, {
              t: "stream.reset",
              mid: entry.messageId,
              text: fullText,
            });
            client.sentOff.set(entry.messageId, fullText.length);
          }
        }

        // Skip redundant cross-project sidebar reload on pure liveThreads updates (thread switches),
        // while keeping reconnect catch-up and explicit re-subscribes synchronized.
        const isPureLiveThreadsUpdate =
          wasSubscribed &&
          prevProjectId === targetProjectId &&
          catchUpDeltas.length === 0 &&
          !stringSetsEqual(prevLiveThreads, nextLiveThreads);
        this.replayReadiness(client);
        this.broadcastLocks(new Set([client]), false);
        if (!isPureLiveThreadsUpdate) {
          this.sendFrame(client.ws, this.sidebarFrame());
        }
        return;
      }
    }

    if (this.subscribeRefreshHandler) {
      this.subscribeRefreshHandler(targetProjectId);
    }

    // Full synchronous snapshot with in-memory live streaming text merged in same event loop tick
    const snap = this.buildSerializedSnapshotFrame(
      client,
      targetProjectId,
      redirected ? frame.projectId : undefined,
      options?.snapshotCache,
      frame.requestId,
      excludeArchivedHistory,
      nextLiveThreads,
    );

    this.updateClientSubscription(client, true, targetProjectId, nextLiveThreads);
    client.lastSentSeq = snap.seq;
    if (targetProjectId) {
      this.lastSeqByProject.set(
        targetProjectId,
        Math.max(this.lastSeqByProject.get(targetProjectId) ?? 0, snap.seq),
      );
    }
    client.sentOff.clear();

    // Seed sentOff for every streaming item included in the snapshot so subsequent stream frames
    // resume seamlessly from the exact UTF-16 offset without duplication.
    for (const [mid, len] of snap.streamingLengths) {
      client.sentOff.set(mid, len);
    }

    // If any live buffer in subscribed threads still has unsent text for this client
    // (e.g. live-only message not yet present in snapshot items), mark it dirty for flush.
    let markedDirty = false;
    for (const entry of this.liveBuffers.values()) {
      if (
        !entry.completed &&
        entry.projectId === targetProjectId &&
        nextLiveThreads.has(entry.threadId) &&
        (client.sentOff.get(entry.messageId) ?? 0) < entry.totalLen
      ) {
        this.dirtyLiveBuffers.add(entry);
        markedDirty = true;
      }
    }
    if (markedDirty) {
      this.scheduleFlush();
    }

    const trackedClient = this.clients.get(client.ws);
    if (trackedClient) {
      // snapshot に全 Project のスレッドが含まれるため、追加分だけを共有する。
      const cache = options?.snapshotCache;
      const catalog =
        cache?.spaceCatalog ??
        JSON.stringify({
          t: "threadSummaries",
          summaries: [],
          ...this.mainDb.readSpaceCatalogSummaries(),
        } satisfies ServerFrame);
      if (cache) cache.spaceCatalog = catalog;
      if (!this.sendSerializedFrame(trackedClient, snap.json)) return;
      // 大きな snapshot が送信待ちの場合は送信進捗を待って最新のカタログを読む。
      trackedClient.pendingSpaceCatalog =
        this.extremeSocketBufferedBytes > 0 &&
        this.getClientBufferedAmount(client.ws, trackedClient) > this.extremeSocketBufferedBytes;
      if (!trackedClient.pendingSpaceCatalog) {
        this.sendSerializedFrame(trackedClient, catalog);
        this.broadcastLocks(new Set([client]), false);
      }
      this.replayReadiness(client);
      return;
    }
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(snap.json);
    }
  }

  private findCatchUpDeltas(
    projectId: string,
    lastSeq: number,
    latestSeq: number,
  ): DeltaHistoryEntry[] | null {
    if (lastSeq > latestSeq) {
      return null;
    }
    if (lastSeq === latestSeq) {
      return [];
    }
    const history = this.deltaHistory.get(projectId);
    if (!history || history.length === 0) {
      return null;
    }
    this.deltaHistory.delete(projectId);
    this.deltaHistory.set(projectId, history);
    const matching: DeltaHistoryEntry[] = [];
    let expectedPrev = lastSeq;
    const startIdx = Math.max(0, history.length - MAX_DELTA_REPLAY_BATCH);
    for (let i = startIdx; i < history.length; i += 1) {
      const entry = history[i];
      if (!entry || entry.seq <= lastSeq) {
        continue;
      }
      if (entry.prevSeq !== expectedPrev) {
        return null;
      }
      matching.push(entry);
      expectedPrev = entry.seq;
    }
    if (expectedPrev !== latestSeq) {
      return null;
    }
    const circuitSeqs = this.mainDb.readCircuitEventSeqsInRange(lastSeq, latestSeq);
    for (const cSeq of circuitSeqs) {
      const covered = matching.some(
        (entry) =>
          entry.prevSeq < cSeq &&
          cSeq <= entry.seq &&
          entry.ops.some((op) => op.op === "circuit.updated"),
      );
      if (!covered) {
        return null;
      }
    }
    return matching;
  }

  private hiddenThread(id: string): boolean {
    const state = this.commandQueue.getState();
    const thread = state.threads[id];
    return isHidden(thread) || (!!thread && isHidden(state.projects[thread.projectId]));
  }

  private handleRequestBody(client: ClientSubscriptionState, mid: string): void {
    const live = this.liveBuffers.get(mid);
    const threadId =
      live?.threadId ??
      this.commandQueue.getState().messages[mid]?.threadId ??
      this.mainDb.readMessageThreadId?.(mid) ??
      undefined;
    if (threadId && this.hiddenThread(threadId)) return;
    const body = live ? getLiveEntryText(live) : (this.mainDb.readMessageBody(mid) ?? "");
    this.sendFrame(client.ws, {
      t: "body",
      mid,
      text: body,
    });
  }

  private async handleHtmlArtifact(
    client: ClientSubscriptionState,
    {
      requestId,
      projectId,
      threadId,
      artifactId,
    }: Extract<ClientFrame, { t: "requestHtmlArtifact" }>,
  ) {
    const lookup = () =>
      client.subscribed &&
      client.projectId === projectId &&
      this.clients.has(client.ws) &&
      this.isClientStillAuthorized(client) &&
      !this.hiddenThread(threadId)
        ? this.mainDb.readHtmlArtifact(projectId, threadId, artifactId)
        : undefined;
    try {
      const artifact = lookup();
      if (artifact && this.dataDir) {
        if (client.pendingHtmlReads >= MAX_IN_FLIGHT_HTML_READS_PER_CLIENT) {
          this.sendFrame(client.ws, { t: "htmlArtifact", requestId, ok: false, code: "BUSY" });
          return;
        }
        const store = this.commandQueue.getHtmlArtifactStore(this.dataDir);
        client.pendingHtmlReads++;
        const html = await store.read(artifact.sha256, artifact.byteLength).finally(() => {
          client.pendingHtmlReads--;
        });
        // 読み取り中の MoveChat、購読変更、端末失効も反映する。
        const current = lookup();
        if (current?.sha256 === artifact.sha256) {
          const schema =
            current.kind === "interactive" ? this.mainDb.readSurfaceSchema(artifactId) : undefined;
          this.sendFrame(client.ws, {
            t: "htmlArtifact",
            requestId,
            ok: true,
            artifact: current,
            html,
            ...(schema ? { schema } : {}),
          });
          return;
        }
      }
    } catch {
      // 非公開の識別子、欠損、破損は区別しない。
    }
    if (this.clients.has(client.ws) && this.isClientStillAuthorized(client))
      this.sendFrame(client.ws, { t: "htmlArtifact", requestId, ok: false, code: "NOT_FOUND" });
  }

  private authorizeThreadHistoryRead(
    client: ClientSubscriptionState,
    threadId: string,
  ): { readonly projectId: string } | null {
    if (
      !client.subscribed ||
      !this.clients.has(client.ws) ||
      !this.isClientStillAuthorized(client) ||
      !client.projectId ||
      client.projectId === GLOBAL_SCOPE
    ) {
      return null;
    }
    const state = this.commandQueue.getState();
    if (client.projectId !== CHAT_SCOPE) {
      const project = state.projects[client.projectId];
      if (!project || isHidden(project)) {
        return null;
      }
    }
    const thread = state.threads[threadId];
    if (!thread || thread.projectId !== client.projectId || this.hiddenThread(threadId)) {
      return null;
    }
    return { projectId: client.projectId };
  }

  private handleRequestThreadHistory(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "requestThreadHistory" }>,
  ): void {
    const auth = this.authorizeThreadHistoryRead(client, frame.threadId);
    if (!auth) {
      this.sendFrame(client.ws, {
        t: "threadHistory",
        requestId: frame.requestId,
        threadId: frame.threadId,
        timeline: [],
        items: {},
      });
      return;
    }
    const liveTextMap = this.getLiveTextMap();
    const history = this.mainDb.readThreadHistory(frame.threadId, liveTextMap);
    // Do not advance client.sentOff here: on-demand history frames can be discarded as stale
    // or merged non-destructively on the client; authoritative live stream offsets are synced
    // only by subscribe/snapshot/delta/flush (Invariant I2).
    this.sendFrame(client.ws, {
      t: "threadHistory",
      requestId: frame.requestId,
      threadId: frame.threadId,
      timeline: history?.timeline ?? [],
      items: history?.items ?? {},
      ...(history
        ? {
            turns: history.turns,
            ...(Object.keys(history.elicitations).length > 0
              ? { elicitations: history.elicitations }
              : {}),
            ...(Object.keys(history.permissions).length > 0
              ? { permissions: history.permissions }
              : {}),
            hasMore: history.hasMore,
            oldestOrdinal: history.oldestOrdinal,
          }
        : {}),
    });
  }

  private handleRequestTimelinePage(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "requestTimelinePage" }>,
  ): void {
    const reject = () => {
      this.sendFrame(client.ws, {
        t: "timelinePage",
        requestId: frame.requestId,
        threadId: frame.threadId,
        itemIds: [],
        items: {},
        turns: {},
        hasMore: false,
        oldestOrdinal: null,
        error: "NOT_FOUND",
      });
    };
    const auth = this.authorizeThreadHistoryRead(client, frame.threadId);
    if (!auth) {
      reject();
      return;
    }
    const liveTextMap = this.getLiveTextMap();
    const page = this.mainDb.readThreadTimelinePage(
      auth.projectId,
      frame.threadId,
      frame.beforeOrdinal,
      frame.limit ?? DEFAULT_TIMELINE_PAGE_LIMIT,
      liveTextMap,
    );
    if (!page) {
      reject();
      return;
    }
    // Never advance client.sentOff from a historical timelinePage response: if the client
    // discards a stale page or preserves existing streaming items, advancing sentOff would
    // skip live stream suffixes (Invariant I2).
    this.sendFrame(client.ws, {
      t: "timelinePage",
      requestId: frame.requestId,
      threadId: frame.threadId,
      itemIds: page.itemIds,
      items: page.items,
      turns: page.turns,
      ...(Object.keys(page.elicitations).length > 0 ? { elicitations: page.elicitations } : {}),
      ...(Object.keys(page.permissions).length > 0 ? { permissions: page.permissions } : {}),
      hasMore: page.hasMore,
      oldestOrdinal: page.oldestOrdinal,
    });
  }

  broadcastReviewGuide({
    projectId,
    repoId,
    prUrl,
  }: {
    projectId: string;
    repoId: string;
    prUrl: string;
  }) {
    for (const client of this.subscribedClients) {
      if (client.subscribed && client.projectId === projectId)
        this.sendFrame(client.ws, { t: "reviewGuide.changed", projectId, repoId, prUrl });
    }
  }
  private async handleReviewGuide(client: ClientSubscriptionState, frame: ReviewGuideRequest) {
    const { projectId } = client;
    const { repoId, prUrl, requestId } = frame;
    const address = { repoId, prUrl, ...(requestId === undefined ? {} : { requestId }) };
    const service = this.reviewGuides;
    const allowed = () =>
      client.subscribed &&
      client.projectId === projectId &&
      projectId !== CHAT_SCOPE &&
      !this.safeMode.active;
    let response: ServerFrame =
      frame.t === "requestReviewGuide"
        ? { ...address, t: "reviewGuide", result: null }
        : { ...address, t: "reviewGuideFile", path: frame.path, result: null };
    try {
      if (service && allowed()) {
        const t = service.target(projectId, repoId, prUrl);
        const result: ServerFrame =
          frame.t === "requestReviewGuide"
            ? {
                ...address,
                t: "reviewGuide",
                result: await service.read(t, frame.refresh === true),
              }
            : {
                ...address,
                t: "reviewGuideFile",
                path: frame.path,
                result: await service.file(t, frame.path),
              };
        if (allowed() && service.target(projectId, repoId, prUrl).root === t.root)
          response = result;
      }
    } catch {
      // 対象の有無や別プロジェクトの情報を返さない。
    }
    this.sendFrame(client.ws, response);
  }

  private async handleRequestDiff(
    client: ClientSubscriptionState,
    threadId: string,
    requestId?: string,
  ): Promise<void> {
    if (this.hiddenThread(threadId)) return;
    let diff: ThreadDiffPayload;
    if (this.getThreadDiffHandler) {
      try {
        diff = await this.getThreadDiffHandler(threadId);
      } catch {
        diff = {
          threadId,
          baseCommit: "",
          headRef: "HEAD",
          files: [],
          truncated: false,
        };
      }
    } else {
      diff = {
        threadId,
        baseCommit: "",
        headRef: "HEAD",
        files: [],
        truncated: false,
      };
    }
    if (this.hiddenThread(threadId)) return;
    this.sendFrame(client.ws, {
      t: "diff",
      diff,
      ...(requestId !== undefined ? { requestId } : {}),
    });
  }

  private async handleClientCommand(
    client: ClientSubscriptionState,
    commandId: string,
    payload: ClientCommandPayload,
  ): Promise<void> {
    try {
      this.commandAdmissionGuard?.(payload);
      validateClientCommandPayloadFields(payload);
      if (
        (payload.type === "ResolvePermission" || payload.type === "BatchResolvePermissions") &&
        payload.decision !== "approved" &&
        payload.decision !== "denied"
      ) {
        throw new CommandQueueError("INVALID_COMMAND", "Invalid permission decision");
      }
      if (
        (payload.type === "ResolvePermission" || payload.type === "BatchResolvePermissions") &&
        payload.decision === "approved" &&
        client.authContext.mode === "remote" &&
        client.authContext.scope === "supervisor"
      ) {
        const ids =
          payload.type === "ResolvePermission" ? [payload.permissionId] : payload.permissionIds;
        const { permissions } = this.commandQueue.getState();
        if (ids.some((id) => permissions[id]?.escalationReason?.code === "unassigned_local_folder"))
          throw new CommandQueueError(
            REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
            "Folder write access requires full scope",
          );
      }
      if (payload.type === "ResolvePermission") {
        const state = this.commandQueue.getState();
        const permission = state.permissions[payload.permissionId];
        if (!permission || state.threads[permission.threadId]?.projectId !== payload.projectId) {
          throw new OrchestratorError("NOT_FOUND", "Permission not found in project");
        }
        const authorization = authorizePermissionResolution({
          scope: client.authContext.mode === "local" ? "local" : client.authContext.scope,
          privileged: permission.privileged,
          decision: payload.decision,
        });
        if (!authorization.allowed) {
          throw new CommandQueueError(authorization.code, authorization.reason);
        }
      }
      if (
        payload.type === "SendPrompt" &&
        payload.attachments !== undefined &&
        this.commandQueue.getState().threads[payload.threadId]?.role === "coordinator"
      ) {
        if (!this.attachments) throw new Error("添付は利用できません");
        payload = {
          ...payload,
          attachments: this.attachments.verify(
            payload.projectId ?? CHAT_SCOPE,
            payload.threadId,
            payload.attachments,
          ),
        };
      }
      // Git 操作や購読の手動実行など、キューに入る前に副作用を伴う経路も拒否する。
      if (
        payload.type !== "ManageLibraryItem" &&
        (("projectId" in payload &&
          payload.projectId &&
          isHidden(this.commandQueue.getState().projects[payload.projectId])) ||
          ("threadId" in payload && payload.threadId && this.hiddenThread(payload.threadId))) &&
        !this.mainDb.getCommandReceipt(commandId)
      ) {
        throw new OrchestratorError("INVALID_STATE", "Restore this item before continuing.");
      }
      const additionalRepositories: Awaited<ReturnType<typeof resolveProjectFolderOrRepository>>[] =
        [];
      if (payload.type === "CreateProject" && payload.additionalRootPaths !== undefined) {
        const paths = payload.additionalRootPaths;
        if (
          !Array.isArray(paths) ||
          paths.length >= MAX_INITIAL_REPOSITORIES ||
          !paths.every((p) => typeof p === "string" && p.trim()) ||
          (paths.length && !payload.rootPath?.trim())
        )
          throw new Error(
            `Select a primary repository and up to ${MAX_INITIAL_REPOSITORIES - 1} additional repositories.`,
          );
      }
      let primaryKind: "git" | "folder" = "git";
      let checkoutIdentity: string | undefined;
      if (
        (payload.type === "AttachRepository" ||
          (payload.type === "CreateProject" && payload.rootPath?.trim())) &&
        !this.mainDb.getCommandReceipt(commandId)
      ) {
        if (payload.repoId !== undefined) assertSafeSegment("repoId", payload.repoId);
        const projectId = payload.projectId;
        const connected =
          payload.type === "AttachRepository" && projectId !== undefined
            ? this.commandQueue.getRepositoriesForProject(projectId)
            : [];
        const base = payload.defaultBaseBranch?.trim() || "main";
        const options = { disallowedRoots: this.disallowedRoots };
        if (payload.type === "AttachRepository") {
          const resolved = await resolveProjectFolderOrRepository(
            payload.rootPath,
            base,
            connected.map((r) => r.rootPath),
            options,
          );
          for (const existing of connected) {
            const conflict = projectRootConflict(resolved, existing);
            if (conflict) throw new Error(conflict);
          }
          payload = {
            ...payload,
            rootPath: resolved.rootPath,
            kind: resolved.kind,
            defaultBaseBranch: resolved.defaultBaseBranch,
          };
          checkoutIdentity = resolved.checkoutIdentity;
        } else {
          const paths = [payload.rootPath ?? "", ...(payload.additionalRootPaths ?? [])];
          const outcomes: (Awaited<ReturnType<typeof resolveProjectFolderOrRepository>> | Error)[] =
            [];
          await runWithConcurrency(paths, 4, async (path, index) => {
            try {
              outcomes[index] = await resolveProjectFolderOrRepository(path, base, [], options);
            } catch (error) {
              outcomes[index] = new Error(
                `${path} — ${error instanceof Error ? error.message : "Invalid repository"}`,
              );
            }
          });
          const seen: typeof additionalRepositories = [];
          for (const outcome of outcomes) {
            if (outcome instanceof Error) throw outcome;
            for (const existing of seen) {
              const conflict = projectRootConflict(outcome, existing);
              if (conflict) throw new Error(`${outcome.rootPath} — ${conflict}`);
            }
            seen.push(outcome);
            if (!checkoutIdentity) {
              primaryKind = outcome.kind;
              checkoutIdentity = outcome.checkoutIdentity;
              payload = { ...payload, rootPath: outcome.rootPath };
            } else additionalRepositories.push(outcome);
          }
        }
      }
      // Ensure client is auto-subscribed to newly created project before delta fires
      if (payload.type === "CreateProject" && client.projectId === "" && payload.projectId) {
        const nextThreads = new Set(client.liveThreads);
        if (payload.primaryThreadId) {
          nextThreads.add(payload.primaryThreadId);
        }
        this.updateClientSubscription(client, client.subscribed, payload.projectId, nextThreads);
      }

      let result: ExecutedCommandResult;
      if (isSystemClientCommand(payload)) {
        await this.executeSystemCommand(client, commandId, payload);
        return;
      }
      if (payload.type === "GenerateReviewGuide") {
        const command = payload;
        const admit = () => {
          this.commandAdmissionGuard?.(command);
          if (
            this.safeMode.active ||
            this.clients.get(client.ws) !== client ||
            client.ws.readyState !== WebSocket.OPEN ||
            !client.subscribed ||
            client.projectId !== command.projectId
          )
            throw new CommandQueueError("INVALID_STATE", "Review guide unavailable");
        };
        admit();
        if (!this.reviewGuides)
          throw new CommandQueueError("UNSUPPORTED", "Review guides unavailable");
        await this.reviewGuides.start(command, () => {
          admit();
          const ctx = client.authContext;
          if (ctx.mode === "remote") {
            // Git の照合中に失効・変更されたスコープをキャッシュから再利用しない。
            this.deviceContextCache.delete(ctx.deviceId);
            if (this.resolveActiveRemoteContext(ctx.deviceId)?.scope !== "full")
              throw new CommandQueueError(
                REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
                "Review guide unavailable",
              );
          }
        });
        this.sendFrame(client.ws, {
          t: "command.ack",
          commandId,
          seq: this.mainDb.readLatestSeq(command.projectId),
          ok: true,
        });
        return;
      }
      if (payload.type === "TriggerSubscriptionPoll") {
        if (!this.subscriptionPollHandler) {
          throw new CommandQueueError(
            "UNSUPPORTED",
            "Subscription runner is not configured on this server",
          );
        }
        await this.subscriptionPollHandler(commandId, payload);
        this.sendFrame(client.ws, {
          t: "command.ack",
          commandId,
          seq: this.mainDb.readLatestSeq(payload.projectId),
          ok: true,
        });
        return;
      }
      if (payload.type === "CreatePullRequest") {
        result = await this.executeCreatePullRequest(commandId, payload);
      } else if (payload.type === "StartArena") {
        result = await this.executeStartArena(commandId, payload);
      } else if (payload.type === "AdoptArenaWinner") {
        result = await this.executeAdoptArenaWinner(commandId, payload);
      } else if (payload.type === "DiscardArena") {
        result = await this.executeDiscardArena(commandId, payload);
      } else if (payload.type === "UpdateRepositoryVerificationSpec") {
        result = this.updateRepositoryVerificationSpecHandler
          ? await this.updateRepositoryVerificationSpecHandler(commandId, payload)
          : await this.commandQueue.enqueueClientCommand(commandId, payload);
      } else if (payload.type === "RunVerification") {
        result = this.runVerificationHandler
          ? await this.runVerificationHandler(commandId, payload)
          : await this.commandQueue.enqueueClientCommand(commandId, payload);
      } else if (payload.type === "ResolveDecision") {
        result = await this.executeResolveDecision(client, commandId, payload);
      } else if (payload.type === "ResolveElicitation") {
        if (!this.resolveElicitationHandler) {
          throw new CommandQueueError(
            "UNSUPPORTED",
            "ResolveElicitation handler is not configured on this server",
          );
        }
        result = await this.resolveElicitationHandler(commandId, payload, client.authContext);
      } else if (payload.type === "SendPrompt" && payload.surfaceSubmission) {
        // 実行中の Coordinator を中断・キュー投入せず、直列化された判定時にも同期待ちを検査する。
        const { threadId } = payload;
        result = await this.commandQueue.enqueueClientCommand(commandId, payload, () => {
          if (this.commandQueue.hasPendingSyncElicitationForThread(threadId))
            throw new OrchestratorError("THREAD_BUSY", "この会話は回答待ちです");
        });
      } else if (
        payload.type === "SendPrompt" &&
        this.coordinatorPromptHandler &&
        this.commandQueue.getState().threads[payload.threadId]?.role === "coordinator"
      ) {
        result = await this.coordinatorPromptHandler(commandId, payload);
      } else {
        result = await this.commandQueue.enqueueClientCommand(
          commandId,
          payload,
          undefined,
          checkoutIdentity,
          additionalRepositories,
          primaryKind,
        );
      }
      this.sendFrame(client.ws, {
        t: "command.ack",
        commandId,
        seq: result.seq,
        ok: true,
      });
    } catch (err) {
      const code =
        err instanceof OrchestratorError || err instanceof CommandQueueError
          ? err.code
          : "COMMAND_FAILED";
      const message = err instanceof Error ? err.message : String(err);
      this.sendFrame(client.ws, {
        t: "command.error",
        commandId,
        code,
        message,
      });
    }
  }

  private async executeSystemCommand(
    client: ClientSubscriptionState,
    commandId: string,
    payload: SystemClientCommandPayload,
  ): Promise<void> {
    if (!this.systemCommandHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        `${payload.type} handler is not configured on this server`,
      );
    }
    const outcome = await this.systemCommandHandler(commandId, payload, client.authContext);
    if (payload.type === "RevokeDeviceToken") {
      this.deviceContextCache.delete(payload.deviceId);
      this.mainDb.invalidateDeviceTokenCache?.(payload.deviceId);
    } else if (outcome.issued) {
      this.deviceContextCache.delete(outcome.issued.device.id);
    }
    if (outcome.issued) {
      // The raw token goes ONLY to the issuing client, strictly before its ack.
      this.sendFrame(client.ws, { t: "device.tokenIssued", commandId, issued: outcome.issued });
    }
    if (outcome.pairingTicket) {
      // The one-time pairing secret goes ONLY to the issuing local client, strictly before its ack.
      this.sendFrame(client.ws, {
        t: "mobile.pairingTicketIssued",
        commandId,
        qrPayload: outcome.pairingTicket,
      });
    }
    this.sendFrame(client.ws, {
      t: "command.ack",
      commandId,
      seq: client.projectId ? this.mainDb.readLatestSeq(client.projectId) : 0,
      ok: true,
    });
  }

  private authenticateRequest(
    req: IncomingMessage,
  ): { readonly ok: true; readonly context: RemoteAuthContext } | { readonly ok: false } {
    const classification = classifyConnection(req);
    if (classification.kind === "local" && !isAllowedLocalOrigin(req.headers.origin)) {
      return { ok: false };
    }
    const outcome = authenticateConnection(
      classification,
      this.remoteAuthenticator,
      this.localWsToken,
    );
    return outcome.ok ? { ok: true, context: outcome.context } : { ok: false };
  }

  private lookupDecision(decisionId: string): Decision | null {
    const dbReader = this.mainDb as unknown as MainDbPhase7Reader;
    const fromDb = dbReader.getDecision?.(decisionId);
    if (fromDb) {
      return fromDb;
    }
    const state = this.commandQueue.getState() as unknown as OrchestratorPhase7State;
    const fromState = state.decisions?.[decisionId];
    if (fromState) {
      return fromState;
    }
    const listed = dbReader.listDecisions?.();
    if (Array.isArray(listed)) {
      return listed.find((d) => d.id === decisionId) ?? null;
    }
    return null;
  }

  private lookupVerificationRun(runId: string, projectId: string | null): VerificationRun | null {
    const dbReader = this.mainDb as unknown as MainDbPhase7Reader;
    const fromDb = dbReader.getVerificationRun?.(runId);
    if (fromDb) {
      return fromDb;
    }
    const state = this.commandQueue.getState() as unknown as OrchestratorPhase7State;
    const fromState = state.verificationRuns?.[runId];
    if (fromState) {
      return fromState;
    }
    const listed =
      dbReader.listVerificationRuns?.(projectId ?? undefined) ?? dbReader.listVerificationRuns?.();
    if (Array.isArray(listed)) {
      return listed.find((r) => r.id === runId) ?? null;
    }
    return null;
  }

  private lookupExecutionPlan(planId: string, projectId: string | null): ExecutionPlan | null {
    const dbReader = this.mainDb as unknown as MainDbPhase7Reader;
    const fromDb = dbReader.getExecutionPlan?.(planId);
    if (fromDb) {
      return fromDb;
    }
    const state = this.commandQueue.getState() as unknown as OrchestratorPhase7State;
    const fromState = state.executionPlans?.[planId];
    if (fromState) {
      return fromState;
    }
    const listed = dbReader.listExecutionPlans?.(projectId ?? undefined);
    if (Array.isArray(listed)) {
      return listed.find((p) => p.id === planId) ?? null;
    }
    return null;
  }

  private lookupIntegrationTrain(
    trainId: string,
    projectId: string | null,
  ): IntegrationTrain | null {
    const dbReader = this.mainDb as unknown as MainDbPhase7Reader;
    const fromDb = dbReader.getIntegrationTrain?.(trainId);
    if (fromDb) {
      return fromDb;
    }
    const state = this.commandQueue.getState() as unknown as OrchestratorPhase7State;
    const fromState = state.integrationTrains?.[trainId];
    if (fromState) {
      return fromState;
    }
    const listed = dbReader.listIntegrationTrains?.(projectId ?? undefined);
    if (Array.isArray(listed)) {
      return listed.find((t) => t.id === trainId) ?? null;
    }
    return null;
  }

  private lookupWorkspaceVerificationRun(
    runId: string,
    projectId: string | null,
  ): WorkspaceVerificationRun | null {
    const dbReader = this.mainDb as unknown as MainDbPhase7Reader;
    const fromDb = dbReader.getWorkspaceVerificationRun?.(runId);
    if (fromDb) {
      return fromDb;
    }
    const state = this.commandQueue.getState() as unknown as OrchestratorPhase7State;
    const fromState = state.workspaceVerificationRuns?.[runId];
    if (fromState) {
      return fromState;
    }
    const listed = dbReader.listWorkspaceVerificationRuns?.(projectId ?? undefined);
    if (Array.isArray(listed)) {
      return listed.find((r) => r.id === runId) ?? null;
    }
    return null;
  }

  private async executeResolveDecision(
    client: ClientSubscriptionState,
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  ): Promise<ExecutedCommandResult> {
    // Idempotent replay of an already-committed command matches the translated command type
    // stored in command_receipts (e.g. FinalizeArenaAdoption / DiscardArena / RecordPullRequestCreated).
    const existingReceipt = this.mainDb.getCommandReceipt(commandId);
    if (existingReceipt) {
      if (existingReceipt.commandType === "ResolveDecision") {
        return this.commandQueue.enqueueClientCommand(commandId, payload);
      }
      const decision = this.lookupDecision(payload.decisionId);
      const decisionProjectId = decision ? (decision.projectId ?? CHAT_SCOPE) : null;
      if (
        existingReceipt.commandType === "CommitElicitationResolution" &&
        decision &&
        decisionProjectId === payload.projectId &&
        decision.kind === "question" &&
        decision.reason === "elicitation"
      ) {
        const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
        const chosenAction = chosenOption?.action ?? payload.optionId;
        if (chosenAction === "decline" && this.resolveElicitationHandler) {
          return this.resolveElicitationHandler(
            commandId,
            {
              type: "ResolveElicitation",
              projectId: payload.projectId,
              elicitationId: decision.sourceRefId,
              action: "decline",
            },
            client.authContext,
          );
        }
      }
      if (decision && decisionProjectId === payload.projectId && decision.kind === "adopt") {
        const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
        const chosenAction = chosenOption?.action ?? payload.optionId;
        const state = this.commandQueue.getState();
        const train = this.lookupIntegrationTrain(decision.sourceRefId, decision.projectId);
        if (existingReceipt.commandType === "FinalizeIntegrationTrainAdoption" && train) {
          const strategy = chosenAction === "create_pr" || chosenAction === "pr" ? "pr" : "merge";
          return this.commandQueue.enqueue({
            commandId,
            source: "runtime",
            command: {
              type: "FinalizeIntegrationTrainAdoption",
              projectId: payload.projectId,
              trainId: train.id,
              strategy,
            },
          });
        }
        const crossRepoPlan =
          decision.reason === "cross_repo_plan_verified"
            ? this.lookupExecutionPlan(decision.sourceRefId, decision.projectId)
            : null;
        if (existingReceipt.commandType === "RecordCrossRepoLinkedPrs" && crossRepoPlan) {
          return this.commandQueue.enqueue({
            commandId,
            source: "runtime",
            command: {
              type: "RecordCrossRepoLinkedPrs",
              projectId: payload.projectId,
              planId: crossRepoPlan.id,
              linkedPrUrlsByRepoId: crossRepoPlan.linkedPrUrlsByRepoId ?? {},
            },
          });
        }
        const thread = decision.threadId ? state.threads[decision.threadId] : undefined;
        const arena =
          state.arenas[decision.sourceRefId] ??
          (thread?.arenaGroupId ? state.arenas[thread.arenaGroupId] : undefined);
        if (existingReceipt.commandType === "FinalizeArenaAdoption" && arena) {
          const winnerThreadId = payload.optionId.startsWith("adopt:")
            ? payload.optionId.slice("adopt:".length)
            : chosenAction === "merge_local" ||
                chosenAction === "merge" ||
                chosenAction === "create_pr" ||
                chosenAction === "pr"
              ? decision.threadId
              : null;
          if (winnerThreadId) {
            const strategy = payload.optionId.startsWith("adopt:")
              ? "merge"
              : chosenAction === "create_pr" || chosenAction === "pr"
                ? "pr"
                : "merge";
            return this.commandQueue.enqueue({
              commandId,
              source: "runtime",
              command: {
                type: "FinalizeArenaAdoption",
                projectId: payload.projectId,
                arenaGroupId: arena.id,
                winnerThreadId,
                strategy,
              },
            });
          }
        }
        if (existingReceipt.commandType === "DiscardArena" && arena && chosenAction === "discard") {
          return this.commandQueue.enqueue({
            commandId,
            source: "runtime",
            command: {
              type: "DiscardArena",
              projectId: payload.projectId,
              arenaGroupId: arena.id,
            },
          });
        }
        if (
          existingReceipt.commandType === "RecordPullRequestCreated" &&
          (chosenAction === "create_pr" || chosenAction === "pr") &&
          decision.threadId &&
          decision.status === "resolved" &&
          decision.chosenOptionId === payload.optionId
        ) {
          const latestPr = state.prs[decision.threadId]?.at(-1);
          return this.commandQueue.enqueue({
            commandId,
            source: "external",
            command: {
              type: "RecordPullRequestCreated",
              projectId: payload.projectId,
              pr: latestPr ?? {
                threadId: decision.threadId,
                repoId: thread?.repoId ?? "",
                prUrl: "",
                branchName: "",
                title: "",
                createdAt: 0,
              },
            },
          });
        }
      }
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
      );
    }

    if (this.activeDecisionOps.has(payload.decisionId)) {
      throw new OrchestratorError(
        "THREAD_BUSY",
        `Decision ${payload.decisionId} already has a resolution in progress`,
      );
    }
    this.activeDecisionOps.add(payload.decisionId);
    try {
      const decision = this.lookupDecision(payload.decisionId);
      if (decision) {
        const decisionProjectId = decision.projectId ?? CHAT_SCOPE;
        if (decisionProjectId !== payload.projectId) {
          throw new OrchestratorError(
            "NOT_FOUND",
            `Decision ${payload.decisionId} not found in project ${payload.projectId}`,
          );
        }

        const scope = client.authContext.mode === "local" ? "local" : client.authContext.scope;
        const hasCustomNote =
          typeof payload.responseNote === "string" && payload.responseNote.trim().length > 0;
        const recordToDecisionsDoc = payload.recordToDecisionsDoc === true;
        let hasExtraCommands =
          Array.isArray(payload.extraAllowedCommands) && payload.extraAllowedCommands.length > 0;
        if (!hasExtraCommands && decision.kind === "plan_approval") {
          const plan = this.lookupExecutionPlan(decision.sourceRefId, decision.projectId);
          if (plan && plan.permissionEnvelope.extraAllowedCommands.length > 0) {
            hasExtraCommands = true;
          }
        }

        let serverDerivedSandboxMode: VerificationSandboxMode | null = null;
        if (decision.kind === "permission") {
          const option = decision.options.find((item) => item.id === payload.optionId);
          if (
            scope === "supervisor" &&
            option &&
            option.id !== "deny" &&
            option.action !== "deny" &&
            this.commandQueue.getState().permissions[decision.sourceRefId]?.escalationReason
              ?.code === "unassigned_local_folder"
          )
            throw new CommandQueueError(
              REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
              "Folder write access requires full scope",
            );
          const linkedRunId = decision.evidence?.verificationRunId ?? decision.sourceRefId;
          if (linkedRunId) {
            const run = this.lookupVerificationRun(linkedRunId, decision.projectId);
            const wsRun = !run
              ? this.lookupWorkspaceVerificationRun(linkedRunId, decision.projectId)
              : null;
            serverDerivedSandboxMode = run?.sandboxMode ?? wsRun?.sandboxMode ?? null;
          }
        }

        const authDecision = authorizeDecisionResolution({
          scope,
          kind: decision.kind,
          decisionReason: decision.reason ?? null,
          serverDerivedSandboxMode,
          hasCustomNote,
          recordToDecisionsDoc,
          hasExtraCommands,
        });
        if (!authDecision.allowed) {
          throw new CommandQueueError(authDecision.code, authDecision.reason);
        }

        // Reject stale/invalid status and unknown optionId BEFORE executing any side-effecting Git handler.
        if (decision.status !== "pending") {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Decision ${decision.id} is already ${decision.status}`,
          );
        }
        const chosenOption = decision.options.find((opt) => opt.id === payload.optionId);
        if (!chosenOption) {
          throw new OrchestratorError(
            "INVALID_STATE",
            `Invalid optionId "${payload.optionId}" for decision ${decision.id}`,
          );
        }
        const chosenAction = chosenOption.action ?? chosenOption.id;

        if (decision.kind === "adopt") {
          const state = this.commandQueue.getState();
          const thread = decision.threadId ? state.threads[decision.threadId] : undefined;
          const arena =
            state.arenas[decision.sourceRefId] ??
            (thread?.arenaGroupId ? state.arenas[thread.arenaGroupId] : undefined);
          if (arena && arena.status !== "adopted" && arena.status !== "discarded") {
            if (payload.optionId.startsWith("adopt:")) {
              return await this.executeAdoptArenaWinner(commandId, {
                type: "AdoptArenaWinner",
                projectId: payload.projectId,
                arenaGroupId: arena.id,
                winnerThreadId: payload.optionId.slice("adopt:".length),
                strategy: "merge",
              });
            }
            if (chosenAction === "discard") {
              return await this.executeDiscardArena(commandId, {
                type: "DiscardArena",
                projectId: payload.projectId,
                arenaGroupId: arena.id,
              });
            }
            if ((chosenAction === "merge_local" || chosenAction === "merge") && decision.threadId) {
              return await this.executeAdoptArenaWinner(commandId, {
                type: "AdoptArenaWinner",
                projectId: payload.projectId,
                arenaGroupId: arena.id,
                winnerThreadId: decision.threadId,
                strategy: "merge",
              });
            }
            if ((chosenAction === "create_pr" || chosenAction === "pr") && decision.threadId) {
              return await this.executeAdoptArenaWinner(commandId, {
                type: "AdoptArenaWinner",
                projectId: payload.projectId,
                arenaGroupId: arena.id,
                winnerThreadId: decision.threadId,
                strategy: "pr",
              });
            }
          }

          if (chosenAction === "merge_local" || chosenAction === "merge") {
            if (!this.adoptWorktreeHandler) {
              throw new CommandQueueError(
                "UNSUPPORTED",
                "AdoptWorktree handler is not configured on this server",
              );
            }
            return await this.adoptWorktreeHandler(commandId, payload, decision);
          }
          if (
            chosenAction === "create_pr" ||
            chosenAction === "pr" ||
            chosenAction === "create_linked_prs"
          ) {
            const train = this.lookupIntegrationTrain(decision.sourceRefId, decision.projectId);
            if (train) {
              if (!this.createIntegrationTrainPullRequestHandler) {
                throw new CommandQueueError(
                  "UNSUPPORTED",
                  "CreateIntegrationTrainPullRequest handler is not configured on this server",
                );
              }
              return await this.createIntegrationTrainPullRequestHandler(
                commandId,
                payload,
                decision,
              );
            }
            if (decision.reason === "cross_repo_plan_verified") {
              if (!this.createLinkedPullRequestsHandler) {
                throw new CommandQueueError(
                  "UNSUPPORTED",
                  "CreateLinkedPullRequests handler is not configured on this server",
                );
              }
              return await this.createLinkedPullRequestsHandler(commandId, payload, decision);
            }
            if (!this.createPullRequestHandler || !decision.threadId) {
              throw new CommandQueueError(
                "UNSUPPORTED",
                "CreatePullRequest handler is not configured on this server",
              );
            }
            const { release } = await this.commandQueue.reserveDecisionOperation(
              payload.projectId,
              decision.id,
              payload.optionId,
              decision.threadId,
            );
            try {
              const title =
                hasCustomNote && payload.responseNote
                  ? payload.responseNote.trim()
                  : thread?.title?.trim() || "Adopt verified changes";
              const body = decision.evidence?.summary ?? "";
              return await this.createPullRequestHandler(
                commandId,
                {
                  type: "CreatePullRequest",
                  projectId: payload.projectId,
                  threadId: decision.threadId,
                  title,
                  body,
                },
                {
                  decisionId: decision.id,
                  optionId: payload.optionId,
                  ...(payload.responseNote !== undefined
                    ? { responseNote: payload.responseNote }
                    : {}),
                  ...(payload.recordToDecisionsDoc !== undefined
                    ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
                    : {}),
                },
              );
            } finally {
              release();
            }
          }
        } else if (decision.kind === "repair_exhausted") {
          if (
            chosenAction === "sync_and_repair" &&
            (decision.reason === "merge_conflict" ||
              decision.reason === "base_advanced_failure" ||
              decision.reason === "merge_conflict_unresolved") &&
            this.syncAndRepairDecisionHandler
          ) {
            return await this.syncAndRepairDecisionHandler(commandId, payload, decision);
          }
          if (chosenAction === "rerun" && this.rerunDecisionHandler) {
            return await this.rerunDecisionHandler(commandId, payload, decision);
          }
        } else if (decision.kind === "question" && decision.reason === "elicitation") {
          if (chosenAction === "decline") {
            if (!this.resolveElicitationHandler) {
              throw new CommandQueueError(
                "UNSUPPORTED",
                "ResolveElicitation handler is not configured on this server",
              );
            }
            return await this.resolveElicitationHandler(
              commandId,
              {
                type: "ResolveElicitation",
                projectId: payload.projectId,
                elicitationId: decision.sourceRefId,
                action: "decline",
              },
              client.authContext,
            );
          }
          throw new OrchestratorError(
            "INVALID_STATE",
            "ELICITATION_FORM_REQUIRED: Open the thread form and submit via ResolveElicitation.",
          );
        }
      }

      return await this.commandQueue.enqueueClientCommand(commandId, payload);
    } finally {
      this.activeDecisionOps.delete(payload.decisionId);
    }
  }

  /** Remote devices are re-validated on every frame so expiry/revocation is enforced live. */
  private isClientStillAuthorized(client: ClientSubscriptionState): boolean {
    const ctx = client.authContext;
    if (ctx.mode === "local") {
      return true;
    }
    if (this.remoteAuthenticator?.isDeviceActive(ctx.deviceId)) {
      return true;
    }
    this.disconnectDevice(ctx.deviceId);
    return false;
  }

  private hasIncludedArchivedThreads(includeThreadIds?: ReadonlySet<string>): boolean {
    if (!includeThreadIds || includeThreadIds.size === 0) {
      return false;
    }
    const threads = this.commandQueue.getState().threads;
    for (const tid of includeThreadIds) {
      if (threads[tid]?.status === "archived") {
        return true;
      }
    }
    return false;
  }

  private getCachedDbSnapshot(
    projectId: string,
    cache?: SnapshotBroadcastCache,
    excludeArchivedHistory = false,
    includeThreadIds?: ReadonlySet<string>,
    hasIncludedArchived?: boolean,
  ): CachedDbSnapshot {
    const includesArchived =
      hasIncludedArchived ??
      (excludeArchivedHistory && this.hasIncludedArchivedThreads(includeThreadIds));
    const snapshotMap = excludeArchivedHistory ? cache?.compactDbSnapshots : cache?.dbSnapshots;
    if (!includesArchived) {
      const cached = snapshotMap?.get(projectId);
      if (cached) {
        return cached;
      }
    }
    let liveTextMap: ReadonlyMap<string, string>;
    if (cache) {
      if (cache.liveTextMap === undefined) {
        cache.liveTextMap = this.getLiveTextMap();
      }
      liveTextMap = cache.liveTextMap;
    } else {
      liveTextMap = this.getLiveTextMap();
    }
    const snap = this.mainDb.readWorkspaceSnapshot(
      projectId,
      liveTextMap,
      this.safeMode,
      excludeArchivedHistory
        ? {
            excludeArchivedHistory: true,
            ...(includeThreadIds ? { includeThreadIds } : {}),
          }
        : undefined,
    );
    const streamingLengths: Array<readonly [string, number]> = [];
    for (const itemId in snap.state.items) {
      const item = snap.state.items[itemId];
      if (item && item.kind === "message" && item.status === "streaming") {
        streamingLengths.push([item.id, item.text.length]);
      }
    }
    const entry: CachedDbSnapshot = {
      seq: snap.seq,
      state: snap.state,
      streamingLengths,
    };
    if (!includesArchived) {
      snapshotMap?.set(projectId, entry);
    }
    return entry;
  }

  private buildSerializedSnapshotFrame(
    client: ClientSubscriptionState,
    projectId: string,
    redirectedFrom: string | undefined,
    cache?: SnapshotBroadcastCache,
    requestId?: string,
    excludeArchivedHistory = false,
    includeThreadIds?: ReadonlySet<string>,
  ): {
    readonly seq: number;
    readonly streamingLengths: readonly (readonly [string, number])[];
    readonly json: string;
  } {
    const hasIncludedArchived =
      excludeArchivedHistory && this.hasIncludedArchivedThreads(includeThreadIds);
    const baseSnap = this.getCachedDbSnapshot(
      projectId,
      cache,
      excludeArchivedHistory,
      includeThreadIds,
      hasIncludedArchived,
    );
    // Test stubs calling private `handleSubscribe` directly may omit `authContext` / `deliveryTransport`.
    const authContext: RemoteAuthContext =
      (client as { readonly authContext?: RemoteAuthContext }).authContext ?? LOCAL_AUTH_CONTEXT;
    const isLocal = authContext.mode === "local";
    const deliveryTransport: DeliveryTransport =
      (client as { readonly deliveryTransport?: DeliveryTransport }).deliveryTransport ??
      (isLocal ? "local" : "direct_remote");
    const mediaDeliveryMode: MediaDeliveryMode =
      deliveryTransport === "e2ee" ? "e2ee_chunk" : "direct_http";
    const canUseLocalFrameCache =
      isLocal &&
      mediaDeliveryMode === "direct_http" &&
      cache !== undefined &&
      requestId === undefined &&
      (!excludeArchivedHistory || !hasIncludedArchived);
    if (canUseLocalFrameCache) {
      const directMap = excludeArchivedHistory
        ? cache.compactLocalDirectFrames
        : cache.localDirectFrames;
      const redirectedMap = excludeArchivedHistory
        ? cache.compactLocalRedirectedFrames
        : cache.localRedirectedFrames;
      const cachedJson =
        redirectedFrom === undefined
          ? directMap?.get(projectId)
          : redirectedMap?.get(projectId)?.get(redirectedFrom);
      if (cachedJson !== undefined) {
        return {
          seq: baseSnap.seq,
          streamingLengths: baseSnap.streamingLengths,
          json: cachedJson,
        };
      }
    }

    let extras: SnapshotExtras;
    if (cache) {
      if (cache.extras === undefined) {
        cache.extras = this.snapshotExtrasProvider?.() ?? {};
      }
      extras = cache.extras;
    } else {
      extras = this.snapshotExtrasProvider?.() ?? {};
    }
    const state: WorkspaceProjectionSnapshot = {
      ...baseSnap.state,
      privilegedCommandsSupported:
        !!this.privileged?.supported && !this.safeMode.active && !!this.secretOwner(client),
      ...(isLocal && this.localProjectsPath !== undefined && this.localChatsPath !== undefined
        ? {
            localProjectsPath: this.localProjectsPath,
            localChatsPath: this.localChatsPath,
          }
        : {}),
      // Paired device & companion transport management is local-only; remote clients never see them.
      ...(isLocal && extras.pairedDevices !== undefined
        ? { pairedDevices: extras.pairedDevices }
        : {}),
      ...(extras.tailscaleStatus !== undefined ? { tailscaleStatus: extras.tailscaleStatus } : {}),
      ...(isLocal && extras.companionStatus !== undefined
        ? { companionStatus: extras.companionStatus }
        : {}),
      ...(extras.daemonStatus !== undefined ? { daemonStatus: extras.daemonStatus } : {}),
      ...(this.getEngineUsageSnapshot ? { engineUsage: this.getEngineUsageSnapshot() } : {}),
      ...(extras.liveManifestSha256ByThread !== undefined
        ? { liveManifestSha256ByThread: extras.liveManifestSha256ByThread }
        : {}),
      mediaDeliveryMode,
      authContext,
    };
    const json = JSON.stringify({
      t: "snapshot",
      ...(requestId !== undefined ? { requestId } : {}),
      ...(redirectedFrom !== undefined ? { redirectedFrom } : {}),
      epoch: this.epoch,
      seq: baseSnap.seq,
      state,
    });
    if (canUseLocalFrameCache) {
      if (redirectedFrom === undefined) {
        const directMap = excludeArchivedHistory
          ? cache.compactLocalDirectFrames
          : cache.localDirectFrames;
        directMap?.set(projectId, json);
      } else if (excludeArchivedHistory) {
        cache.compactLocalRedirectedFrames ??= new Map();
        let byRedirect = cache.compactLocalRedirectedFrames.get(projectId);
        if (!byRedirect) {
          byRedirect = new Map();
          cache.compactLocalRedirectedFrames.set(projectId, byRedirect);
        }
        byRedirect.set(redirectedFrom, json);
      } else {
        cache.localRedirectedFrames ??= new Map();
        let byRedirect = cache.localRedirectedFrames.get(projectId);
        if (!byRedirect) {
          byRedirect = new Map();
          cache.localRedirectedFrames.set(projectId, byRedirect);
        }
        byRedirect.set(redirectedFrom, json);
      }
    }
    return {
      seq: baseSnap.seq,
      streamingLengths: baseSnap.streamingLengths,
      json,
    };
  }

  private async executeCreatePullRequest(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
  ): Promise<ExecutedCommandResult> {
    if (!this.createPullRequestHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "CreatePullRequest handler is not configured on this server",
      );
    }
    return this.createPullRequestHandler(commandId, payload);
  }

  private async executeStartArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
  ): Promise<ExecutedCommandResult> {
    if (!this.startArenaHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "StartArena handler is not configured on this server",
      );
    }
    return this.startArenaHandler(commandId, payload);
  }

  private async executeAdoptArenaWinner(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
  ): Promise<ExecutedCommandResult> {
    if (isHidden(this.commandQueue.getState().arenas[payload.arenaGroupId]))
      throw new CommandQueueError("INVALID_STATE", "Restore this item before continuing.");
    if (!this.adoptArenaWinnerHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "AdoptArenaWinner handler is not configured on this server",
      );
    }
    return this.adoptArenaWinnerHandler(commandId, payload);
  }

  private async executeDiscardArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
  ): Promise<ExecutedCommandResult> {
    if (isHidden(this.commandQueue.getState().arenas[payload.arenaGroupId]))
      throw new CommandQueueError("INVALID_STATE", "Restore this item before continuing.");
    if (!this.discardArenaHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "DiscardArena handler is not configured on this server",
      );
    }
    return this.discardArenaHandler(commandId, payload);
  }

  private resolveMediaBaseUrl(req: IncomingMessage, deliveryTransport: DeliveryTransport): string {
    const fallback = `http://${this.host}:${this.port}`;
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

  private resolveActiveRemoteContext(deviceId: string): RemoteAuthContext | null {
    if (!this.remoteAuthenticator?.isDeviceActive(deviceId)) {
      this.deviceContextCache.delete(deviceId);
      return null;
    }
    const nowMs = this.now();
    const cached = this.deviceContextCache.get(deviceId);
    if (
      cached &&
      nowMs - cached.cachedAt < DEVICE_CONTEXT_CACHE_TTL_MS &&
      (cached.expiresAt === null || nowMs < cached.expiresAt)
    ) {
      return {
        mode: "remote",
        scope: cached.scope,
        deviceId,
        deviceName: cached.deviceName,
      };
    }
    const row = this.mainDb.getDeviceToken?.(deviceId);
    if (row) {
      if (row.revokedAt !== null || (row.expiresAt !== null && nowMs >= row.expiresAt)) {
        this.deviceContextCache.delete(deviceId);
        return null;
      }
      if (this.deviceContextCache.has(deviceId)) {
        this.deviceContextCache.delete(deviceId);
      } else if (this.deviceContextCache.size >= MAX_DEVICE_CONTEXT_CACHE_ENTRIES) {
        const oldest = this.deviceContextCache.keys().next().value;
        if (oldest !== undefined) {
          this.deviceContextCache.delete(oldest);
        }
      }
      this.deviceContextCache.set(deviceId, {
        scope: row.scope,
        deviceName: row.deviceName,
        expiresAt: row.expiresAt,
        cachedAt: nowMs,
      });
      return {
        mode: "remote",
        scope: row.scope,
        deviceId: row.id,
        deviceName: row.deviceName,
      };
    }
    return {
      mode: "remote",
      scope: "supervisor",
      deviceId,
      deviceName: deviceId,
    };
  }

  private isTargetHiddenInState(
    kind: MediaTicketTarget["kind"],
    projectId: string | null,
    threadId: string,
    state: OrchestratorState = this.commandQueue.getState(),
  ): boolean {
    return isMediaTargetHidden(state, kind, projectId, threadId);
  }

  private async isTargetHidden(
    kind: MediaTicketTarget["kind"],
    projectId: string | null,
    threadId: string,
  ): Promise<boolean> {
    if (this.isTargetHiddenInState(kind, projectId, threadId)) {
      return true;
    }
    if (this.mediaBackend?.isHiddenTarget) {
      return await this.mediaBackend.isHiddenTarget(projectId, threadId);
    }
    return false;
  }

  private evictHiddenMediaSessions(state: OrchestratorState): void {
    for (const stream of Array.from(this.activeMediaStreams)) {
      if (this.isTargetHiddenInState(stream.targetKind, stream.projectId, stream.threadId, state)) {
        stream.destroy("hidden");
      }
    }
    for (const client of Array.from(this.clients.values())) {
      for (const transfer of Array.from(client.mediaTransfers.values())) {
        if (
          this.isTargetHiddenInState(
            transfer.targetKind,
            transfer.projectId,
            transfer.threadId,
            state,
          )
        ) {
          this.closeMediaTransfer(transfer, {
            code: "HIDDEN",
            message: "Media target is archived or trashed",
          });
        }
      }
    }
  }

  private sendMediaError(
    client: ClientSubscriptionState,
    requestId: string,
    code: MediaErrorCode,
    message: string,
  ): void {
    this.sendFrame(client.ws, {
      t: "mediaError",
      requestId,
      code,
      message,
    });
  }

  private writeMediaHttpError(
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

  private canReadProjectMedia(client: ClientSubscriptionState, projectId: string): boolean {
    const ctx = client.authContext;
    return (
      client.subscribed &&
      client.projectId === projectId &&
      projectId !== CHAT_SCOPE &&
      (ctx.mode === "local"
        ? client.deliveryTransport === "local"
        : client.deliveryTransport === "e2ee" &&
          client.foreground &&
          ctx.scope === "full" &&
          this.resolveActiveRemoteContext(ctx.deviceId)?.scope === "full")
    );
  }

  private async handleMediaIssueTicket(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "media.issueTicket" }>,
  ): Promise<void> {
    // INV-MED-001: Never issue plaintext HTTP media tickets over an E2EE connection.
    if (client.deliveryTransport === "e2ee") {
      this.sendMediaError(
        client,
        frame.requestId,
        "FORBIDDEN",
        "Plaintext HTTP media tickets are forbidden on E2EE connections",
      );
      return;
    }
    if (!isMediaTicketTarget(frame.target)) {
      this.sendMediaError(client, frame.requestId, "INVALID_REQUEST", "Invalid media target");
      return;
    }
    if (!this.mediaBackend) {
      this.sendMediaError(client, frame.requestId, "NOT_FOUND", "Media backend is not configured");
      return;
    }
    if (
      frame.target.kind === "project_file" &&
      !this.canReadProjectMedia(client, frame.target.projectId)
    ) {
      this.sendMediaError(client, frame.requestId, "FORBIDDEN", "Project file access denied");
      return;
    }
    const preferMp4 = frame.target.kind !== "diff_blob" ? Boolean(frame.target.preferMp4) : false;
    let resolved: MediaResolveResult;
    try {
      resolved = await this.mediaBackend.resolveTarget(client.authContext, frame.target, {
        preferMp4,
      });
    } catch (err) {
      if (this.clients.has(client.ws)) {
        this.sendMediaError(
          client,
          frame.requestId,
          "INTERNAL",
          err instanceof Error ? err.message : "Failed to resolve media target",
        );
      }
      return;
    }
    if (!resolved.ok) {
      if (this.clients.has(client.ws)) {
        this.sendMediaError(client, frame.requestId, resolved.code, resolved.message);
      }
      return;
    }
    const release = resolved.retain();
    try {
      if (!this.clients.has(client.ws) || !this.isClientStillAuthorized(client)) {
        return;
      }
      if (await this.isTargetHidden(frame.target.kind, resolved.projectId, resolved.threadId)) {
        this.sendMediaError(client, frame.requestId, "HIDDEN", "Media target is hidden");
        return;
      }
      if (!classifyMediaMimeType(resolved.mimeType)) {
        this.sendMediaError(
          client,
          frame.requestId,
          "UNSUPPORTED_MEDIA_TYPE",
          `Unsupported media MIME type: ${resolved.mimeType}`,
        );
        return;
      }
      const principal =
        client.authContext.mode === "local"
          ? ({ kind: "local", bootEpoch: this.epoch } as const)
          : ({ kind: "remote", deviceId: client.authContext.deviceId } as const);
      const { token, expiresAt } = this.mediaTicketSigner.sign({
        principal,
        target: frame.target,
        sha256: resolved.sha256,
        ...(resolved.fileVersion ? { fileVersion: resolved.fileVersion } : {}),
        threadId: resolved.threadId,
        nowMs: this.now(),
      });
      const targetId = getMediaTicketTargetId(frame.target);
      const url = `${client.mediaBaseUrl}/media/${encodeURIComponent(targetId)}?ticket=${encodeURIComponent(token)}`;
      this.sendFrame(client.ws, {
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

  private async handleMediaHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    if (this.closed) {
      this.writeMediaHttpError(res, 503, "INTERNAL", "Server is shutting down");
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
        res.end(
          JSON.stringify({ ok: false, code: "INVALID_REQUEST", error: "Method Not Allowed" }),
        );
      }
      return;
    }
    const rawSegment = url.pathname.slice("/media/".length);
    if (!rawSegment || rawSegment.includes("/")) {
      this.writeMediaHttpError(res, 400, "INVALID_REQUEST", "Invalid media target path");
      return;
    }
    let targetId: string;
    try {
      targetId = decodeURIComponent(rawSegment);
    } catch {
      this.writeMediaHttpError(res, 400, "INVALID_REQUEST", "Malformed media target path");
      return;
    }
    if (!targetId || targetId.includes("/")) {
      this.writeMediaHttpError(res, 400, "INVALID_REQUEST", "Invalid media target id");
      return;
    }

    const ticketToken = url.searchParams.get("ticket");
    if (!ticketToken) {
      this.writeMediaHttpError(res, 401, "FORBIDDEN", "Missing media ticket");
      return;
    }
    const verified = this.mediaTicketSigner.verify(ticketToken, this.now());
    if (!verified.ok) {
      this.writeMediaHttpError(
        res,
        401,
        "FORBIDDEN",
        verified.reason === "expired" ? "Media ticket expired" : "Invalid media ticket",
      );
      return;
    }
    const { claims } = verified;
    if (claims.targetId !== targetId) {
      this.writeMediaHttpError(res, 403, "FORBIDDEN", "Media ticket target mismatch");
      return;
    }

    let authContext: RemoteAuthContext;
    let remoteDeviceId: string | null = null;
    if (claims.principal.kind === "local") {
      if (claims.principal.bootEpoch !== this.epoch) {
        this.writeMediaHttpError(res, 401, "FORBIDDEN", "Media ticket boot epoch mismatch");
        return;
      }
      const classification = classifyConnection(req);
      if (classification.kind !== "local" || !isAllowedLocalOrigin(req.headers.origin)) {
        this.writeMediaHttpError(
          res,
          403,
          "FORBIDDEN",
          "Local media tickets require a direct loopback connection without proxy headers",
        );
        return;
      }
      authContext = LOCAL_AUTH_CONTEXT;
    } else {
      const resolvedCtx = this.resolveActiveRemoteContext(claims.principal.deviceId);
      if (!resolvedCtx) {
        this.writeMediaHttpError(res, 401, "FORBIDDEN", "Device token is revoked or expired");
        return;
      }
      authContext = resolvedCtx;
      remoteDeviceId = claims.principal.deviceId;
    }

    if (
      claims.threadId &&
      (await this.isTargetHidden(
        claims.targetKind,
        this.commandQueue.getState().threads[claims.threadId]?.projectId ?? null,
        claims.threadId,
      ))
    ) {
      this.writeMediaHttpError(res, 403, "HIDDEN", "Target thread or project is hidden");
      return;
    }
    if (!this.mediaBackend) {
      this.writeMediaHttpError(res, 404, "NOT_FOUND", "Media backend is not configured");
      return;
    }

    const target = reconstructMediaTicketTarget(claims);
    let resolved: MediaResolveResult;
    try {
      resolved = await this.mediaBackend.resolveTarget(authContext, target, {
        preferMp4: claims.preferMp4,
        ...(claims.fileVersion ? { fileVersion: claims.fileVersion } : {}),
      });
    } catch (err) {
      this.writeMediaHttpError(
        res,
        500,
        "INTERNAL",
        err instanceof Error ? err.message : "Failed to resolve media target",
      );
      return;
    }
    if (!resolved.ok) {
      this.writeMediaHttpError(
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
      if (this.closed || req.destroyed || res.destroyed) {
        return;
      }
      if (remoteDeviceId !== null && !this.resolveActiveRemoteContext(remoteDeviceId)) {
        this.writeMediaHttpError(res, 401, "FORBIDDEN", "Device token is revoked or expired");
        return;
      }
      if (resolved.sha256 !== claims.sha256 || resolved.fileVersion !== claims.fileVersion) {
        this.writeMediaHttpError(res, 403, "FORBIDDEN", "Media digest mismatch");
        return;
      }
      if (await this.isTargetHidden(target.kind, resolved.projectId, resolved.threadId)) {
        this.writeMediaHttpError(res, 403, "HIDDEN", "Target thread or project is hidden");
        return;
      }
      if (!classifyMediaMimeType(resolved.mimeType)) {
        this.writeMediaHttpError(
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
      this.trackAndPipeMediaStream({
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

  private trackAndPipeMediaStream(input: {
    readonly targetKind: MediaTicketTarget["kind"];
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly readStream: Readable;
    readonly deviceId: string | null;
    readonly projectId: string | null;
    readonly threadId: string;
    readonly release: () => void;
  }): void {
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
      this.activeMediaStreams.delete(stream);
      if (stream.deviceId !== null) {
        removeFromIndex(this.mediaStreamsByDeviceId, stream.deviceId, stream);
      }
      removeFromIndex(this.mediaStreamsByProjectId, projectKey, stream);
      removeFromIndex(this.mediaStreamsByThreadId, stream.threadId, stream);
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
      if (stream.destroyed || this.mediaStreamIdleTimeoutMs <= 0) {
        return;
      }
      if (stream.idleTimer !== null) {
        clearTimeout(stream.idleTimer);
      }
      stream.idleTimer = setTimeout(() => {
        stream.destroy("idle_timeout");
      }, this.mediaStreamIdleTimeoutMs);
      stream.idleTimer.unref();
    };

    this.activeMediaStreams.add(stream);
    if (input.deviceId !== null) {
      addToIndex(this.mediaStreamsByDeviceId, input.deviceId, stream);
    }
    addToIndex(this.mediaStreamsByProjectId, projectKey, stream);
    addToIndex(this.mediaStreamsByThreadId, input.threadId, stream);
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

  private getE2eeMediaHighWaterMark(): number {
    return Math.min(
      E2EE_MEDIA_BACKPRESSURE_WATERMARK_BYTES,
      Math.max(1, Math.floor(this.bufferedAmountHighWaterMark / 2)),
    );
  }

  private hasPendingStreamForClient(client: ClientSubscriptionState): boolean {
    if (!client.subscribed || this.dirtyLiveBuffers.size === 0) {
      return false;
    }
    for (const entry of this.dirtyLiveBuffers) {
      if (
        !entry.completed &&
        entry.projectId === client.projectId &&
        client.liveThreads.has(entry.threadId) &&
        (client.sentOff.get(entry.messageId) ?? 0) < entry.totalLen
      ) {
        return true;
      }
    }
    return false;
  }

  private touchMediaTransfer(transfer: OpenE2eeMediaTransfer): void {
    if (transfer.closed) {
      return;
    }
    if (transfer.ttlTimer !== null) {
      clearTimeout(transfer.ttlTimer);
      transfer.ttlTimer = null;
    }
    if (this.mediaTransferTtlMs > 0) {
      transfer.ttlTimer = setTimeout(() => {
        this.closeMediaTransfer(transfer, {
          code: "INVALID_REQUEST",
          message: "Media transfer expired",
        });
      }, this.mediaTransferTtlMs);
      transfer.ttlTimer.unref();
    }
  }

  private closeMediaTransfer(
    transfer: OpenE2eeMediaTransfer,
    errorForInFlight?: { readonly code: MediaErrorCode; readonly message: string },
  ): void {
    if (transfer.closed) {
      return;
    }
    transfer.closed = true;
    if (transfer.ttlTimer !== null) {
      clearTimeout(transfer.ttlTimer);
      transfer.ttlTimer = null;
    }
    transfer.client.mediaTransfers.delete(transfer.transferId);
    for (const inflight of Array.from(transfer.client.inFlightMediaReads)) {
      if (inflight.transferId === transfer.transferId) {
        inflight.cancelled = true;
        transfer.client.inFlightMediaReads.delete(inflight);
        if (errorForInFlight && transfer.client.ws.readyState === WebSocket.OPEN) {
          this.sendMediaError(
            transfer.client,
            inflight.requestId,
            errorForInFlight.code,
            errorForInFlight.message,
          );
        }
      }
    }
    const handle = transfer.handle;
    transfer.handle = null;
    transfer.handlePromise = null;
    if (handle) {
      void handle.close().catch(() => undefined);
    }
    if (!transfer.released) {
      transfer.released = true;
      try {
        transfer.release();
      } catch {
        // ignore retainer release error
      }
    }
  }

  private closeAllClientMediaTransfers(client: ClientSubscriptionState): void {
    for (const inflight of client.inFlightMediaReads) {
      inflight.cancelled = true;
    }
    client.inFlightMediaReads.clear();
    for (const transfer of Array.from(client.mediaTransfers.values())) {
      this.closeMediaTransfer(transfer);
    }
    client.mediaTransfers.clear();
  }

  private async handleMediaOpen(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "media.open" }>,
  ): Promise<void> {
    if (
      client.mediaTransfers.size + client.pendingMediaOpens >=
      MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT
    ) {
      this.sendMediaError(
        client,
        frame.requestId,
        "TRANSFER_BUSY",
        `Maximum concurrent open media transfers (${MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT}) reached`,
      );
      return;
    }
    if (!this.mediaBackend) {
      this.sendMediaError(client, frame.requestId, "NOT_FOUND", "Media backend is not configured");
      return;
    }
    let target: MediaTicketTarget;
    if (frame.target !== undefined) {
      if (!isMediaTicketTarget(frame.target)) {
        this.sendMediaError(client, frame.requestId, "INVALID_REQUEST", "Invalid media target");
        return;
      }
      target = frame.target;
    } else if (typeof frame.artifactId === "string" && frame.artifactId.length > 0) {
      target = {
        kind: "artifact",
        artifactId: frame.artifactId,
        ...(frame.preferMp4 !== undefined ? { preferMp4: frame.preferMp4 } : {}),
      };
    } else {
      this.sendMediaError(
        client,
        frame.requestId,
        "INVALID_REQUEST",
        "media.open requires target or artifactId",
      );
      return;
    }
    if (target.kind === "project_file" && !this.canReadProjectMedia(client, target.projectId)) {
      this.sendMediaError(client, frame.requestId, "FORBIDDEN", "Project file access denied");
      return;
    }
    const targetLabelId =
      target.kind !== "diff_blob"
        ? getMediaTicketTargetId(target)
        : `diff_blob:${target.threadId}:${target.blobOid}`;
    client.pendingMediaOpens += 1;
    let release: (() => void) | null = null;
    try {
      const preferMp4 =
        Boolean(frame.preferMp4) || (target.kind !== "diff_blob" && Boolean(target.preferMp4));
      const resolved = await this.mediaBackend.resolveTarget(client.authContext, target, {
        preferMp4,
      });
      if (!resolved.ok) {
        if (this.clients.has(client.ws)) {
          this.sendMediaError(client, frame.requestId, resolved.code, resolved.message);
        }
        return;
      }
      release = resolved.retain();
      if (
        this.closed ||
        !this.clients.has(client.ws) ||
        client.ws.readyState !== WebSocket.OPEN ||
        !this.isClientStillAuthorized(client)
      ) {
        return;
      }
      if (await this.isTargetHidden(target.kind, resolved.projectId, resolved.threadId)) {
        this.sendMediaError(client, frame.requestId, "HIDDEN", "Media target is hidden");
        return;
      }
      if (!classifyMediaMimeType(resolved.mimeType)) {
        this.sendMediaError(
          client,
          frame.requestId,
          "UNSUPPORTED_MEDIA_TYPE",
          `Unsupported media MIME type: ${resolved.mimeType}`,
        );
        return;
      }
      if (client.mediaTransfers.size >= MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT) {
        this.sendMediaError(
          client,
          frame.requestId,
          "TRANSFER_BUSY",
          `Maximum concurrent open media transfers (${MAX_OPEN_MEDIA_TRANSFERS_PER_CLIENT}) reached`,
        );
        return;
      }
      if (target.kind === "project_file" && !this.canReadProjectMedia(client, target.projectId)) {
        this.sendMediaError(client, frame.requestId, "FORBIDDEN", "Project file access denied");
        return;
      }
      const transferId = randomUUID();
      const transferRelease = release;
      release = null;
      const transfer: OpenE2eeMediaTransfer = {
        transferId,
        client,
        targetKind: target.kind,
        artifactId: targetLabelId,
        resolved,
        projectId: resolved.projectId,
        threadId: resolved.threadId,
        totalBytes: resolved.byteLength,
        sha256: resolved.sha256,
        release: transferRelease,
        handle: null,
        handlePromise: null,
        ttlTimer: null,
        closed: false,
        released: false,
      };
      client.mediaTransfers.set(transferId, transfer);
      this.touchMediaTransfer(transfer);
      this.sendFrame(client.ws, {
        t: "mediaOpened",
        requestId: frame.requestId,
        transferId,
        mimeType: resolved.mimeType,
        totalBytes: resolved.byteLength,
        sha256: resolved.sha256,
        transcodeStatus: resolveTranscodeStatus(resolved, preferMp4),
      });
    } catch (err) {
      if (this.clients.has(client.ws)) {
        this.sendMediaError(
          client,
          frame.requestId,
          "INTERNAL",
          err instanceof Error ? err.message : "Failed to open media transfer",
        );
      }
    } finally {
      client.pendingMediaOpens = Math.max(0, client.pendingMediaOpens - 1);
      if (release) {
        try {
          release();
        } catch {
          // ignore retainer release error
        }
      }
    }
  }

  private handleMediaReadChunk(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "media.readChunk" }>,
  ): void {
    const transfer = client.mediaTransfers.get(frame.transferId);
    if (!transfer || transfer.closed) {
      this.sendMediaError(
        client,
        frame.requestId,
        "NOT_FOUND",
        `Media transfer ${frame.transferId} is not open`,
      );
      return;
    }
    if (this.isTargetHiddenInState(transfer.targetKind, transfer.projectId, transfer.threadId)) {
      this.closeMediaTransfer(transfer);
      this.sendMediaError(client, frame.requestId, "HIDDEN", "Media target is hidden");
      return;
    }
    if (!Number.isSafeInteger(frame.offset) || frame.offset < 0) {
      this.sendMediaError(client, frame.requestId, "INVALID_REQUEST", "Invalid chunk offset");
      return;
    }
    if (frame.offset > transfer.totalBytes) {
      this.sendMediaError(
        client,
        frame.requestId,
        "RANGE_NOT_SATISFIABLE",
        "Requested chunk offset exceeds total byte length",
      );
      return;
    }
    if (!Number.isFinite(frame.length) || Math.floor(frame.length) < 1) {
      this.sendMediaError(client, frame.requestId, "INVALID_REQUEST", "Invalid chunk length");
      return;
    }
    if (client.inFlightMediaReads.size >= MAX_IN_FLIGHT_MEDIA_READS_PER_CLIENT) {
      this.sendMediaError(
        client,
        frame.requestId,
        "TRANSFER_BUSY",
        `Maximum concurrent media chunk reads (${MAX_IN_FLIGHT_MEDIA_READS_PER_CLIENT}) reached on this connection`,
      );
      return;
    }

    const clampedLength = Math.min(Math.floor(frame.length), MAX_E2EE_MEDIA_CHUNK_BYTES);
    const bytesToRead = Math.min(clampedLength, transfer.totalBytes - frame.offset);
    this.touchMediaTransfer(transfer);

    let hasDeferredAlready = false;
    for (const existing of client.inFlightMediaReads) {
      if (existing.deferred && !existing.cancelled) {
        hasDeferredAlready = true;
        break;
      }
    }

    const inFlight: InFlightE2eeMediaRead = {
      requestId: frame.requestId,
      transferId: frame.transferId,
      offset: frame.offset,
      length: bytesToRead,
      deferred: false,
      executing: false,
      cancelled: false,
    };
    client.inFlightMediaReads.add(inFlight);

    if (
      hasDeferredAlready ||
      this.getClientBufferedAmount(client.ws, client) > this.getE2eeMediaHighWaterMark() ||
      this.hasPendingStreamForClient(client)
    ) {
      inFlight.deferred = true;
      this.scheduleFlush();
      return;
    }

    void this.executeMediaChunkRead(client, transfer, inFlight);
  }

  private flushDeferredMediaReads(forceIgnoreBackpressure: boolean): boolean {
    let anyDeferred = false;
    const mediaHighWater = this.getE2eeMediaHighWaterMark();
    for (const client of Array.from(this.clients.values())) {
      if (client.inFlightMediaReads.size === 0) {
        continue;
      }
      for (const inFlight of Array.from(client.inFlightMediaReads)) {
        if (!inFlight.deferred || inFlight.executing || inFlight.cancelled) {
          continue;
        }
        if (client.ws.readyState !== WebSocket.OPEN || !this.isClientStillAuthorized(client)) {
          break;
        }
        if (
          !forceIgnoreBackpressure &&
          this.getClientBufferedAmount(client.ws, client) > mediaHighWater
        ) {
          anyDeferred = true;
          break;
        }
        const transfer = client.mediaTransfers.get(inFlight.transferId);
        if (!transfer || transfer.closed) {
          client.inFlightMediaReads.delete(inFlight);
          this.sendMediaError(
            client,
            inFlight.requestId,
            "NOT_FOUND",
            `Media transfer ${inFlight.transferId} is not open`,
          );
          continue;
        }
        inFlight.deferred = false;
        void this.executeMediaChunkRead(client, transfer, inFlight);
      }
    }
    return anyDeferred;
  }

  private async readChunkBytesFromTransfer(
    transfer: OpenE2eeMediaTransfer,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    if (length === 0) {
      return Buffer.alloc(0);
    }
    if (transfer.resolved.readRange) {
      const slice = await transfer.resolved.readRange(offset, length);
      if (slice.byteLength !== length) {
        throw new Error(`Expected ${length} bytes from media readRange, got ${slice.byteLength}`);
      }
      return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength);
    }
    if (transfer.resolved.openHandle || transfer.resolved.filePath) {
      let handle = transfer.handle;
      if (!handle) {
        if (!transfer.handlePromise) {
          const openPromise = (
            transfer.resolved.openHandle
              ? transfer.resolved.openHandle()
              : open(
                  transfer.resolved.filePath as string,
                  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
                )
          ).then(
            async (opened) => {
              if (transfer.closed) {
                await opened.close().catch(() => undefined);
                throw new Error("Media transfer closed while opening handle");
              }
              transfer.handle = opened;
              transfer.handlePromise = null;
              return opened;
            },
            (err) => {
              transfer.handlePromise = null;
              throw err;
            },
          );
          transfer.handlePromise = openPromise;
        }
        handle = await transfer.handlePromise;
      }
      if (transfer.closed) {
        throw new Error("Media transfer closed while reading chunk");
      }
      const buf = Buffer.allocUnsafe(length);
      let totalRead = 0;
      while (totalRead < length) {
        const { bytesRead } = await handle.read(
          buf,
          totalRead,
          length - totalRead,
          offset + totalRead,
        );
        if (bytesRead === 0) {
          throw new Error("Unexpected EOF while reading media chunk");
        }
        totalRead += bytesRead;
      }
      return buf;
    }
    if (transfer.resolved.fd !== undefined) {
      return readFromFd(transfer.resolved.fd, offset, length);
    }
    if (transfer.resolved.openReadStream) {
      const stream = transfer.resolved.openReadStream({
        start: offset,
        end: offset + length - 1,
      });
      return readFromStreamExact(stream, length);
    }
    throw new Error("MediaResolvedTarget has no readable data source");
  }

  private async executeMediaChunkRead(
    client: ClientSubscriptionState,
    transfer: OpenE2eeMediaTransfer,
    inFlight: InFlightE2eeMediaRead,
  ): Promise<void> {
    inFlight.executing = true;
    try {
      if (
        inFlight.cancelled ||
        transfer.closed ||
        this.closed ||
        !this.clients.has(client.ws) ||
        client.ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      const chunk = await this.readChunkBytesFromTransfer(
        transfer,
        inFlight.offset,
        inFlight.length,
      );
      if (
        inFlight.cancelled ||
        transfer.closed ||
        this.closed ||
        !this.clients.has(client.ws) ||
        client.ws.readyState !== WebSocket.OPEN ||
        !this.isClientStillAuthorized(client)
      ) {
        return;
      }
      if (await this.isTargetHidden(transfer.targetKind, transfer.projectId, transfer.threadId)) {
        this.closeMediaTransfer(transfer);
        this.sendMediaError(client, inFlight.requestId, "HIDDEN", "Media target is hidden");
        return;
      }
      if (
        transfer.targetKind === "project_file" &&
        !this.canReadProjectMedia(client, transfer.projectId ?? "")
      ) {
        this.closeMediaTransfer(transfer);
        this.sendMediaError(client, inFlight.requestId, "FORBIDDEN", "Project file access denied");
        return;
      }
      client.inFlightMediaReads.delete(inFlight);
      this.touchMediaTransfer(transfer);
      const eof = inFlight.offset + chunk.byteLength >= transfer.totalBytes;
      this.sendFrame(client.ws, {
        t: "mediaChunk",
        requestId: inFlight.requestId,
        transferId: inFlight.transferId,
        offset: inFlight.offset,
        dataBase64Url: chunk.toString("base64url"),
        eof,
      });
    } catch (err) {
      client.inFlightMediaReads.delete(inFlight);
      if (
        !inFlight.cancelled &&
        !transfer.closed &&
        !this.closed &&
        this.clients.has(client.ws) &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        this.sendMediaError(
          client,
          inFlight.requestId,
          "INTERNAL",
          err instanceof Error ? err.message : "Failed to read media chunk",
        );
      }
    } finally {
      if (!inFlight.deferred) {
        client.inFlightMediaReads.delete(inFlight);
      }
    }
  }

  private handleMediaClose(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "media.close" }>,
  ): void {
    const transfer = client.mediaTransfers.get(frame.transferId);
    if (transfer) {
      this.closeMediaTransfer(transfer, {
        code: "INVALID_REQUEST",
        message: "Media transfer closed",
      });
    }
  }

  private async handleMediaListHistory(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "media.listHistory" }>,
  ): Promise<void> {
    try {
      const state = this.commandQueue.getState();
      const threadProjectId = state.threads[frame.threadId]?.projectId ?? null;
      if (await this.isTargetHidden("artifact", threadProjectId, frame.threadId)) {
        this.sendMediaError(client, frame.requestId, "HIDDEN", "Thread or project is hidden");
        return;
      }
      const requestedLimit = frame.limit ?? MAX_SNAPSHOT_MEDIA_ARTIFACTS_PER_SCOPE;
      const limit = Math.max(1, Math.min(100, Math.floor(requestedLimit)));
      let artifacts: readonly MediaArtifact[];
      let hasMore: boolean;

      if (this.mediaBackend?.listHistory) {
        const result = await this.mediaBackend.listHistory(
          frame.threadId,
          frame.beforeCreatedAt,
          limit,
        );
        if (Array.isArray(result)) {
          hasMore = result.length > limit;
          artifacts = hasMore ? result.slice(0, limit) : result;
        } else {
          const page = result as {
            readonly artifacts: readonly MediaArtifact[];
            readonly hasMore: boolean;
          };
          artifacts = page.artifacts;
          hasMore = page.hasMore;
        }
      } else {
        const rows = this.mainDb.listMediaArtifactsByThread(
          frame.threadId,
          frame.beforeCreatedAt,
          limit + 1,
        );
        hasMore = rows.length > limit;
        artifacts = hasMore ? rows.slice(0, limit) : rows;
      }

      if (!this.clients.has(client.ws) || !this.isClientStillAuthorized(client)) {
        return;
      }
      this.sendFrame(client.ws, {
        t: "mediaHistory",
        requestId: frame.requestId,
        threadId: frame.threadId,
        artifacts,
        hasMore,
      });
    } catch (err) {
      if (this.clients.has(client.ws)) {
        this.sendMediaError(
          client,
          frame.requestId,
          "INTERNAL",
          err instanceof Error ? err.message : "Failed to list media history",
        );
      }
    }
  }
}
