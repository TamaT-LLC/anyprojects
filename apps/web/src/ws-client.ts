import {
  CHAT_SCOPE,
  type ClientCommandPayload,
  type ClientFrame,
  type CloudflaredMode,
  type CommandCatalog,
  DEFAULT_TIMELINE_PAGE_LIMIT,
  type ElicitationAction,
  type ElicitationResponseContent,
  type EngineAuthAction,
  type EngineAuthResult,
  type EngineId,
  type ExtraAllowedCommandRule,
  type FilePreviewAction,
  type FilePreviewResult,
  type FormalVerificationCatalog,
  type GenerateReviewGuide,
  type GroupDetails,
  type GroupDispatchQuery,
  HTML_ARTIFACT_MAX_BYTES,
  type HtmlArtifactSummary,
  isClientFrameAllowedForAuthContext,
  isDiffRequest,
  isFilePreviewResult,
  isPrivilegedResultFrame,
  isPrivilegedSessionFrame,
  isProjectInstructionsReply,
  isSurfaceValues,
  isValidPrivilegedInput,
  LOCAL_WS_TOKEN_HEADER,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  MAX_INHERITED_MCP_SERVERS,
  MAX_TIMELINE_PAGE_LIMIT,
  type MaxRepairAttempts,
  type MediaErrorCode,
  type MediaTicketTarget,
  type ModelCatalog,
  type PermissionDecision,
  type PermissionMode,
  type PrivilegedCommandSummary,
  type PrivilegedRequestAction,
  type PrivilegedSessionView,
  type ProjectInstructionsReply,
  type PushPlatform,
  type PushPrivacyMode,
  type PushSubscriptionFilter,
  parseMobilePairingQrPayload,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RecentRoutingOutcomesSummary,
  type RemoteScope,
  type RemoteSleepPolicy,
  type RepoGroupCommand,
  type RepositoryDirectory,
  type RepositoryInstructions,
  type ReviewGuideFrame,
  type ReviewGuideRequest,
  type RoutingPreset,
  type RoutingSlot,
  type ServerFrame,
  type SharedContextEntryDocName,
  type SharedContextSection,
  type SlotRouteOverridesPatch,
  type SubscriptionConfig,
  type SurfaceDraft,
  type SurfaceDraftReply,
  type SurfaceDraftRequest,
  type SurfaceTarget,
  type TaskStatus,
  type ThreadDiffScope,
  type ThreadOrigin,
  type ThreadRole,
  type VerificationCommandSpec,
  type VerificationReply,
  type VerificationTarget,
} from "@anyprojects/contracts";
import { batch, createSignal, untrack } from "solid-js";
import { ulid } from "ulid";
import {
  isLocalPreviewConnection,
  isPreviewResult,
  type ObservePreviews,
} from "./arena-preview.js";
import { isCommandCatalog } from "./command-options.js";
import { t as tr } from "./i18n/index.js";
import { isModelCatalog } from "./model-options.js";
import {
  appendLocalWsTokenToWsUrl,
  appendPairingTokenToWsUrl,
  consumeLocalWsTokenFromWindow,
  consumePairingTokenFromWindow,
  isDirectLoopbackHostname,
  isLoopbackHostname,
  isPlausibleLocalWsToken,
  isTrustedPairingTokenWsUrl,
  type RemoteAuthState,
  resolveRemoteAuthStateForCloseCode,
  WS_CLOSE_BIOMETRIC_LOCKED,
  type WsTokenTrustOptions,
} from "./remote-auth.js";
import { isPendingChatCommand, isPrivilegedTerminal, type WorkspaceStore } from "./store.js";

export class MediaWsRequestError extends Error {
  readonly code: MediaErrorCode | "CONNECTION_CLOSED" | "NOT_CONNECTED";

  constructor(code: MediaErrorCode | "CONNECTION_CLOSED" | "NOT_CONNECTED", message: string) {
    super(message);
    this.name = "MediaWsRequestError";
    this.code = code;
  }
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface WebSocketLike {
  /** 通信を行わないモバイルデモ専用。サーバーの snapshot からは設定しない。 */
  readonly offlineDemo?: true;
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

const WS_OPEN = 1;
const MAX_CONCURRENT_HTML_REQUESTS = 4;
const DEFAULT_SERVER_PORT = "43120";
const INITIAL_RECONNECT_MS = 500;
const PRE_PARSED_FRAME_SYMBOL = Symbol.for("anyprojects.ws.preParsedFrame");
const MAX_RECONNECT_MS = 5_000;
const DEFAULT_DIFF_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RESUME_VERIFY_TIMEOUT_MS = 3_000;

function isLoopbackWsUrl(wsUrl: string): boolean {
  try {
    const parsed = new URL(wsUrl);
    if (
      (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export interface PickRepositoryDirectoriesOptions {
  readonly defaultPath?: string;
  readonly multiple?: boolean;
  readonly title?: string;
}

export interface PickRepositoryDirectoriesResult {
  readonly supported: boolean;
  readonly cancelled: boolean;
  readonly paths: readonly string[];
  readonly reason?: "busy" | "timeout" | "error";
}

interface DesktopBridgeSubset {
  readonly getLocalWsToken?: (hostId: string) => Promise<string | null>;
  readonly pickRepositoryDirectories?: (options?: PickRepositoryDirectoriesOptions) => Promise<{
    readonly cancelled: boolean;
    readonly paths: readonly string[];
    readonly error?: boolean;
  }>;
}

function getDesktopBridge(): DesktopBridgeSubset | null {
  if (typeof window === "undefined") {
    return null;
  }
  return (window as { anyprojectsDesktop?: DesktopBridgeSubset }).anyprojectsDesktop ?? null;
}

function getDesktopLocalWsTokenFetcher(
  hostId: string | undefined,
): (() => Promise<string | null>) | null {
  const bridge = getDesktopBridge();
  if (!hostId) return null;
  const fn = bridge?.getLocalWsToken;
  return typeof fn === "function" ? () => fn.call(bridge, hostId) : null;
}

function getDesktopDirectoryPicker():
  | ((options?: PickRepositoryDirectoriesOptions) => Promise<{
      readonly cancelled: boolean;
      readonly paths: readonly string[];
      readonly error?: boolean;
    }>)
  | null {
  const bridge = getDesktopBridge();
  const fn = bridge?.pickRepositoryDirectories;
  return typeof fn === "function" ? (options) => fn.call(bridge, options) : null;
}

export type EpochClaim =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly duplicateOf: string };

export interface WorkspaceWsClientOptions {
  readonly surfaceHostId?: () => string | null;
  readonly onSurfaceDirty?: (dirty: boolean) => void;
  readonly acceptEpoch?: (epoch: string) => EpochClaim;
  readonly foreground?: boolean;
  readonly desktopTokenHostId?: string;
  readonly requireFreshMobileSnapshot?: boolean;
  readonly requireFreshDesktopSnapshot?: boolean;
  readonly resumeVerifyTimeoutMs?: number;
  readonly store: WorkspaceStore;
  readonly url?: string | null;
  readonly initialProjectId?: string;
  readonly createSocket?: (url: string) => WebSocketLike;
  readonly autoConnect?: boolean;
  readonly diffRequestTimeoutMs?: number;
  /**
   * Remote pairing token (`apd_...`). `undefined` = consume `?token=` from the page URL once on
   * boot; `null` = no token. Kept in memory only (never written to Web Storage).
   */
  readonly pairingToken?: string | null;
  /**
   * Local loopback WS token (`apl_...`). `undefined` = consume `?localToken=` or dev global once
   * on boot; `null` = no local token. Kept in memory only (never written to Web Storage).
   */
  readonly localToken?: string | null;
  /** Additional explicitly trusted `ws:` / `wss:` origins allowed to receive the pairing token. */
  readonly trustedWsOrigins?: readonly string[];
  /** Explicitly allows `wss://*.ts.net` targets to receive the pairing token when configured. */
  readonly allowTailscaleWss?: boolean;
  /**
   * Coalesces contiguous high-frequency `stream` frames into one `requestAnimationFrame` batch
   * when running in a browser (flushing synchronously before any non-stream frame so ordering
   * and zero-flicker length checks remain exact). Defaults to `true` when rAF is available.
   */
  readonly batchStreams?: boolean;
  /**
   * When `true`, sends `excludeArchivedHistory: true` on `subscribe` so the server omits
   * timeline payloads for unselected archived threads; clients hydrate them on demand via
   * `requestThreadHistory`. Defaults to `false`.
   */
  readonly excludeArchivedHistory?: boolean;
  /** Timeout in milliseconds before an in-flight `requestTimelinePage` fails and allows retry. */
  readonly timelinePageTimeoutMs?: number;
}

/**
 * Resolves the daemon WebSocket URL (`ws://127.0.0.1:<port>/ws`) from:
 * 1. explicit `overrideUrl`
 * 2. URL query `?ws=...` or `?port=...`
 * 3. same-origin `/ws` when the page itself is served from a non-loopback host (Tailscale
 *    `tailscale serve` remote view: `https://<dnsName>/` -> `wss://<dnsName>/ws`)
 * 4. Vite env `VITE_WS_URL` or `VITE_SERVER_PORT`
 * 5. fallback `ws://127.0.0.1:43120/ws`
 */
export function resolveWsUrl(overrideUrl?: string): string {
  if (overrideUrl && overrideUrl.trim().length > 0) {
    return overrideUrl.trim();
  }

  if (typeof window !== "undefined" && window.location) {
    const params = new URLSearchParams(window.location.search);
    const queryWs = params.get("ws");
    if (queryWs && queryWs.trim().length > 0) {
      return queryWs.trim();
    }
    const queryPort = params.get("port");
    if (queryPort && /^\d+$/.test(queryPort.trim())) {
      return `ws://127.0.0.1:${queryPort.trim()}/ws`;
    }
    const sameOrigin = resolveSameOriginRemoteWsUrl(window.location);
    if (sameOrigin) {
      return sameOrigin;
    }
  }

  const envRecord = (import.meta as { env?: Record<string, string | undefined> }).env;
  const envWs = envRecord?.VITE_WS_URL;
  if (envWs && envWs.trim().length > 0) {
    return envWs.trim();
  }
  const envPort = envRecord?.VITE_SERVER_PORT;
  const port = envPort && /^\d+$/.test(envPort.trim()) ? envPort.trim() : DEFAULT_SERVER_PORT;
  return `ws://127.0.0.1:${port}/ws`;
}

function isServerFrame(value: unknown): value is ServerFrame {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as { t?: unknown; requestId?: unknown };
  const t = obj.t;
  if (t === "groupDispatchReceipt") {
    const frame = value as Partial<Extract<ServerFrame, { t: "groupDispatchReceipt" }>>;
    if (typeof frame.requestId !== "string") return false;
    if (frame.ok === false)
      return frame.code === "DISPATCH_ID_CONFLICT" || frame.code === "REMOTE_SCOPE_FORBIDDEN";
    return (
      frame.ok === true &&
      (frame.deliveries === null ||
        (Array.isArray(frame.deliveries) &&
          frame.deliveries.length > 0 &&
          frame.deliveries.every(
            (d) =>
              typeof d?.intakeId === "string" &&
              typeof d.projectId === "string" &&
              typeof d.coordinatorThreadId === "string",
          )))
    );
  }
  if (t === "mcpReadiness") {
    const frame = value as Partial<import("@anyprojects/contracts").McpReadiness>;
    return (
      typeof frame.threadId === "string" &&
      typeof frame.turnId === "string" &&
      typeof frame.attempt === "number" &&
      Number.isSafeInteger(frame.attempt) &&
      frame.attempt > 0 &&
      typeof frame.phase === "string" &&
      ["preparing", "ready", "cleared", "timed_out"].includes(frame.phase) &&
      Array.isArray(frame.servers) &&
      frame.servers.every(
        (s) =>
          typeof s?.name === "string" &&
          ["preparing", "ready", "startup_error", "admin_disabled", "unknown"].includes(s.state),
      )
    );
  }
  if (t === "antigravityMcpStatus")
    return (
      typeof obj.requestId === "string" &&
      "status" in value &&
      !!value.status &&
      typeof value.status === "object" &&
      "sourceServers" in value.status &&
      Array.isArray(value.status.sourceServers)
    );
  if (t === "privileged.result") return isPrivilegedResultFrame(value);
  if (t === "privileged.session") return isPrivilegedSessionFrame(value);
  if (t === "engineAuth.result")
    return typeof obj.requestId === "string" && "ok" in value && typeof value.ok === "boolean";
  if (t === "engineAuth.session")
    return "session" in value && !!value.session && typeof value.session === "object";
  if (t === "attachment.result") return typeof obj.requestId === "string";
  if (t === "verificationCatalog" || t === "verificationArtifact") {
    const f = value as {
      catalog?: Partial<FormalVerificationCatalog>;
      content?: unknown;
      path?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      (t === "verificationCatalog"
        ? typeof f.catalog?.hasHarness === "boolean" &&
          Array.isArray(f.catalog.tla) &&
          Array.isArray(f.catalog.lean) &&
          Array.isArray(f.catalog.ui) &&
          Array.isArray(f.catalog.boundaries)
        : typeof f.path === "string" && (typeof f.content === "string" || f.content === null))
    );
  }
  if (t === "projectInstructions") return isProjectInstructionsReply(value);
  if (t === "surfaceDraft") {
    const f = value as Partial<SurfaceDraftReply>;
    if (typeof f.requestId !== "string" || typeof f.ok !== "boolean") return false;
    if (!f.ok && "code" in f && f.code !== "CONFLICT") return true;
    return (
      "draft" in f &&
      !!f.draft &&
      Number.isSafeInteger(f.draft.baseRevision) &&
      Number.isSafeInteger(f.draft.draftVersion) &&
      isSurfaceValues(f.draft.values)
    );
  }
  if (t === "htmlArtifact") {
    return (
      typeof obj.requestId === "string" &&
      "ok" in value &&
      (value.ok === false ||
        (value.ok === true &&
          "artifact" in value &&
          !!value.artifact &&
          typeof value.artifact === "object" &&
          "html" in value &&
          typeof value.html === "string" &&
          value.html.length <= HTML_ARTIFACT_MAX_BYTES))
    );
  }
  if (t === "filePreview.result") {
    return (
      typeof obj.requestId === "string" &&
      isFilePreviewResult((value as { result?: unknown }).result)
    );
  }
  if (t === "filePreview.revoked") {
    return "id" in value && typeof value.id === "string" && value.id.length <= 128;
  }
  if (t === "stream" || t === "delta") {
    return true;
  }
  if (t === "repositoryDirectory") return typeof obj.requestId === "string" && "directory" in value;
  if (t === "repositoryDirectoryPickResult") {
    const frame = value as {
      supported?: unknown;
      cancelled?: unknown;
      paths?: unknown;
      reason?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.supported === "boolean" &&
      typeof frame.cancelled === "boolean" &&
      Array.isArray(frame.paths) &&
      frame.paths.every((p) => typeof p === "string") &&
      (frame.reason === undefined ||
        frame.reason === "busy" ||
        frame.reason === "timeout" ||
        frame.reason === "error")
    );
  }
  if (t === "modelCatalog") {
    return (
      typeof obj.requestId === "string" && isModelCatalog((value as { catalog?: unknown }).catalog)
    );
  }
  if (t === "commandCatalog") {
    return (
      typeof obj.requestId === "string" &&
      isCommandCatalog((value as { catalog?: unknown }).catalog)
    );
  }
  if (t === "engineBinaryUpdateResult") {
    const result = value as Partial<Extract<ServerFrame, { t: "engineBinaryUpdateResult" }>>;
    return (
      typeof result.ok === "boolean" &&
      (result.requestId === undefined || typeof result.requestId === "string") &&
      (result.ok ||
        result.error === "forbidden" ||
        result.error === "safe_mode" ||
        result.error === "unsupported")
    );
  }
  if (t === "engineUsage") {
    const usage = (value as { usage?: unknown }).usage;
    return (
      typeof obj.requestId === "string" &&
      typeof usage === "object" &&
      usage !== null &&
      "engines" in usage
    );
  }
  if (t === "routingOutcomes") {
    const f = value as Partial<Extract<ServerFrame, { t: "routingOutcomes" }>>;
    return (
      typeof f.requestId === "string" &&
      typeof f.projectId === "string" &&
      (f.summary === null ||
        (typeof f.summary?.maxSamplesPerSlot === "number" &&
          Array.isArray(f.summary.slots) &&
          f.summary.slots.every((slot) => Array.isArray(slot?.generations))))
    );
  }
  if (t === "arenaPreview") {
    const frame = value as { arenaId?: unknown; previews?: unknown };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.arenaId === "string" &&
      Array.isArray(frame.previews) &&
      frame.previews.length <= 4 &&
      frame.previews.every(isPreviewResult)
    );
  }
  if (t === "reviewGuide.changed" || t === "reviewGuide" || t === "reviewGuideFile") {
    const frame = value as Partial<ReviewGuideFrame>;
    if (typeof frame.repoId !== "string" || typeof frame.prUrl !== "string") return false;
    if (frame.t === "reviewGuide.changed") return typeof frame.projectId === "string";
    return (
      typeof obj.requestId === "string" &&
      "result" in frame &&
      (frame.result === null ||
        (typeof frame.result === "object" &&
          (frame.t === "reviewGuideFile"
            ? typeof frame.path === "string" && typeof frame.result.patch === "string"
            : "guide" in frame.result && "attempt" in frame.result && "freshness" in frame.result)))
    );
  }
  if (t === "diff" || t === "snapshot") {
    return obj.requestId === undefined || typeof obj.requestId === "string";
  }
  if (t === "threadHistory") {
    const frame = value as {
      threadId?: unknown;
      timeline?: unknown;
      items?: unknown;
      elicitations?: unknown;
      permissions?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.threadId === "string" &&
      Array.isArray(frame.timeline) &&
      typeof frame.items === "object" &&
      frame.items !== null &&
      !Array.isArray(frame.items) &&
      (frame.elicitations === undefined ||
        (typeof frame.elicitations === "object" &&
          frame.elicitations !== null &&
          !Array.isArray(frame.elicitations))) &&
      (frame.permissions === undefined ||
        (typeof frame.permissions === "object" &&
          frame.permissions !== null &&
          !Array.isArray(frame.permissions)))
    );
  }
  if (t === "timelinePage") {
    const frame = value as {
      threadId?: unknown;
      itemIds?: unknown;
      items?: unknown;
      turns?: unknown;
      elicitations?: unknown;
      permissions?: unknown;
      hasMore?: unknown;
      oldestOrdinal?: unknown;
      error?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.threadId === "string" &&
      Array.isArray(frame.itemIds) &&
      frame.itemIds.every((id) => typeof id === "string") &&
      typeof frame.items === "object" &&
      frame.items !== null &&
      !Array.isArray(frame.items) &&
      typeof frame.turns === "object" &&
      frame.turns !== null &&
      !Array.isArray(frame.turns) &&
      (frame.elicitations === undefined ||
        (typeof frame.elicitations === "object" &&
          frame.elicitations !== null &&
          !Array.isArray(frame.elicitations))) &&
      (frame.permissions === undefined ||
        (typeof frame.permissions === "object" &&
          frame.permissions !== null &&
          !Array.isArray(frame.permissions))) &&
      typeof frame.hasMore === "boolean" &&
      (frame.oldestOrdinal === null ||
        (typeof frame.oldestOrdinal === "number" && Number.isSafeInteger(frame.oldestOrdinal))) &&
      (frame.error === undefined || typeof frame.error === "string")
    );
  }
  if (t === "mobile.pairingTicketIssued") {
    const frame = value as { commandId?: unknown; qrPayload?: unknown };
    if (
      typeof frame.commandId !== "string" ||
      typeof frame.qrPayload !== "object" ||
      frame.qrPayload === null
    ) {
      return false;
    }
    const normalizedQr = parseMobilePairingQrPayload(frame.qrPayload);
    if (!normalizedQr) {
      return false;
    }
    frame.qrPayload = normalizedQr;
    return true;
  }
  if (t === "mediaTicket") {
    const frame = value as { url?: unknown; expiresAt?: unknown };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.url === "string" &&
      typeof frame.expiresAt === "number"
    );
  }
  if (t === "mediaOpened") {
    const frame = value as {
      transferId?: unknown;
      mimeType?: unknown;
      totalBytes?: unknown;
      sha256?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.transferId === "string" &&
      typeof frame.mimeType === "string" &&
      typeof frame.totalBytes === "number" &&
      typeof frame.sha256 === "string"
    );
  }
  if (t === "mediaChunk") {
    const frame = value as {
      transferId?: unknown;
      offset?: unknown;
      dataBase64Url?: unknown;
      eof?: unknown;
    };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.transferId === "string" &&
      typeof frame.offset === "number" &&
      typeof frame.dataBase64Url === "string" &&
      typeof frame.eof === "boolean"
    );
  }
  if (t === "mediaHistory") {
    const frame = value as { threadId?: unknown; artifacts?: unknown; hasMore?: unknown };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.threadId === "string" &&
      Array.isArray(frame.artifacts) &&
      typeof frame.hasMore === "boolean"
    );
  }
  if (t === "mediaError") {
    const frame = value as { code?: unknown; message?: unknown };
    return (
      typeof obj.requestId === "string" &&
      typeof frame.code === "string" &&
      typeof frame.message === "string"
    );
  }
  return (
    t === "stream.reset" ||
    t === "body" ||
    t === "command.ack" ||
    t === "command.error" ||
    t === "groupDetails" ||
    t === "threadSummaries" ||
    t === "space.folderLocks" ||
    t === "system" ||
    t === "device.tokenIssued"
  );
}

/** `http(s)://<non-loopback-host>` pages talk to the daemon through the same origin. */
export function resolveSameOriginRemoteWsUrl(location: {
  readonly protocol: string;
  readonly host: string;
  readonly hostname: string;
}): string | null {
  if (location.protocol !== "http:" && location.protocol !== "https:") {
    return null;
  }
  if (!location.hostname || isLoopbackHostname(location.hostname)) {
    return null;
  }
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/ws`;
}

function resolveConfiguredWsTrustOptions(options: WorkspaceWsClientOptions): WsTokenTrustOptions {
  const envRecord = (import.meta as { env?: Record<string, string | undefined> }).env;
  const trustedOrigins: string[] = [...(options.trustedWsOrigins ?? [])];
  const envWs = envRecord?.VITE_WS_URL?.trim();
  if (envWs) {
    trustedOrigins.push(envWs);
  }
  const envTrusted = envRecord?.VITE_TRUSTED_WS_ORIGINS;
  if (envTrusted) {
    for (const entry of envTrusted.split(",")) {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        trustedOrigins.push(trimmed);
      }
    }
  }
  return {
    ...(trustedOrigins.length > 0 ? { trustedOrigins } : {}),
    allowTailscaleWss: options.allowTailscaleWss ?? envRecord?.VITE_ALLOW_TAILSCALE_WSS === "true",
  };
}

export interface AttachmentHttpTarget {
  readonly endpointUrl: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface SwitchEndpointOptions {
  readonly url: string;
  readonly pairingToken?: string | null;
  readonly localToken?: string | null;
  readonly createSocket?: (url: string) => WebSocketLike;
  readonly trustedWsOrigins?: readonly string[];
  readonly allowTailscaleWss?: boolean;
  /** When `true`, resets active project/thread subscriptions before opening the new socket (e.g. host switch). */
  readonly resetSubscription?: boolean;
  /** Initial project scope to subscribe when `resetSubscription` is true (default `CHAT_SCOPE`). */
  readonly initialProjectId?: string;
}

export function createWorkspaceWsClient(options: WorkspaceWsClientOptions) {
  const { store } = options;
  const { acceptEpoch, desktopTokenHostId: optionsHostId } = options;
  let foreground = options.foreground ?? true;
  // 非プール接続では workspaceVerified が初期状態でも true。VRM は現接続の明示的な local snapshot を待つ。
  const [localAvatarSnapshot, setLocalAvatarSnapshot] = createSignal(false);
  const [groupsSynced, setGroupsSynced] = createSignal(false);
  type ReceiptListener = (result: Extract<ServerFrame, { t: "groupDispatchReceipt" }>) => void;
  const receiptListeners = new Map<string, ReceiptListener>();
  function requestGroupDispatchReceipt(request: GroupDispatchQuery, receive: ReceiptListener) {
    const requestId = ulid();
    const frame = { t: "requestGroupDispatchReceipt", requestId, request } as const;
    if (
      !groupsSynced() ||
      !isMobileWorkspaceCurrent() ||
      !isClientFrameAllowedForAuthContext(frame, store.state.authContext) ||
      !sendFrame(frame)
    )
      return;
    receiptListeners.set(requestId, receive);
    return () => {
      receiptListeners.delete(requestId);
    };
  }
  const detailListeners = new Map<string, (details: GroupDetails) => void>();
  function requestGroupDetails(
    view: "group" | "project" | "coordinator",
    id: string,
    discoveries: boolean,
    receive: (details: GroupDetails) => void,
  ) {
    const requestId = ulid();
    const frame = {
      t: "requestGroupDetails",
      ...(view === "coordinator" ? { view: "group" as const, coordinator: true } : { view }),
      id,
      requestId,
      discoveries,
    } as const;
    if (
      !groupsSynced() ||
      !isClientFrameAllowedForAuthContext(frame, store.state.authContext) ||
      !sendFrame(frame)
    )
      return () => {};
    detailListeners.set(requestId, receive);
    return () => {
      detailListeners.delete(requestId);
      sendFrame({ ...frame, id: null });
    };
  }
  const [workspaceVerified, setWorkspaceVerified] = createSignal(!acceptEpoch);
  const [duplicateOf, setDuplicateOf] = createSignal<string | null>(null);
  let activeWsUrl = options.url === null ? "" : resolveWsUrl(options.url);
  let activeWsTrustOptions = resolveConfiguredWsTrustOptions(options);
  let activeCreateSocket =
    options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);

  const [status, setStatus] = createSignal<ConnectionStatus>("disconnected");
  const [reconnectAttempt, setReconnectAttempt] = createSignal(0);
  const [awaitingMobileSnapshot, setAwaitingMobileSnapshot] = createSignal(true);
  const [mobileLastConfirmedAt, setMobileLastConfirmedAt] = createSignal<number | null>(null);
  const requireFreshMobileSnapshot = options.requireFreshMobileSnapshot === true;
  const excludeArchivedHistory = options.excludeArchivedHistory === true;
  const timelinePageTimeoutMs = options.timelinePageTimeoutMs ?? 12_000;
  const inFlightThreadHistoryRequests = new Map<string, string>();
  const inFlightTimelinePageRequests = new Map<
    string,
    {
      readonly requestId: string;
      readonly threadId: string;
      readonly projectId: string;
      readonly epoch: string | null;
      readonly generation: number;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  let timelinePageGeneration = 0;
  const isMobileWorkspaceCurrent = () =>
    !requireFreshMobileSnapshot ||
    (status() === "connected" &&
      !awaitingMobileSnapshot() &&
      (typeof document === "undefined" || !document.hidden));
  const [authState, setAuthState] = createSignal<RemoteAuthState>("ok");
  // Memory-only pairing token; never persisted to localStorage/sessionStorage and never held for untrusted WS targets.
  const consumedToken =
    options.pairingToken !== undefined ? options.pairingToken : consumePairingTokenFromWindow();
  let pairingToken: string | null =
    consumedToken !== null && isTrustedPairingTokenWsUrl(activeWsUrl, activeWsTrustOptions)
      ? consumedToken
      : null;
  const [hasPairingToken, setHasPairingToken] = createSignal(pairingToken !== null);
  const consumedLocalToken =
    options.localToken !== undefined ? options.localToken : consumeLocalWsTokenFromWindow();
  let localToken: string | null =
    consumedLocalToken !== null && isPlausibleLocalWsToken(consumedLocalToken)
      ? consumedLocalToken.trim()
      : null;
  let allowDesktopLocalToken = options.localToken === undefined;
  let desktopTokenRefreshedForAttempt = false;
  let connectGeneration = 0;

  let socket: WebSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let resumeVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingResumeRequestId: string | null = null;
  let pendingResumeLegacyEligible = false;
  const resumeVerifyTimeoutMs = options.resumeVerifyTimeoutMs ?? DEFAULT_RESUME_VERIFY_TIMEOUT_MS;
  // 全体差分は Compare の候補ごと、部分差分はインスペクターの直近 1 件だけを追跡する。
  const partialDiffKey = Symbol("inspector");
  const pendingDiffs = new Map<
    string | symbol,
    {
      threadId: string;
      scope: ThreadDiffScope;
      requestId: string;
      timer: ReturnType<typeof setTimeout> | null;
    }
  >();

  function clearResumeVerify(): void {
    if (resumeVerifyTimer !== null) {
      clearTimeout(resumeVerifyTimer);
      resumeVerifyTimer = null;
    }
    pendingResumeRequestId = null;
    pendingResumeLegacyEligible = false;
  }
  let nextDiffRequestSeq = 0;
  const diffRequestTimeoutMs = options.diffRequestTimeoutMs ?? DEFAULT_DIFF_REQUEST_TIMEOUT_MS;
  let disposed = false;
  let activeProjectId = options.initialProjectId ?? "";
  let activeLiveThreads: string[] = [];
  let skipStoreFallbackOnNextSubscribe = false;
  let hasDisconnectedOnce = false;
  let lastSentSubscriptionSocket: WebSocketLike | null = null;
  let lastSentSubscriptionKey: string | null = null;
  const unavailableAttachmentHttpEndpoints = new Set<string>();

  function normalizeSubscriptionKey(projectId: string, liveThreads: readonly string[]): string {
    if (liveThreads.length === 0) {
      return `${projectId}\0`;
    }
    if (liveThreads.length === 1) {
      return `${projectId}\0${liveThreads[0] ?? ""}`;
    }
    return `${projectId}\0${Array.from(new Set(liveThreads)).sort().join("\0")}`;
  }

  function resetSentSubscriptionState(): void {
    lastSentSubscriptionSocket = null;
    lastSentSubscriptionKey = null;
  }

  type MutableStreamFrame = { t: "stream"; mid: string; off: number; text: string };
  const pendingStreamQueue: MutableStreamFrame[] = [];
  const pendingStreamIndexByMid = new Map<string, number>();
  let streamRafId: number | null = null;
  const shouldBatchStreams = (): boolean =>
    (options.batchStreams ?? typeof globalThis.requestAnimationFrame === "function") &&
    typeof globalThis.requestAnimationFrame === "function" &&
    !(typeof document !== "undefined" && document.hidden);

  function cancelPendingStreamRaf(): void {
    if (streamRafId !== null) {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(streamRafId);
      }
      streamRafId = null;
    }
  }

  function clearPendingStreams(): void {
    cancelPendingStreamRaf();
    pendingStreamQueue.length = 0;
    pendingStreamIndexByMid.clear();
  }

  function flushPendingStreams(): void {
    cancelPendingStreamRaf();
    if (pendingStreamQueue.length === 0) {
      return;
    }
    const frames = pendingStreamQueue.splice(0, pendingStreamQueue.length);
    pendingStreamIndexByMid.clear();
    batch(() => {
      for (let i = 0; i < frames.length; i += 1) {
        const frame = frames[i];
        if (frame) {
          store.applyFrame(frame);
        }
      }
    });
  }

  function enqueueStreamFrame(frame: Extract<ServerFrame, { t: "stream" }>): void {
    const existingIdx = pendingStreamIndexByMid.get(frame.mid);
    if (existingIdx !== undefined) {
      const prev = pendingStreamQueue[existingIdx];
      if (prev) {
        const prevEnd = prev.off + prev.text.length;
        if (frame.off >= prev.off && frame.off <= prevEnd) {
          const overlap = prevEnd - frame.off;
          if (frame.text.length > overlap) {
            prev.text += overlap === 0 ? frame.text : frame.text.slice(overlap);
          }
          return;
        }
        // Forward gap or rewind: flush queued chunks immediately so store handles recovery synchronously.
        flushPendingStreams();
        store.applyFrame(frame);
        return;
      }
    }
    pendingStreamIndexByMid.set(frame.mid, pendingStreamQueue.length);
    pendingStreamQueue.push({
      t: "stream",
      mid: frame.mid,
      off: frame.off,
      text: frame.text,
    });
    if (streamRafId === null) {
      streamRafId = globalThis.requestAnimationFrame(() => {
        streamRafId = null;
        flushPendingStreams();
      });
    }
  }

  function sendFrame(frame: ClientFrame): boolean {
    if (
      acceptEpoch &&
      !workspaceVerified() &&
      frame.t !== "subscribe" &&
      frame.t !== "clientPresence"
    )
      return false;
    if (!socket || socket.readyState !== WS_OPEN) {
      return false;
    }
    socket.send(JSON.stringify(frame));
    return true;
  }

  function buildSubscribeFrame(forceFullSnapshot = false, requestId?: string): ClientFrame {
    const skipStoreFallback = skipStoreFallbackOnNextSubscribe;
    const projectId = skipStoreFallback
      ? activeProjectId || CHAT_SCOPE
      : activeProjectId || store.state.projectId;
    const liveThreads = !foreground
      ? []
      : activeLiveThreads.length > 0
        ? activeLiveThreads
        : !skipStoreFallback && store.state.selectedThreadId
          ? [store.state.selectedThreadId]
          : [];

    // seq belongs to the loaded project. Never reuse it for a different project,
    // including reconnects while a project switch is outstanding.
    if (
      !forceFullSnapshot &&
      !skipStoreFallback &&
      store.state.epoch !== null &&
      store.state.loadedProjectId === projectId
    ) {
      return {
        t: "subscribe",
        projectId,
        epoch: store.state.epoch,
        lastSeq: store.state.seq,
        liveThreads,
        ...(requestId !== undefined ? { requestId } : {}),
        ...(excludeArchivedHistory ? { excludeArchivedHistory: true } : {}),
      };
    }

    return {
      t: "subscribe",
      projectId,
      liveThreads,
      ...(requestId !== undefined ? { requestId } : {}),
      ...(excludeArchivedHistory ? { excludeArchivedHistory: true } : {}),
    };
  }

  // 差分購読では未到達の送信を判定できない。解放後は snapshot を受け取るまで全量を要求する。
  let needsReconnectSnapshot = false;

  // 同じ Project に戻っても、直前の購読で受け取ったデータを再利用しない。
  let spaceActive = false;
  const [spaceRequest, setSpaceRequest] = createSignal<string>();
  // 旧デーモンは requestId を返さない。同じ接続で全量を要求した分だけ応答を数える。
  // 差分購読は応答が 0 件の場合もあるので含めない。
  const pendingSnapshots: string[] = [];
  let echoesSnapshotId = false;
  function acceptsSnapshot(
    frame: Extract<ServerFrame, { t: "snapshot" }>,
    expectedId: string | undefined,
  ) {
    if (frame.requestId !== undefined) {
      echoesSnapshotId = true;
      if (expectedId || frame.requestId.startsWith("space-")) return frame.requestId === expectedId;
      return true;
    }
    if (expectedId && echoesSnapshotId) return false;
    const projectId = frame.redirectedFrom ?? frame.state.projectId;
    const index = pendingSnapshots.findIndex((id) => !id || id === projectId);
    if (index < 0) return !expectedId;
    // 末尾は最新の要求。古い応答が残る間は、同じ Project の余分な
    // snapshot が届いても最新の要求まで消費しない。
    if (expectedId && pendingSnapshots.length > 1 && index === pendingSnapshots.length - 1)
      return false;
    pendingSnapshots.splice(index, 1);
    return !expectedId || (pendingSnapshots.length === 0 && projectId === activeProjectId);
  }

  function sendSubscribe(forceFullSnapshot = false, requestId?: string): boolean {
    if (untrack(spaceRequest) || (spaceActive && forceFullSnapshot)) {
      requestId ??= `space-${ulid()}`;
      setSpaceRequest(requestId);
      forceFullSnapshot = true;
    }
    const frame = buildSubscribeFrame(
      forceFullSnapshot || needsReconnectSnapshot || (!!acceptEpoch && !workspaceVerified()),
      requestId,
    );
    const sent = sendFrame(frame);
    if (sent) {
      skipStoreFallbackOnNextSubscribe = false;
      if (frame.t === "subscribe") {
        if (frame.lastSeq === undefined) {
          setGroupsSynced(false);
          pendingSnapshots.push(frame.projectId);
        }
        lastSentSubscriptionSocket = socket;
        lastSentSubscriptionKey = normalizeSubscriptionKey(
          frame.projectId,
          frame.liveThreads ?? [],
        );
      }
    }
    return sent;
  }

  function setSubscription(
    projectId: string,
    liveThreads: readonly string[],
    forceFullSnapshot = false,
  ): void {
    const previous = activeProjectId || store.state.loadedProjectId;
    const effectiveProjectId = skipStoreFallbackOnNextSubscribe
      ? projectId || CHAT_SCOPE
      : projectId || store.state.projectId;
    const effectiveLiveThreads = !foreground
      ? []
      : liveThreads.length > 0
        ? liveThreads
        : !skipStoreFallbackOnNextSubscribe && store.state.selectedThreadId
          ? [store.state.selectedThreadId]
          : [];
    const nextKey = normalizeSubscriptionKey(effectiveProjectId, effectiveLiveThreads);
    const isRedundant =
      !forceFullSnapshot &&
      previous === projectId &&
      !skipStoreFallbackOnNextSubscribe &&
      socket !== null &&
      socket.readyState === WS_OPEN &&
      lastSentSubscriptionSocket === socket &&
      lastSentSubscriptionKey === nextKey;
    if (previous !== projectId) {
      flushSurfaceDrafts();
      clearHtmlRequests();
      clearResumeVerify();
      invalidateTimelinePageRequests(true);
      forgetPreview(true);
      beginWorkspaceResync();
      if (requireFreshMobileSnapshot) setMobileLastConfirmedAt(null);
    } else if (forceFullSnapshot) {
      suspendPrivilegedSessions();
      invalidateTimelinePageRequests(false);
    } else if (liveThreads.length > 0 && inFlightTimelinePageRequests.size > 0) {
      const nextLiveSet = new Set(liveThreads);
      for (const [tid, req] of inFlightTimelinePageRequests) {
        if (!nextLiveSet.has(tid)) {
          clearTimeout(req.timer);
          inFlightTimelinePageRequests.delete(tid);
          store.markTimelinePageLoading(tid, false);
        }
      }
    }
    activeProjectId = projectId;
    activeLiveThreads = [...liveThreads];
    if (isRedundant) {
      return;
    }
    sendSubscribe(forceFullSnapshot || previous !== projectId);
  }

  function setLiveThreads(liveThreads: readonly string[]): void {
    const effectiveProjectId = skipStoreFallbackOnNextSubscribe
      ? activeProjectId || CHAT_SCOPE
      : activeProjectId || store.state.projectId;
    const effectiveLiveThreads = !foreground
      ? []
      : liveThreads.length > 0
        ? liveThreads
        : !skipStoreFallbackOnNextSubscribe && store.state.selectedThreadId
          ? [store.state.selectedThreadId]
          : [];
    const nextKey = normalizeSubscriptionKey(effectiveProjectId, effectiveLiveThreads);
    const isRedundant =
      !skipStoreFallbackOnNextSubscribe &&
      socket !== null &&
      socket.readyState === WS_OPEN &&
      lastSentSubscriptionSocket === socket &&
      lastSentSubscriptionKey === nextKey;
    if (liveThreads.length > 0 && inFlightTimelinePageRequests.size > 0) {
      const nextLiveSet = new Set(liveThreads);
      for (const [tid, req] of inFlightTimelinePageRequests) {
        if (!nextLiveSet.has(tid)) {
          clearTimeout(req.timer);
          inFlightTimelinePageRequests.delete(tid);
          store.markTimelinePageLoading(tid, false);
        }
      }
    }
    activeLiveThreads = [...liveThreads];
    if (isRedundant) {
      return;
    }
    sendSubscribe(false);
  }

  let localEndpoint = isLocalPreviewConnection(
    activeWsUrl,
    typeof window === "undefined" ? undefined : window.location,
  );
  const canPreview = (arenaId = "", requestId = "") => {
    const context = store.state.authContext;
    return (
      (context.mode === "remote" || (context.mode === "local" && localEndpoint)) &&
      isClientFrameAllowedForAuthContext({ t: "requestArenaPreview", arenaId, requestId }, context)
    );
  };
  let preview: {
    requestId: string;
    arenaId: string;
    receive: Parameters<ObservePreviews>[1];
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  function forgetPreview(release: boolean): void {
    if (preview === null) return;
    clearTimeout(preview.timer);
    if (release) sendFrame({ t: "releaseArenaPreview", requestId: preview.requestId });
    preview = null;
  }

  const observePreviews: ObservePreviews = (arenaId, receive) => {
    forgetPreview(true);
    const requestId = ulid();
    if (
      !workspaceVerified() ||
      !canPreview(arenaId, requestId) ||
      !sendFrame({ t: "requestArenaPreview", arenaId, requestId })
    ) {
      receive([]);
      return () => {};
    }
    const timer = setTimeout(
      () => {
        if (preview?.requestId !== requestId) return;
        forgetPreview(true);
        receive([]);
      },
      store.state.authContext.mode === "remote" ? 20_000 : 8_000,
    );
    preview = { requestId, arenaId, receive, timer };
    return () => {
      if (preview?.requestId === requestId) forgetPreview(true);
    };
  };

  // 同じプロバイダーでも、入力欄と Worker 作成画面の要求を独立して完了させる。
  const catalogRequests = new Map<
    string,
    {
      engine: EngineId;
      resolve: (catalog: ModelCatalog) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  function finishModels(id: string, catalog?: ModelCatalog) {
    const request = catalogRequests.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    catalogRequests.delete(id);
    const { engine } = request;
    request.resolve(
      catalog === undefined
        ? { [engine]: { models: [], fetchFailed: true } }
        : catalog[engine]
          ? { [engine]: catalog[engine] }
          : {},
    );
  }
  const commandCatalogRequests = new Map<
    string,
    {
      engine: EngineId;
      resolve: (catalog: CommandCatalog) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  function finishCommands(id: string, catalog: CommandCatalog = {}) {
    const request = commandCatalogRequests.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    commandCatalogRequests.delete(id);
    const { engine } = request;
    request.resolve(catalog[engine] ? { [engine]: catalog[engine] } : {});
  }
  const directoryRequests = new Map<string, (value: RepositoryDirectory | null) => void>();
  const directoryPickRequests = new Map<string, (value: PickRepositoryDirectoriesResult) => void>();
  type GuideReply =
    | Exclude<ReviewGuideFrame, { t: "reviewGuide.changed" }>
    | Extract<ServerFrame, { t: "command.ack" | "command.error" }>;
  const guideRequests = new Map<string, (reply: GuideReply | null) => void>();
  function queryGuide(input: ReviewGuideRequest | GenerateReviewGuide): Promise<GuideReply | null> {
    const id = ulid();
    return new Promise((resolve) => {
      const timeout = AbortSignal.timeout("type" in input ? 20000 : 90000);
      const cancel = () => finish(null);
      function finish(reply: GuideReply | null) {
        timeout.removeEventListener("abort", cancel);
        guideRequests.delete(id);
        resolve(reply);
      }
      timeout.addEventListener("abort", cancel);
      guideRequests.set(id, finish);
      if ("type" in input) {
        if (!sendCommand(input, id).sent) cancel();
      } else if (!sendFrame({ ...input, requestId: id })) cancel();
    });
  }
  const reviewGuides = {
    subscribe: store.subscribeReviewGuide,
    async generate(command: GenerateReviewGuide) {
      return (await queryGuide(command))?.t === "command.ack";
    },
    async read(repoId: string, prUrl: string, refresh = false) {
      const reply = await queryGuide({ t: "requestReviewGuide", repoId, prUrl, refresh });
      return reply?.t === "reviewGuide" && reply.repoId === repoId && reply.prUrl === prUrl
        ? reply.result
        : null;
    },
    async file(repoId: string, prUrl: string, path: string) {
      const reply = await queryGuide({ t: "requestReviewGuideFile", repoId, prUrl, path });
      return reply?.t === "reviewGuideFile" &&
        reply.repoId === repoId &&
        reply.prUrl === prUrl &&
        reply.path === path
        ? reply.result
        : null;
    },
  };
  const instructionRequests = new Map<string, (reply: ProjectInstructionsReply | null) => void>();
  /** `null` は取得できなかったことを示す。未対応の旧デーモンは応答しないため、時間切れで返る。 */
  function requestProjectInstructions(
    projectId: string,
  ): Promise<readonly RepositoryInstructions[] | null> {
    const requestId = ulid();
    return new Promise((resolve) => {
      const timeout = AbortSignal.timeout(15000);
      const cancel = () => finish(null);
      function finish(reply: ProjectInstructionsReply | null) {
        timeout.removeEventListener("abort", cancel);
        instructionRequests.delete(requestId);
        resolve(reply?.ok && reply.projectId === projectId ? reply.repositories : null);
      }
      timeout.addEventListener("abort", cancel);
      instructionRequests.set(requestId, finish);
      const frame = { t: "requestProjectInstructions", requestId, projectId } as const;
      if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext) || !sendFrame(frame))
        cancel();
    });
  }
  const verificationRequests = new Map<string, (reply: VerificationReply | null) => void>();
  function requestVerification(
    target: VerificationTarget,
    path?: string,
  ): Promise<VerificationReply | null> {
    const requestId = ulid();
    return new Promise((resolve) => {
      const timeout = AbortSignal.timeout(15000);
      const cancel = () => finish(null);
      function finish(reply: VerificationReply | null) {
        timeout.removeEventListener("abort", cancel);
        verificationRequests.delete(requestId);
        resolve(reply);
      }
      timeout.addEventListener("abort", cancel);
      verificationRequests.set(requestId, finish);
      if (
        !sendFrame(
          path === undefined
            ? { ...target, t: "requestVerificationCatalog", requestId }
            : { ...target, t: "requestVerificationArtifact", requestId, path },
        )
      )
        cancel();
    });
  }
  type RoutingOutcomesReply = Extract<ServerFrame, { t: "routingOutcomes" }>;
  const routingOutcomeRequests = new Map<string, (reply: RoutingOutcomesReply | null) => void>();
  /** 購読中のプロジェクトの実績を取得する。拒否、切断、時間切れでは `null` を返す。 */
  function requestRoutingOutcomes(projectId: string): Promise<RecentRoutingOutcomesSummary | null> {
    const requestId = ulid();
    return new Promise((resolve) => {
      const timeout = AbortSignal.timeout(15000);
      const cancel = () => finish(null);
      function finish(reply: RoutingOutcomesReply | null) {
        timeout.removeEventListener("abort", cancel);
        routingOutcomeRequests.delete(requestId);
        resolve(reply?.projectId === projectId ? reply.summary : null);
      }
      timeout.addEventListener("abort", cancel);
      routingOutcomeRequests.set(requestId, finish);
      if (!sendFrame({ t: "requestRoutingOutcomes", requestId, projectId })) cancel();
    });
  }
  // 要求IDと操作の識別情報だけを保持し、入力を含む action は送信後に参照しない。
  type Ticket = Pick<PrivilegedCommandSummary, "operationId" | "hostId" | "requestDigest">;
  type Pending = Ticket & { kind: PrivilegedRequestAction["kind"] };
  const pendingPrivileged = new Map<string, Pending>();
  const [owners, setOwners] = createSignal(new Map<string, Ticket>());
  const [sessions, setSessions] = createSignal(new Map<string, PrivilegedSessionView>());
  const [busy, setBusy] = createSignal(new Set<string>());
  const [failed, setFailed] = createSignal(new Set<string>());
  const [privilegedForeground, setPrivilegedForeground] = createSignal(foreground);
  function privilegedIdentity() {
    const ctx = store.state.authContext;
    return ctx.mode === "local"
      ? "local"
      : JSON.stringify([ctx.deviceId, ctx.scope, store.state.mediaDeliveryMode]);
  }
  function privilegedAccess() {
    const ctx = store.state.authContext;
    return (
      ctx.mode === "local" ||
      (ctx.scope === "full" && store.state.mediaDeliveryMode === "e2ee_chunk")
    );
  }
  function canSendPrivileged() {
    return (
      privilegedForeground() &&
      surfaceVisible() &&
      workspaceVerified() &&
      isMobileWorkspaceCurrent() &&
      status() === "connected" &&
      socket?.readyState === WS_OPEN &&
      store.state.privilegedCommandsSupported &&
      !store.state.safeMode.active &&
      privilegedAccess()
    );
  }
  function markFailed(id: string, error: boolean) {
    const next = new Set(failed());
    if (error) next.add(id);
    else next.delete(id);
    setFailed(next);
  }
  function updateSessions(next: Map<string, PrivilegedSessionView>) {
    setSessions(next);
    store.setPrivilegedDeadline(
      [...next.values()].find((s) => s.phase === "awaiting_secret")?.expiresAt,
    );
  }
  function discardPrivilegedResumes(id?: string) {
    for (const [key, pending] of pendingPrivileged)
      if (pending.kind === "resume" && (id === undefined || pending.operationId === id))
        pendingPrivileged.delete(key);
  }
  function suspendPrivilegedSessions() {
    // 所有者情報と終端結果は維持し、再同期前に送った照会の遅延応答も無効にする。
    discardPrivilegedResumes();
    const current = untrack(sessions);
    const retained = new Map([...current].filter(([, view]) => isPrivilegedTerminal(view)));
    if (retained.size !== current.size) updateSessions(retained);
  }
  function beginWorkspaceResync() {
    setGroupsSynced(false);
    suspendPrivilegedSessions();
    if (requireFreshMobileSnapshot) setAwaitingMobileSnapshot(true);
  }
  function forgetOwner(id: string) {
    setOwners((prev) => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }
  function forgetPrivileged(id: string) {
    forgetOwner(id);
    for (const [key, p] of pendingPrivileged)
      if (p.operationId === id) pendingPrivileged.delete(key);
    const next = new Map(sessions());
    next.delete(id);
    updateSessions(next);
    setBusy((prev) => {
      const ids = new Set(prev);
      ids.delete(id);
      return ids;
    });
    markFailed(id, false);
  }
  function resetPrivileged() {
    setOwners(new Map());
    pendingPrivileged.clear();
    setBusy(new Set<string>());
    setFailed(new Set<string>());
    updateSessions(new Map());
  }
  function failPendingPrivileged() {
    for (const id of busy()) markFailed(id, true);
    pendingPrivileged.clear();
    setBusy(new Set<string>());
  }
  function sendPrivileged(ticket: Ticket, action: PrivilegedRequestAction) {
    if (!canSendPrivileged()) return false;
    const { operationId, hostId, requestDigest } = ticket;
    const requestId = ulid();
    const frame: ClientFrame = { t: "privileged.request", requestId, action };
    const ctx = store.state.authContext;
    const transport =
      ctx.mode === "local"
        ? "local"
        : store.state.mediaDeliveryMode === "e2ee_chunk"
          ? "e2ee"
          : "direct_remote";
    if (!isClientFrameAllowedForAuthContext(frame, ctx, transport)) return false;
    pendingPrivileged.set(requestId, { operationId, hostId, requestDigest, kind: action.kind });
    if (action.kind !== "resume") {
      setOwners((prev) => new Map(prev).set(operationId, { operationId, hostId, requestDigest }));
      setBusy((prev) => new Set(prev).add(operationId));
      markFailed(operationId, false);
    }
    try {
      if (sendFrame(frame)) return true;
    } catch {
      // 秘密を含み得る例外を表示・記録・再送しない。
    }
    pendingPrivileged.delete(requestId);
    if (action.kind !== "resume") {
      setBusy((prev) => {
        const ids = new Set(prev);
        ids.delete(operationId);
        return ids;
      });
      markFailed(operationId, true);
    }
    return false;
  }
  function resumePrivileged(ticket: Ticket) {
    const { operationId, hostId } = ticket;
    if (
      [...pendingPrivileged.values()].some(
        (p) => p.kind === "resume" && p.operationId === operationId,
      )
    )
      return;
    sendPrivileged(ticket, { kind: "resume", hostId, operationId });
  }
  function resumeActivePrivileged() {
    if (!canSendPrivileged()) return;
    const targets = new Map(owners());
    for (const [id, session] of sessions()) if (isPrivilegedTerminal(session)) targets.delete(id);
    for (const command of Object.values(store.state.privilegedCommands)) {
      if (command.status === "approved" || command.status === "started")
        targets.set(command.operationId, command);
    }
    for (const ticket of targets.values()) resumePrivileged(ticket);
  }
  function receiveSession(session: PrivilegedSessionView) {
    const { operationId: id, hostId, requestDigest } = session;
    const command = store.state.privilegedCommands[id] ?? owners().get(id);
    if (!command || command.hostId !== hostId || command.requestDigest !== requestDigest) return;
    const current = sessions().get(id);
    const projected = store.state.privilegedCommands[id];
    if (projected && isPrivilegedTerminal(projected) && !isPrivilegedTerminal(session)) return;
    // 新しい所有者通知の後に古い照会結果で入力待ちへ戻さない。
    discardPrivilegedResumes(id);
    if (failed().has(id)) markFailed(id, false);
    // 切断中に完了した場合、再同期の非終端一覧には含まれない。
    if (!projected && isPrivilegedTerminal(session)) {
      const summary = { ...session };
      delete summary.stdoutSummary;
      delete summary.stderrSummary;
      delete summary.phase;
      delete summary.expiresAt;
      store.restorePrivilegedTerminal(summary);
    }
    setOwners((prev) => new Map(prev).set(id, { operationId: id, hostId, requestDigest }));
    if (
      current &&
      current.requestDigest === requestDigest &&
      current.phase === session.phase &&
      current.expiresAt === session.expiresAt &&
      current.status === session.status &&
      current.stdoutSummary === session.stdoutSummary &&
      current.stderrSummary === session.stderrSummary
    )
      return;
    const next = new Map(sessions());
    if (session.phase === "awaiting_secret") {
      for (const [other, view] of next) if (view.phase === "awaiting_secret") next.delete(other);
    }
    next.set(id, session);
    updateSessions(next);
  }
  function handlePrivileged(
    frame: Extract<ServerFrame, { t: "privileged.result" | "privileged.session" }>,
  ) {
    if (frame.t === "privileged.session") {
      if (canSendPrivileged()) receiveSession(frame.session);
      return;
    }
    // 再購読中も応答済みの要求を解放し、次の snapshot で resume できるようにする。
    const pending = pendingPrivileged.get(frame.requestId);
    if (!pending) return;
    pendingPrivileged.delete(frame.requestId);
    const { operationId: id, kind } = pending;
    if (kind !== "resume") {
      setBusy((prev) => {
        const ids = new Set(prev);
        ids.delete(id);
        return ids;
      });
      markFailed(id, !frame.ok);
    } else if (frame.ok) {
      markFailed(id, false);
    }
    if (frame.ok && frame.session?.operationId === id && canSendPrivileged())
      receiveSession(frame.session);
    if (!frame.ok && kind === "resume" && frame.failure === "forbidden") forgetPrivileged(id);
    if (!frame.ok && (kind === "approve" || kind === "deny") && !sessions().has(id))
      forgetOwner(id);
  }
  const privileged = {
    canSend: canSendPrivileged,
    access: privilegedAccess,
    session: (id: string) => sessions().get(id),
    checking(id: string) {
      const status = store.state.privilegedCommands[id]?.status;
      return (
        (status === "approved" || status === "started") && owners().has(id) && !sessions().has(id)
      );
    },
    busy: (id: string) => busy().has(id),
    failed: (id: string) => failed().has(id),
    dismiss(id: string) {
      const command = store.state.privilegedCommands[id];
      if (!command || !isPrivilegedTerminal(command)) return;
      forgetPrivileged(id);
      store.dismissPrivileged(id);
    },
    request(
      command: PrivilegedCommandSummary,
      kind: "approve" | "deny" | "cancel" | "submit",
      input?: string,
    ) {
      const { operationId, hostId, requestDigest } = command;
      if (store.state.privilegedCommands[operationId] !== command || busy().has(operationId))
        return false;
      if (kind === "approve" || kind === "deny") {
        return (
          command.status === "awaiting_approval" &&
          command.approvalExpiresAt > Date.now() &&
          sendPrivileged(command, { kind, operationId, hostId, requestDigest })
        );
      }
      const session = sessions().get(operationId);
      if (
        !session ||
        isPrivilegedTerminal(command) ||
        session.requestDigest !== requestDigest ||
        session.hostId !== hostId
      )
        return false;
      if (kind === "cancel")
        return (
          (session.phase === "starting" || session.phase === "awaiting_secret") &&
          sendPrivileged(command, { kind, operationId, hostId })
        );
      const expiresAt = session.expiresAt;
      return (
        session.phase === "awaiting_secret" &&
        expiresAt !== undefined &&
        expiresAt > Date.now() &&
        isValidPrivilegedInput(input) &&
        sendPrivileged(command, { kind, operationId, hostId, expiresAt, input })
      );
    },
  };

  const [profileResponse, setProfileResponse] =
    createSignal<import("@anyprojects/contracts").AntigravityMcpResponse>();
  const [profileError, setProfileError] = createSignal<"limit" | "failed">();
  let profileRequestId: string | undefined;
  const antigravityMcp = {
    response: profileResponse,
    error: profileError,
    allowed() {
      const ctx = store.state.authContext;
      return (
        status() === "connected" &&
        workspaceVerified() &&
        isMobileWorkspaceCurrent() &&
        privilegedForeground() &&
        isClientFrameAllowedForAuthContext(
          { t: "requestAntigravityMcpStatus", requestId: "check" },
          ctx,
          ctx.mode === "local"
            ? "local"
            : store.state.mediaDeliveryMode === "e2ee_chunk"
              ? "e2ee"
              : "direct_remote",
        )
      );
    },
    request(update?: import("@anyprojects/contracts").AntigravityMcpUpdate) {
      if (update && update.inheritedServerNames.length > MAX_INHERITED_MCP_SERVERS) {
        setProfileError("limit");
        return false;
      }
      const requestId = ulid();
      try {
        if (
          antigravityMcp.allowed() &&
          sendFrame(
            update
              ? { t: "updateAntigravityMcpInheritance", requestId, ...update }
              : { t: "requestAntigravityMcpStatus", requestId },
          )
        ) {
          profileRequestId = requestId;
          AbortSignal.timeout(15000).addEventListener(
            "abort",
            () => {
              if (profileRequestId !== requestId) return;
              profileRequestId = undefined;
              setProfileError("failed");
            },
            { once: true },
          );
          setProfileError(undefined);
          setProfileResponse(undefined);
          return true;
        }
      } catch {
        /* 切断中の送信失敗も画面に返す。 */
      }
      setProfileError("failed");
      return false;
    },
  };
  const [engineAuth, setEngineAuth] = createSignal<EngineAuthResult>({ ok: true });
  const [authRequestId, setAuthRequestId] = createSignal<string>();
  function clearMcpProfile() {
    store.updateMcpReadiness();
    profileRequestId = undefined;
    setProfileError(undefined);
    setProfileResponse(undefined);
  }
  function clearEngineAuth() {
    setAuthRequestId(undefined);
    setEngineAuth({ ok: true });
  }
  function canSendEngineAuth() {
    const context = store.state.authContext;
    return (
      foreground &&
      workspaceVerified() &&
      !!store.state.engineUsage?.authActions &&
      isMobileWorkspaceCurrent() &&
      socket?.readyState === WS_OPEN &&
      (context.mode === "local" ||
        (context.scope === "full" && store.state.mediaDeliveryMode === "e2ee_chunk"))
    );
  }
  function authSendFailed() {
    setEngineAuth((previous) => ({ ...previous, ok: false, failure: "input_unavailable" }));
  }
  function requestEngineAuth(action: EngineAuthAction) {
    if (authRequestId() || !canSendEngineAuth()) {
      if (action.kind === "submit") authSendFailed();
      return;
    }
    const requestId = ulid();
    setAuthRequestId(requestId);
    try {
      if (sendFrame({ t: "engineAuth.request", requestId, action })) return;
    } catch {
      // 秘密を含むフレームを再送キューやエラーメッセージに渡さない。
    }
    setAuthRequestId(undefined);
    authSendFailed();
  }

  const surfaceHost = () => options.surfaceHostId?.() ?? optionsHostId ?? "local";
  const draftRequests = new Map<string, (reply?: SurfaceDraftReply) => void>();
  const submissions = new Map<string, (ok: boolean) => void>();
  const [surfaceVisible, setSurfaceVisible] = createSignal(
    typeof document === "undefined" || !document.hidden,
  );
  const [dirtyDrafts, setDirtyDrafts] = createSignal(
    new Map<string, ReturnType<typeof createDraft>>(),
  );
  function unsavedSurfaceDrafts(threadId: string, surfaceId: string) {
    const host = surfaceHost();
    return [...dirtyDrafts().values()].filter(
      (editor) =>
        editor.host === host && editor.threadId === threadId && editor.surfaceId === surfaceId,
    );
  }
  function currentSurface(target: SurfaceTarget, host: string) {
    return (
      !disposed &&
      host === surfaceHost() &&
      foreground &&
      surfaceVisible() &&
      status() === "connected" &&
      workspaceVerified() &&
      isMobileWorkspaceCurrent() &&
      (activeProjectId || store.state.projectId) === target.projectId
    );
  }
  function requestDraft(
    frame: SurfaceDraftRequest,
    host: string,
  ): Promise<SurfaceDraftReply | undefined> {
    if (
      !currentSurface(frame, host) ||
      !isClientFrameAllowedForAuthContext(frame, store.state.authContext)
    )
      return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const deadline = AbortSignal.timeout(15000);
      const cancel = () => finish();
      function finish(reply?: SurfaceDraftReply) {
        deadline.removeEventListener("abort", cancel);
        draftRequests.delete(frame.requestId);
        resolve(reply);
      }
      deadline.addEventListener("abort", cancel, { once: true });
      draftRequests.set(frame.requestId, finish);
      try {
        if (sendFrame(frame)) return;
      } catch {}
      cancel();
    });
  }
  function createDraft(key: string, target: SurfaceTarget, host: string, initial: SurfaceDraft) {
    const { baseRevision } = initial;
    let version = initial.draftVersion;
    const [values, setValues] = createSignal(initial.values);
    const [conflict, setConflict] = createSignal<SurfaceDraft>();
    const [dirty, setDirty] = createSignal(false);
    const [failed, setFailed] = createSignal(false);
    const [sending, setSending] = createSignal(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let saving = false;
    function markDirty(value: boolean) {
      if (value === dirty()) return;
      const next = new Map(untrack(dirtyDrafts));
      if (value) next.set(key, editor);
      else if (next.get(key) === editor) next.delete(key);
      batch(() => {
        setDirty(value);
        setDirtyDrafts(next);
        options.onSurfaceDirty?.(next.size !== 0);
      });
    }
    async function flush() {
      clearTimeout(timer);
      timer = undefined;
      if (!dirty() || saving || conflict() || !currentSurface(target, host)) return;
      const sent = values();
      saving = true;
      const reply = await requestDraft(
        {
          ...target,
          t: "saveSurfaceDraft",
          requestId: ulid(),
          baseRevision,
          expectedDraftVersion: version,
          values: sent,
        },
        host,
      );
      saving = false;
      // 送信 ACK で dirty が先に解除されても、次の編集は保存済みの版から始める。
      if (reply?.ok) {
        version = reply.draft.draftVersion;
        setFailed(false);
      }
      if (!dirty()) return;
      if (!reply?.ok) {
        if (reply?.code === "CONFLICT") setConflict(reply.draft);
        else setFailed(true);
        return;
      }
      if (sent === values()) markDirty(false);
      else if (!timer) void flush();
    }
    function edit(next: ElicitationResponseContent) {
      if (
        !currentSurface(target, host) ||
        sending() ||
        conflict() ||
        !isSurfaceValues(next) ||
        !store.isCommandAllowed("SendPrompt")
      )
        return;
      setValues(next);
      markDirty(true);
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), 400);
    }
    function discard() {
      clearTimeout(timer);
      markDirty(false);
    }
    function submit(resubmit: boolean) {
      if (
        sending() ||
        conflict() ||
        !currentSurface(target, host) ||
        !store.isCommandAllowed("SendPrompt")
      )
        return Promise.resolve(false);
      const commandId = ulid();
      const sent = values();
      setSending(true);
      return new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          submissions.delete(commandId);
          if (ok && values() === sent) discard();
          setSending(false);
          resolve(ok);
        };
        submissions.set(commandId, finish);
        try {
          if (
            sendCommand(
              {
                type: "SendPrompt",
                projectId: target.projectId,
                threadId: target.threadId,
                turnId: ulid(),
                userMessageId: ulid(),
                text: "",
                surfaceSubmission: {
                  surfaceId: target.surfaceId,
                  revision: baseRevision,
                  values: sent,
                  ...(resubmit ? { resubmit: true } : {}),
                },
              },
              commandId,
            ).sent
          )
            return;
        } catch {}
        finish(false);
      });
    }
    const editor = {
      host,
      threadId: target.threadId,
      surfaceId: target.surfaceId,
      moveTo(projectId: string) {
        target = { ...target, projectId };
      },
      baseRevision,
      values,
      dirty,
      failed,
      conflict,
      sending,
      edit,
      flush,
      discard,
      submit,
    };
    return editor;
  }
  async function openSurfaceDraft(target: SurfaceTarget, revision: number) {
    const host = surfaceHost();
    const key = JSON.stringify([host, target.threadId, target.surfaceId, revision]);
    if (!currentSurface(target, host)) return undefined;
    const existing = untrack(dirtyDrafts).get(key);
    if (existing) {
      // MoveChat 後も同じホスト・スレッド・版の未保存値は移動先で編集を続ける。
      existing.moveTo(target.projectId);
      return existing;
    }
    const reply = await requestDraft(
      { ...target, t: "requestSurfaceDraft", requestId: ulid() },
      host,
    );
    if (!currentSurface(target, host) || !reply?.ok || reply.draft.baseRevision !== revision)
      return undefined;
    return untrack(dirtyDrafts).get(key) ?? createDraft(key, target, host, reply.draft);
  }
  function flushSurfaceDrafts() {
    for (const draft of untrack(dirtyDrafts).values()) void draft.flush();
  }

  type HtmlReply = Extract<ServerFrame, { t: "htmlArtifact" }>;
  const htmlRequests = new Map<string, (frame?: HtmlReply) => void>();
  const htmlQueue: { start: () => void; cancel: () => void }[] = [];
  function drainHtmlQueue() {
    while (htmlRequests.size < MAX_CONCURRENT_HTML_REQUESTS && htmlQueue.length > 0) {
      htmlQueue.shift()?.start();
    }
  }
  function clearHtmlRequests() {
    for (const job of htmlQueue.splice(0)) job.cancel();
    for (const finish of htmlRequests.values()) finish();
  }
  function requestHtmlArtifact(item: HtmlArtifactSummary) {
    return requestHtml(item, (reply) => reply.html);
  }
  function requestHtmlDocument(item: HtmlArtifactSummary) {
    return requestHtml(item, (reply) => reply);
  }
  function requestHtml<T>(
    item: HtmlArtifactSummary,
    select: (reply: Extract<HtmlReply, { ok: true }>) => T,
  ): Promise<T> {
    const { projectId, threadId, id: artifactId, sha256, byteLength } = item;
    const current = () =>
      !disposed &&
      foreground &&
      status() === "connected" &&
      workspaceVerified() &&
      isMobileWorkspaceCurrent() &&
      (activeProjectId || store.state.projectId) === projectId;
    if (!current()) return Promise.reject(new Error("WORKSPACE_NOT_SYNCED"));
    const requestId = ulid();
    const frame: ClientFrame = {
      t: "requestHtmlArtifact",
      requestId,
      projectId,
      threadId,
      artifactId,
    };
    return new Promise((resolve, reject) => {
      let deadline: AbortSignal | undefined;
      const cancel = () => finish();
      function finish(reply?: HtmlReply) {
        htmlRequests.delete(requestId);
        deadline?.removeEventListener("abort", cancel);
        if (htmlQueue.length) queueMicrotask(drainHtmlQueue);
        if (
          reply?.ok &&
          current() &&
          reply.artifact.id === artifactId &&
          reply.artifact.projectId === projectId &&
          reply.artifact.threadId === threadId &&
          reply.artifact.turnId === item.turnId &&
          reply.artifact.untrusted === item.untrusted &&
          reply.artifact.surfaceId === item.surfaceId &&
          reply.artifact.revision === item.revision &&
          reply.artifact.byteLength === byteLength &&
          reply.artifact.sha256 === sha256 &&
          byteLength <= HTML_ARTIFACT_MAX_BYTES &&
          new TextEncoder().encode(reply.html).length === byteLength
        )
          resolve(select(reply));
        else
          reject(
            new Error(
              reply?.ok === false && reply.code === "BUSY"
                ? "HTML の読み取りが混み合っています"
                : "HTML を読み込めませんでした",
            ),
          );
      }
      function start() {
        // 待機時間は期限に含めず、送信直前に購読先と権限を再確認する。
        if (!current() || !isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
          cancel();
          return;
        }
        deadline = AbortSignal.timeout(15000);
        deadline.addEventListener("abort", cancel, { once: true });
        htmlRequests.set(requestId, finish);
        try {
          if (sendFrame(frame)) return;
        } catch {
          // 切断との競合でも枠を解放する。
        }
        cancel();
      }
      htmlQueue.push({ start, cancel });
      drainHtmlQueue();
    });
  }

  const filePreviewRequests = new Map<string, (value: FilePreviewResult | null) => void>();
  function requestFilePreview(action: FilePreviewAction): Promise<FilePreviewResult> {
    if (!workspaceVerified() || !foreground) return Promise.resolve({ kind: "unavailable" });
    const frame: Extract<ClientFrame, { t: "filePreview.request" }> = {
      t: "filePreview.request",
      requestId: ulid(),
      action,
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return Promise.resolve({ kind: "unavailable" });
    }
    if (action.kind === "open" && store.state.authContext.mode === "remote") {
      // ネイティブの状態通知と復帰時の再購読が交差しても、同じ送信キューで open に先行させる。
      if (
        typeof document === "undefined" ||
        document.hidden ||
        !isMobileWorkspaceCurrent() ||
        !setClientPresence(true)
      ) {
        return Promise.resolve({ kind: "unavailable", reason: "forbidden" });
      }
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(null), 5000);
      function finish(value: FilePreviewResult | null) {
        clearTimeout(timeout);
        filePreviewRequests.delete(frame.requestId);
        if (value) resolve(value);
        else reject(new Error("File preview connection is unavailable."));
      }
      filePreviewRequests.set(frame.requestId, finish);
      if (!sendFrame(frame)) finish(null);
    });
  }
  type MediaResponseFrame = Extract<
    ServerFrame,
    { t: "mediaTicket" | "mediaOpened" | "mediaChunk" | "mediaHistory" }
  >;
  const pendingMediaRequests = new Map<
    string,
    {
      readonly expectedType: MediaResponseFrame["t"];
      readonly resolve: (frame: MediaResponseFrame) => void;
      readonly reject: (err: MediaWsRequestError) => void;
    }
  >();
  function rejectPendingMediaRequests(reason: string): void {
    if (pendingMediaRequests.size === 0) {
      return;
    }
    const entries = Array.from(pendingMediaRequests.values());
    pendingMediaRequests.clear();
    for (const entry of entries) {
      entry.reject(new MediaWsRequestError("CONNECTION_CLOSED", reason));
    }
  }
  function sendMediaRequest<K extends MediaResponseFrame["t"]>(
    frame: ClientFrame & { readonly requestId: string },
    expectedType: K,
  ): Promise<Extract<MediaResponseFrame, { t: K }>> {
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return Promise.reject(
        new MediaWsRequestError("FORBIDDEN", `${frame.t} is not allowed for this auth context.`),
      );
    }
    return new Promise((resolve, reject) => {
      pendingMediaRequests.set(frame.requestId, {
        expectedType,
        resolve: (response) => resolve(response as Extract<MediaResponseFrame, { t: K }>),
        reject,
      });
      if (!sendFrame(frame)) {
        pendingMediaRequests.delete(frame.requestId);
        reject(new MediaWsRequestError("NOT_CONNECTED", "Daemon WebSocket is not connected."));
      }
    });
  }
  function requestMediaTicket(
    target: MediaTicketTarget,
  ): Promise<Extract<ServerFrame, { t: "mediaTicket" }>> {
    return sendMediaRequest(
      {
        t: "media.issueTicket",
        requestId: ulid(),
        target,
      },
      "mediaTicket",
    );
  }
  function openMediaTransfer(
    artifactId: string,
    openOptions?: { readonly preferMp4?: boolean; readonly target?: MediaTicketTarget },
  ): Promise<Extract<ServerFrame, { t: "mediaOpened" }>> {
    return sendMediaRequest(
      {
        t: "media.open",
        requestId: ulid(),
        ...(openOptions?.target ? { target: openOptions.target } : { artifactId }),
        ...(openOptions?.preferMp4 !== undefined ? { preferMp4: openOptions.preferMp4 } : {}),
      },
      "mediaOpened",
    );
  }
  function readMediaChunk(
    transferId: string,
    offset: number,
    length: number = MAX_E2EE_MEDIA_CHUNK_BYTES,
  ): Promise<Extract<ServerFrame, { t: "mediaChunk" }>> {
    return sendMediaRequest(
      {
        t: "media.readChunk",
        requestId: ulid(),
        transferId,
        offset,
        length,
      },
      "mediaChunk",
    );
  }
  function closeMediaTransfer(transferId: string): boolean {
    const frame: ClientFrame = {
      t: "media.close",
      transferId,
      requestId: ulid(),
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return false;
    }
    return sendFrame(frame);
  }
  function requestMediaHistory(
    threadId: string,
    historyOptions?: { readonly beforeCreatedAt?: number; readonly limit?: number },
  ): Promise<Extract<ServerFrame, { t: "mediaHistory" }>> {
    return sendMediaRequest(
      {
        t: "media.listHistory",
        requestId: ulid(),
        threadId,
        ...(historyOptions?.beforeCreatedAt !== undefined
          ? { beforeCreatedAt: historyOptions.beforeCreatedAt }
          : {}),
        ...(historyOptions?.limit !== undefined ? { limit: historyOptions.limit } : {}),
      },
      "mediaHistory",
    );
  }
  function listDirectory(path: string): Promise<RepositoryDirectory | null> {
    const requestId = ulid();
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(null), 8000);
      function finish(value: RepositoryDirectory | null) {
        clearTimeout(timer);
        directoryRequests.delete(requestId);
        resolve(value);
      }
      directoryRequests.set(requestId, finish);
      if (!sendFrame({ t: "requestRepositoryDirectory", requestId, path })) finish(null);
    });
  }
  async function pickRepositoryDirectories(
    options: PickRepositoryDirectoriesOptions = {},
  ): Promise<PickRepositoryDirectoriesResult> {
    if (!workspaceVerified() || (optionsHostId && optionsHostId !== "local"))
      return { supported: false, cancelled: true, paths: [], reason: "error" };
    const desktopPicker = getDesktopDirectoryPicker();
    if (desktopPicker) {
      try {
        const { defaultPath, multiple, title } = options;
        const plainOptions: PickRepositoryDirectoriesOptions = {
          ...(typeof defaultPath === "string" && defaultPath ? { defaultPath } : {}),
          ...(typeof multiple === "boolean" ? { multiple } : {}),
          ...(typeof title === "string" && title ? { title } : {}),
        };
        const picked = await desktopPicker(plainOptions);
        if (picked.error) {
          return { supported: false, cancelled: true, paths: [], reason: "error" };
        }
        return {
          supported: true,
          cancelled: picked.cancelled,
          paths: picked.cancelled ? [] : [...picked.paths],
        };
      } catch {
        return { supported: false, cancelled: true, paths: [], reason: "error" };
      }
    }
    const requestId = ulid();
    const frame: ClientFrame = {
      t: "requestPickRepositoryDirectories",
      requestId,
      ...(options.defaultPath !== undefined ? { defaultPath: options.defaultPath } : {}),
      ...(options.multiple !== undefined ? { multiple: options.multiple } : {}),
    };
    if (!localEndpoint || !isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return { supported: false, cancelled: true, paths: [] };
    }
    return new Promise((resolve) => {
      function finish(value: PickRepositoryDirectoriesResult) {
        directoryPickRequests.delete(requestId);
        resolve(value);
      }
      directoryPickRequests.set(requestId, finish);
      if (!sendFrame(frame)) {
        finish({ supported: false, cancelled: true, paths: [] });
      }
    });
  }
  type Reply = import("@anyprojects/contracts").AttachmentReply;
  const transfers = new Map<string, (reply?: Reply) => void>();
  function transferAttachment(request: import("@anyprojects/contracts").AttachmentRequest) {
    if (
      !workspaceVerified() ||
      !isClientFrameAllowedForAuthContext(request, store.state.authContext) ||
      !isMobileWorkspaceCurrent()
    )
      return Promise.reject(new Error(tr("Attachments are unavailable on this connection.")));
    return new Promise<Reply>((resolve, reject) => {
      const finish = (reply?: Reply) => {
        clearTimeout(timer);
        transfers.delete(request.requestId);
        if (!reply || reply.error)
          reject(new Error(reply?.error ?? tr("Transfer was interrupted.")));
        else resolve(reply);
      };
      const timer = setTimeout(() => finish(), 30000);
      transfers.set(request.requestId, finish);
      if (!sendFrame(request)) finish();
    });
  }
  function getSpaceAvatarsHttpTarget() {
    if (!localAvatarSnapshot() || surfaceHost() !== "local" || pairingToken !== null) return null;
    if (store.state.authContext.mode !== "local") return null;
    const target = getAttachmentHttpTarget();
    return target
      ? {
          url: new URL("/api/space/avatars", target.endpointUrl).href,
          headers: { ...target.headers },
        }
      : null;
  }
  function getAttachmentHttpTarget(): AttachmentHttpTarget | null {
    if (
      !workspaceVerified() ||
      store.state.mediaDeliveryMode !== "direct_http" ||
      !isMobileWorkspaceCurrent()
    ) {
      return null;
    }
    if (store.state.authContext.mode === "remote" && store.state.authContext.scope !== "full") {
      return null;
    }
    let parsed: URL;
    try {
      parsed = new URL(activeWsUrl);
    } catch {
      return null;
    }
    if (
      (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    const endpointUrl = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}/api/attachments`;
    if (unavailableAttachmentHttpEndpoints.has(endpointUrl)) {
      return null;
    }
    if (pairingToken !== null) {
      if (!isTrustedPairingTokenWsUrl(activeWsUrl, activeWsTrustOptions)) {
        return null;
      }
      return {
        endpointUrl,
        headers: { Authorization: `Bearer ${pairingToken}` },
      };
    }
    if (
      localToken !== null &&
      isDirectLoopbackHostname(parsed.hostname) &&
      isPlausibleLocalWsToken(localToken)
    ) {
      return {
        endpointUrl,
        headers: { [LOCAL_WS_TOKEN_HEADER]: localToken },
      };
    }
    return null;
  }
  function markAttachmentHttpUnavailable(endpointUrl: string): void {
    unavailableAttachmentHttpEndpoints.add(endpointUrl);
  }
  function invalidateTimelinePageRequests(clearErrors = false): void {
    timelinePageGeneration += 1;
    for (const req of inFlightTimelinePageRequests.values()) {
      clearTimeout(req.timer);
    }
    inFlightTimelinePageRequests.clear();
    store.clearTimelinePageLoading(clearErrors);
  }

  function clearPendingQueries() {
    receiptListeners.clear();
    suspendPrivilegedSessions();
    failPendingPrivileged();
    for (const finish of draftRequests.values()) finish();
    for (const finish of submissions.values()) finish(false);
    clearMcpProfile();
    clearEngineAuth();
    for (const finish of transfers.values()) finish();
    for (const finish of directoryRequests.values()) finish(null);
    for (const finish of directoryPickRequests.values()) {
      finish({ supported: false, cancelled: true, paths: [] });
    }
    for (const id of catalogRequests.keys()) finishModels(id);
    for (const id of commandCatalogRequests.keys()) finishCommands(id);
    rejectPendingMediaRequests("WebSocket connection closed.");
    for (const finish of guideRequests.values()) finish(null);
    for (const finish of verificationRequests.values()) finish(null);
    for (const finish of routingOutcomeRequests.values()) finish(null);
    for (const finish of instructionRequests.values()) finish(null);
    clearHtmlRequests();
    for (const finish of filePreviewRequests.values()) finish(null);
    inFlightThreadHistoryRequests.clear();
    invalidateTimelinePageRequests(false);
  }

  function requestTimelinePage(
    threadId: string,
    beforeOrdinal?: number,
    limit = DEFAULT_TIMELINE_PAGE_LIMIT,
  ): boolean {
    if (disposed || !threadId || inFlightTimelinePageRequests.has(threadId)) {
      return false;
    }
    const pagination = store.state.timelinePagination[threadId];
    const cursor = beforeOrdinal ?? pagination?.oldestOrdinal;
    if (cursor === null || cursor === undefined || !Number.isSafeInteger(cursor) || cursor < 0) {
      return false;
    }
    if (beforeOrdinal === undefined && pagination && !pagination.hasMore) {
      return false;
    }
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(MAX_TIMELINE_PAGE_LIMIT, Math.floor(limit)))
      : DEFAULT_TIMELINE_PAGE_LIMIT;
    const requestId = ulid();
    const frame: ClientFrame = {
      t: "requestTimelinePage",
      requestId,
      threadId,
      beforeOrdinal: cursor,
      limit: safeLimit,
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return false;
    }
    const projectId = store.state.projectId;
    const epoch = store.state.epoch;
    const generation = timelinePageGeneration;
    store.markTimelinePageLoading(threadId, true);
    const timer = setTimeout(() => {
      const current = inFlightTimelinePageRequests.get(threadId);
      if (!current || current.requestId !== requestId) {
        return;
      }
      inFlightTimelinePageRequests.delete(threadId);
      if (!disposed) {
        store.markTimelinePageError(
          threadId,
          tr("Timed out while loading earlier history. Try again."),
        );
      }
    }, timelinePageTimeoutMs);
    inFlightTimelinePageRequests.set(threadId, {
      requestId,
      threadId,
      projectId,
      epoch,
      generation,
      timer,
    });
    if (!sendFrame(frame)) {
      clearTimeout(timer);
      inFlightTimelinePageRequests.delete(threadId);
      store.markTimelinePageLoading(threadId, false);
      return false;
    }
    return true;
  }

  function requestThreadHistory(threadId: string): boolean {
    if (!threadId || inFlightThreadHistoryRequests.has(threadId)) {
      return false;
    }
    const requestId = ulid();
    const frame: ClientFrame = { t: "requestThreadHistory", requestId, threadId };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return false;
    }
    inFlightThreadHistoryRequests.set(threadId, requestId);
    store.markThreadHistoryLoading(threadId, true);
    if (!sendFrame(frame)) {
      inFlightThreadHistoryRequests.delete(threadId);
      store.markThreadHistoryLoading(threadId, false);
      return false;
    }
    return true;
  }

  function loadModels(
    engine: EngineId,
    threadId?: string,
    forceRefresh?: boolean,
  ): Promise<ModelCatalog> {
    const id = ulid();
    const frame: ClientFrame = {
      t: "requestModelCatalog",
      ...(forceRefresh ? { forceRefresh } : {}),
      engine,
      requestId: id,
      ...(threadId ? { threadId } : {}),
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext))
      return Promise.resolve({});
    return new Promise((resolve) => {
      catalogRequests.set(id, { engine, resolve, timer: setTimeout(() => finishModels(id), 8000) });
      if (!sendFrame(frame)) finishModels(id);
    });
  }

  function loadCommands(engine: EngineId, threadId?: string): Promise<CommandCatalog> {
    const id = ulid();
    const frame: ClientFrame = {
      t: "requestCommandCatalog",
      engine,
      requestId: id,
      ...(threadId ? { threadId } : {}),
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext))
      return Promise.resolve({});
    return new Promise((resolve) => {
      commandCatalogRequests.set(id, {
        engine,
        resolve,
        timer: setTimeout(() => finishCommands(id), 8000),
      });
      if (!sendFrame(frame)) finishCommands(id);
    });
  }

  function requestBody(mid: string): boolean {
    return sendFrame({ t: "requestBody", mid });
  }

  function clearDiffTimer(key: string | symbol): void {
    const pending = pendingDiffs.get(key);
    if (pending) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pendingDiffs.delete(key);
    }
  }

  function clearAllDiffTimers(): void {
    for (const key of pendingDiffs.keys()) clearDiffTimer(key);
  }

  // リポジトリを切り替えたら、旧要求の遅延応答もタイムアウト通知も無効にする。
  const unsubscribeDiffInvalidation = store.subscribeDiffInvalidation((threadId) => {
    clearDiffTimer(threadId);
    if (pendingDiffs.get(partialDiffKey)?.threadId === threadId) clearDiffTimer(partialDiffKey);
  });

  function requestDiff(threadId: string, scope: ThreadDiffScope = "all"): boolean {
    const requestId = `diff-${++nextDiffRequestSeq}`;
    const frame: ClientFrame = {
      t: "requestDiff",
      threadId,
      requestId,
      ...(scope === "all" ? {} : { scope }),
    };
    const ctx = store.state.authContext;
    if (socket?.offlineDemo) {
      if (
        ctx.mode !== "remote" ||
        ctx.scope !== "full" ||
        store.state.projectId === CHAT_SCOPE ||
        scope !== "all" ||
        !isDiffRequest(frame)
      )
        return false;
    } else if (
      !isClientFrameAllowedForAuthContext(
        frame,
        ctx,
        ctx.mode === "local"
          ? "local"
          : store.state.mediaDeliveryMode === "e2ee_chunk"
            ? "e2ee"
            : "direct_remote",
      )
    )
      return false;
    const sent = sendFrame(frame);
    if (sent) {
      const key = scope === "all" ? threadId : partialDiffKey;
      clearDiffTimer(key);
      const timer = setTimeout(() => {
        const pending = pendingDiffs.get(key);
        if (!disposed && pending?.requestId === requestId) {
          // タイムアウトは再試行を可能にする。再要求までは最新の遅延応答を受け付ける。
          pending.timer = null;
          store.markDiffError(
            threadId,
            "Diff refresh timed out. Retry to fetch latest changes.",
            scope,
          );
        }
      }, diffRequestTimeoutMs);
      pendingDiffs.set(key, { threadId, scope, requestId, timer });
      store.markDiffLoading(threadId, true, scope);
    }
    return sent;
  }

  function resubscribe(): boolean {
    clearResumeVerify();
    // 差分だけでは再照会を開始する snapshot が届かない場合がある。
    const needsSnapshot =
      requireFreshMobileSnapshot || pendingPrivileged.size > 0 || untrack(owners).size > 0;
    beginWorkspaceResync();
    return sendSubscribe(needsSnapshot);
  }

  function scheduleReconnect(): void {
    if (disposed || reconnectTimer !== null) {
      return;
    }
    const attempt = reconnectAttempt();
    const delayMs = Math.min(MAX_RECONNECT_MS, INITIAL_RECONNECT_MS * 2 ** attempt);
    batch(() => {
      setStatus("reconnecting");
      setReconnectAttempt(attempt + 1);
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!disposed) {
        connect();
      }
    }, delayMs);
  }

  // 切断した接続の ACK は受け取れない。入力を残して操作を解放し、再送はしない。
  function releaseChatCommands(): void {
    if (store.releaseDisconnectedCommands()) needsReconnectSnapshot = true;
    for (const pending of Object.values(store.state.pendingCommands)) {
      if (!isPendingChatCommand(pending) && pending.type !== "SwitchEngine") continue;
      store.onCommandError({
        t: "command.error",
        commandId: pending.commandId,
        code: "CONNECTION_LOST",
        message:
          pending.type === "SwitchEngine"
            ? "Connection lost. Check the selected model after reconnecting."
            : "Connection lost. Check the chat list before trying again.",
      });
    }
  }

  function applyAuthFailure(nextAuthState: Exclude<RemoteAuthState, "ok">): void {
    // Auth failures are terminal until the user supplies a (new) pairing token:
    // never spin the reconnect loop against a 4401/4403.
    if (nextAuthState === "remoteRevoked") {
      pairingToken = null;
    }
    batch(() => {
      store.clearDiffLoading();
      if (nextAuthState === "remoteRevoked") {
        setHasPairingToken(false);
      }
      setAuthState(nextAuthState);
      setReconnectAttempt(0);
      setStatus("disconnected");
    });
  }

  const hostSnapshotRequired = !!acceptEpoch || !!options.requireFreshDesktopSnapshot;

  function invalidateHostSnapshot() {
    setLocalAvatarSnapshot(false);
    if (acceptEpoch) setWorkspaceVerified(false);
    if (hostSnapshotRequired) store.clearDaemonStatus();
  }
  function connect(): void {
    if (disposed || !activeWsUrl) {
      return;
    }
    invalidateHostSnapshot();
    if (acceptEpoch) setDuplicateOf(null);
    clearResumeVerify();
    if (requireFreshMobileSnapshot) setAwaitingMobileSnapshot(true);
    const gen = ++connectGeneration;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket) {
      releaseChatCommands();
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      try {
        socket.close();
      } catch {
        // ignore close error on stale socket
      }
      socket = null;
    }
    resetSentSubscriptionState();

    batch(() => {
      clearPendingStreams();
      setStatus(reconnectAttempt() > 0 ? "reconnecting" : "connecting");
      clearPendingQueries();
      forgetPreview(false);
      clearAllDiffTimers();
      store.clearDiffLoading();
    });

    if (
      allowDesktopLocalToken &&
      localToken === null &&
      pairingToken === null &&
      isLoopbackWsUrl(activeWsUrl) &&
      !desktopTokenRefreshedForAttempt
    ) {
      const fetchToken = getDesktopLocalWsTokenFetcher(options.desktopTokenHostId);
      if (fetchToken) {
        desktopTokenRefreshedForAttempt = true;
        void Promise.resolve()
          .then(fetchToken)
          .then((fetched) => {
            if (disposed || gen !== connectGeneration) {
              return;
            }
            if (typeof fetched === "string" && isPlausibleLocalWsToken(fetched)) {
              localToken = fetched.trim();
            }
            openSocket();
          })
          .catch(() => {
            if (disposed || gen !== connectGeneration) {
              return;
            }
            openSocket();
          });
        return;
      }
    }

    openSocket();
  }

  function openSocket(): void {
    if (disposed) {
      return;
    }
    const urlWithPairing = appendPairingTokenToWsUrl(
      activeWsUrl,
      pairingToken,
      activeWsTrustOptions,
    );
    const ws = activeCreateSocket(
      appendLocalWsTokenToWsUrl(urlWithPairing, localToken, {
        hasPairingToken: pairingToken !== null,
      }),
    );
    socket = ws;
    const connectedHost = surfaceHost();

    ws.onopen = () => {
      if (socket !== ws || disposed) {
        return;
      }
      setGroupsSynced(false);
      pendingSnapshots.length = 0;
      echoesSnapshotId = false;
      desktopTokenRefreshedForAttempt = false;
      if (hasDisconnectedOnce) {
        hasDisconnectedOnce = false;
        store.dismissPairingTicket();
      }
      if (typeof document !== "undefined" || acceptEpoch)
        setClientPresence(foreground && (typeof document === "undefined" || !document.hidden));
      // Delta catch-up has no scoped completion frame, including when there are zero deltas.
      // On mobile use the existing snapshot path as a positive synchronization barrier.
      sendSubscribe(requireFreshMobileSnapshot || hostSnapshotRequired || spaceActive);
      batch(() => {
        setStatus("connected");
        setReconnectAttempt(0);
        setAuthState("ok");
      });
      resumeActivePrivileged();
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (socket !== ws || disposed) {
        return;
      }
      if (typeof ev.data !== "string") {
        return;
      }
      let parsed: unknown;
      const preParsed = (ev as unknown as Record<symbol, unknown>)[PRE_PARSED_FRAME_SYMBOL];
      if (preParsed !== undefined) {
        parsed = preParsed;
      } else {
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }
      }
      if (!isServerFrame(parsed)) {
        return;
      }
      if (acceptEpoch && !workspaceVerified() && parsed.t !== "snapshot") return;
      if (parsed.t === "groupDispatchReceipt") {
        const receive = receiptListeners.get(parsed.requestId);
        receiptListeners.delete(parsed.requestId);
        if (groupsSynced() && store.isCommandAllowed("UpdateRepoGroup")) receive?.(parsed);
        return;
      }
      if (parsed.t === "groupDetails") {
        if (store.isCommandAllowed("UpdateRepoGroup"))
          detailListeners.get(parsed.requestId)?.(parsed.details);
        return;
      }
      const spaceRequestId = spaceRequest();
      if (parsed.t === "snapshot") {
        if (!acceptsSnapshot(parsed, spaceRequestId)) return;
      } else if (
        spaceRequestId &&
        (parsed.t === "delta" || parsed.t === "stream" || parsed.t === "stream.reset")
      ) {
        // Project ID のない差分は、これから受け取る全量 snapshot に含まれる。
        return;
      }
      if (parsed.t === "privileged.session" || parsed.t === "privileged.result") {
        batch(() => handlePrivileged(parsed));
        return;
      }
      if (parsed.t === "mcpReadiness") {
        store.updateMcpReadiness(parsed);
        return;
      }
      if (parsed.t === "antigravityMcpStatus") {
        if (profileRequestId && antigravityMcp.allowed() && parsed.requestId === profileRequestId) {
          profileRequestId = undefined;
          setProfileResponse(parsed);
        }
        return;
      }
      if (!foreground && (parsed.t === "engineAuth.session" || parsed.t === "engineAuth.result"))
        return;
      if (parsed.t === "engineAuth.session") {
        setEngineAuth({ ok: true, session: parsed.session });
        return;
      }
      if (parsed.t === "engineAuth.result") {
        if (parsed.requestId !== authRequestId()) return;
        setAuthRequestId(undefined);
        const result = parsed;
        setEngineAuth((previous) => {
          // 同じログイン待ちへの復帰では keyed Show の DOM を作り直さない。
          const current = previous.session;
          const next = result.session;
          const unchanged =
            (current?.state === "awaiting_input" || current?.state === "awaiting_browser") &&
            next?.state === current.state &&
            current.engine === next.engine &&
            current.userCode === next.userCode &&
            current.sessionId === next.sessionId &&
            current.authorizationUrl === next.authorizationUrl &&
            current.expiresAt === next.expiresAt;
          return {
            ok: result.ok,
            ...(result.failure ? { failure: result.failure } : {}),
            session: next === undefined || unchanged ? (current ?? null) : next,
          };
        });
        return;
      }
      if (parsed.t === "attachment.result") {
        transfers.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "stream") {
        if (shouldBatchStreams()) {
          enqueueStreamFrame(parsed);
        } else {
          if (pendingStreamQueue.length > 0) {
            flushPendingStreams();
          }
          store.applyFrame(parsed);
        }
        return;
      }
      // Flush any coalesced stream chunks BEFORE applying durable/control frames
      // so message.completed / stream.reset / snapshot see exact accumulated text.
      if (pendingStreamQueue.length > 0) {
        flushPendingStreams();
      }
      // A late snapshot for a previous selection must not select that project
      // again and trigger another subscription. The initial default is unscoped.
      if (parsed.t === "snapshot") {
        if (
          activeProjectId &&
          (parsed.redirectedFrom ?? parsed.state.projectId) !== activeProjectId
        )
          return;
        if (acceptEpoch) {
          if (typeof parsed.epoch !== "string" || !parsed.epoch) return;
          const claim = acceptEpoch(parsed.epoch);
          if (!claim.accepted) {
            batch(() => {
              setDuplicateOf(claim.duplicateOf);
              disconnect();
            });
            return;
          }
        }
        if (parsed.redirectedFrom) {
          activeProjectId = parsed.state.projectId;
          activeLiveThreads = [];
          resetSentSubscriptionState();
        }
        invalidateTimelinePageRequests(true);
      }
      if (parsed.t === "reviewGuide" || parsed.t === "reviewGuideFile") {
        if (parsed.requestId) guideRequests.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "command.ack" || parsed.t === "command.error") {
        submissions.get(parsed.commandId)?.(parsed.t === "command.ack");
        guideRequests.get(parsed.commandId)?.(parsed);
      }
      if (parsed.t === "repositoryDirectory") {
        directoryRequests.get(parsed.requestId)?.(parsed.directory);
        return;
      }
      if (parsed.t === "repositoryDirectoryPickResult") {
        directoryPickRequests.get(parsed.requestId)?.({
          supported: parsed.supported,
          cancelled: parsed.cancelled,
          paths: parsed.paths,
          ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
        });
        return;
      }
      if (parsed.t === "verificationCatalog" || parsed.t === "verificationArtifact") {
        verificationRequests.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "routingOutcomes") {
        routingOutcomeRequests.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "projectInstructions") {
        instructionRequests.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "surfaceDraft") {
        draftRequests.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "htmlArtifact") {
        htmlRequests.get(parsed.requestId)?.(parsed);
        return;
      }
      if (parsed.t === "filePreview.result") {
        filePreviewRequests.get(parsed.requestId)?.(parsed.result);
        return;
      }
      if (parsed.t === "filePreview.revoked") {
        // 旧クライアント向けの共有解除通知。直接プレビューには共有 ID がない。
        return;
      }
      if (parsed.t === "modelCatalog") {
        finishModels(parsed.requestId, parsed.catalog);
        return;
      }
      if (parsed.t === "commandCatalog") {
        finishCommands(parsed.requestId, parsed.catalog);
        return;
      }
      if (parsed.t === "engineBinaryUpdateResult") {
        if (!parsed.ok) requestEngineUsage();
        return;
      }
      if (parsed.t === "engineUsage") {
        store.setEngineUsage(parsed.usage);
        return;
      }
      if (
        parsed.t === "mediaTicket" ||
        parsed.t === "mediaOpened" ||
        parsed.t === "mediaChunk" ||
        parsed.t === "mediaHistory" ||
        parsed.t === "mediaError"
      ) {
        const pending = pendingMediaRequests.get(parsed.requestId);
        if (parsed.t === "mediaHistory" && parsed.artifacts.length > 0) {
          store.mergeMediaArtifacts(parsed.artifacts);
        }
        if (pending) {
          pendingMediaRequests.delete(parsed.requestId);
          if (parsed.t === "mediaError") {
            pending.reject(new MediaWsRequestError(parsed.code, parsed.message));
          } else if (parsed.t !== pending.expectedType) {
            pending.reject(
              new MediaWsRequestError(
                "INTERNAL",
                `Unexpected response frame '${parsed.t}' for '${pending.expectedType}'.`,
              ),
            );
          } else {
            pending.resolve(parsed);
          }
        }
        return;
      }
      if (parsed.t === "arenaPreview") {
        if (
          preview?.requestId === parsed.requestId &&
          preview.arenaId === parsed.arenaId &&
          parsed.previews.every(
            (item) =>
              item.kind === "unavailable" ||
              item.kind === "markdown" ||
              item.kind === "diagram" ||
              item.kind === "table" ||
              item.kind === "data" ||
              (item.url === undefined) === (store.state.authContext.mode === "remote"),
          ) &&
          canPreview(parsed.arenaId, parsed.requestId)
        ) {
          clearTimeout(preview.timer);
          preview.receive(parsed.previews);
        }
        return;
      }
      if (parsed.t === "diff") {
        const tid = parsed.diff.threadId;
        const scope = parsed.diff.scope ?? "all";
        const key = scope === "all" ? tid : partialDiffKey;
        const pending = pendingDiffs.get(key);
        if (
          (parsed.requestId !== undefined && parsed.requestId !== pending?.requestId) ||
          (parsed.requestId === undefined &&
            (scope !== "all" || (parsed.diff.scope !== undefined && pending))) ||
          (pending && (pending.threadId !== tid || pending.scope !== scope))
        )
          return;
        clearDiffTimer(key);
      }
      if (parsed.t === "threadHistory") {
        const expectedReqId = inFlightThreadHistoryRequests.get(parsed.threadId);
        if (expectedReqId === parsed.requestId) {
          inFlightThreadHistoryRequests.delete(parsed.threadId);
        }
      }
      if (parsed.t === "timelinePage") {
        const pending = inFlightTimelinePageRequests.get(parsed.threadId);
        if (
          !pending ||
          pending.requestId !== parsed.requestId ||
          pending.generation !== timelinePageGeneration ||
          pending.projectId !== store.state.projectId ||
          pending.epoch !== store.state.epoch
        ) {
          return;
        }
        clearTimeout(pending.timer);
        inFlightTimelinePageRequests.delete(parsed.threadId);
        store.prependTimelinePage(parsed);
        return;
      }
      const previousIdentity = privilegedIdentity();
      const previousSeq = store.state.seq;
      batch(() => {
        store.applyFrame(parsed);
        if (
          (parsed.t === "snapshot" &&
            (parsed.requestId !== undefined || !pendingSnapshots.length)) ||
          (parsed.t === "threadSummaries" && parsed.libraryItems && !pendingSnapshots.length)
        )
          setGroupsSynced(true);
        if (parsed.t === "snapshot") {
          setLocalAvatarSnapshot(
            connectedHost === "local" && parsed.state.authContext?.mode === "local",
          );
          needsReconnectSnapshot = false;
          if (parsed.requestId !== undefined) pendingSnapshots.length = 0;
          setSpaceRequest(undefined);
        }
        if (
          previousIdentity !== privilegedIdentity() ||
          !store.state.privilegedCommandsSupported ||
          store.state.safeMode.active
        ) {
          if (owners().size || pendingPrivileged.size || failed().size) resetPrivileged();
        }
        if (acceptEpoch && parsed.t === "snapshot") setWorkspaceVerified(true);
        if (!requireFreshMobileSnapshot || (typeof document !== "undefined" && document.hidden)) {
          return;
        }
        if (parsed.t === "snapshot") {
          if (pendingResumeRequestId !== null) {
            const matchesResume =
              parsed.requestId === pendingResumeRequestId ||
              (parsed.requestId === undefined && pendingResumeLegacyEligible);
            if (!matchesResume) {
              return;
            }
            clearResumeVerify();
          }
          setMobileLastConfirmedAt(Date.now());
          setAwaitingMobileSnapshot(false);
        } else if (
          parsed.t === "delta" &&
          !awaitingMobileSnapshot() &&
          store.state.seq !== previousSeq
        ) {
          setMobileLastConfirmedAt(Date.now());
        }
      });
      if (parsed.t === "snapshot") {
        flushSurfaceDrafts();
        resumeActivePrivileged();
      } else if (parsed.t === "delta" && store.state.seq !== previousSeq) {
        for (const op of parsed.ops) {
          if (op.op !== "privilegedCommand.upserted" || !isPrivilegedTerminal(op.command)) continue;
          const id = op.command.operationId;
          if (!owners().has(id)) continue;
          // 終端では通知が来ない。進行中に要求した resume の遅延応答も破棄する。
          discardPrivilegedResumes(id);
          const next = new Map(sessions());
          next.delete(id);
          updateSessions(next);
          resumePrivileged(op.command);
        }
      }
    };

    ws.onerror = () => {
      // onclose will handle reconnect cleanly
    };

    ws.onclose = (ev?: CloseEvent) => {
      if (socket !== ws) {
        return;
      }
      invalidateHostSnapshot();
      clearResumeVerify();
      flushPendingStreams();
      socket = null;
      resetSentSubscriptionState();
      releaseChatCommands();
      clearPendingQueries();
      forgetPreview(false);
      clearAllDiffTimers();
      if (disposed) {
        batch(() => {
          store.clearDiffLoading();
          store.clearThreadHistoryLoading();
          setStatus("disconnected");
        });
        return;
      }
      hasDisconnectedOnce = true;
      if (ev?.code === WS_CLOSE_BIOMETRIC_LOCKED) {
        // Local biometric unlock was cancelled or unavailable: pause automatic reconnect loops
        // without showing the web pairing-token overlay; resume only on explicit user action.
        batch(() => {
          store.clearDiffLoading();
          store.clearThreadHistoryLoading();
          setReconnectAttempt(0);
          setStatus("disconnected");
        });
        return;
      }
      const nextAuthState = resolveRemoteAuthStateForCloseCode(ev?.code);
      if (nextAuthState !== "ok") {
        resetPrivileged();
        if (
          nextAuthState === "remoteAuthRequired" &&
          allowDesktopLocalToken &&
          pairingToken === null &&
          isLoopbackWsUrl(activeWsUrl) &&
          !desktopTokenRefreshedForAttempt
        ) {
          const fetchToken = getDesktopLocalWsTokenFetcher(options.desktopTokenHostId);
          if (fetchToken) {
            desktopTokenRefreshedForAttempt = true;
            const retryGen = ++connectGeneration;
            batch(() => {
              store.clearDiffLoading();
              setStatus("reconnecting");
            });
            void Promise.resolve()
              .then(fetchToken)
              .then((fetched) => {
                if (disposed || retryGen !== connectGeneration) {
                  return;
                }
                const trimmed =
                  typeof fetched === "string" && isPlausibleLocalWsToken(fetched)
                    ? fetched.trim()
                    : null;
                if (trimmed !== null && trimmed !== localToken) {
                  localToken = trimmed;
                  unavailableAttachmentHttpEndpoints.clear();
                  connect();
                  return;
                }
                applyAuthFailure("remoteAuthRequired");
              })
              .catch(() => {
                if (!disposed && retryGen === connectGeneration) {
                  applyAuthFailure("remoteAuthRequired");
                }
              });
            return;
          }
        }
        applyAuthFailure(nextAuthState);
        return;
      }
      batch(() => {
        store.clearDiffLoading();
        store.clearThreadHistoryLoading();
        scheduleReconnect();
      });
    };
  }

  /** Reconnect with a pairing token pasted into the Remote Pairing gate (memory only). */
  function authenticateWithPairingToken(token: string): boolean {
    const trimmed = token.trim();
    if (
      trimmed.length === 0 ||
      disposed ||
      !isTrustedPairingTokenWsUrl(activeWsUrl, activeWsTrustOptions)
    ) {
      return false;
    }
    resetPrivileged();
    pairingToken = trimmed;
    unavailableAttachmentHttpEndpoints.clear();
    batch(() => {
      setHasPairingToken(true);
      setAuthState("ok");
      setReconnectAttempt(0);
    });
    connect();
    return true;
  }

  function clearPairingToken(): void {
    resetPrivileged();
    pairingToken = null;
    setHasPairingToken(false);
  }

  /**
   * Switches the active WebSocket endpoint (e.g., mobile route handoff LAN -> Tailscale -> Cloudflared
   * or switching hosts), clearing pending stream coalescing, diff timers, and preview subscriptions
   * before opening the new connection without auto-resending dropped commands.
   */
  function switchEndpoint(next: SwitchEndpointOptions): void {
    if (disposed) {
      return;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket) {
      releaseChatCommands();
      forgetPreview(true);
      const prev = socket;
      socket = null;
      prev.onopen = null;
      prev.onclose = null;
      prev.onerror = null;
      prev.onmessage = null;
      try {
        prev.close(1000, "endpoint switch");
      } catch {
        // ignore close error on stale socket
      }
    }

    setLocalAvatarSnapshot(false);
    activeWsUrl = resolveWsUrl(next.url);
    if (next.createSocket !== undefined) {
      activeCreateSocket = next.createSocket;
    }
    if (next.trustedWsOrigins !== undefined || next.allowTailscaleWss !== undefined) {
      activeWsTrustOptions = resolveConfiguredWsTrustOptions({
        ...options,
        ...(next.trustedWsOrigins !== undefined ? { trustedWsOrigins: next.trustedWsOrigins } : {}),
        ...(next.allowTailscaleWss !== undefined
          ? { allowTailscaleWss: next.allowTailscaleWss }
          : {}),
      });
    }
    localEndpoint = isLocalPreviewConnection(
      activeWsUrl,
      typeof window === "undefined" ? undefined : window.location,
    );

    if (next.pairingToken !== undefined) {
      pairingToken =
        next.pairingToken !== null && isTrustedPairingTokenWsUrl(activeWsUrl, activeWsTrustOptions)
          ? next.pairingToken
          : null;
    } else if (
      pairingToken !== null &&
      !isTrustedPairingTokenWsUrl(activeWsUrl, activeWsTrustOptions)
    ) {
      pairingToken = null;
    }

    if (next.localToken !== undefined) {
      allowDesktopLocalToken = false;
      localToken =
        next.localToken !== null && isPlausibleLocalWsToken(next.localToken)
          ? next.localToken.trim()
          : null;
    } else if (
      next.resetSubscription &&
      next.pairingToken !== undefined &&
      next.pairingToken !== null
    ) {
      allowDesktopLocalToken = false;
      localToken = null;
    } else if (next.resetSubscription && pairingToken === null) {
      allowDesktopLocalToken = true;
    }
    desktopTokenRefreshedForAttempt = false;
    connectGeneration += 1;
    resetSentSubscriptionState();
    unavailableAttachmentHttpEndpoints.clear();

    batch(() => {
      if (next.resetSubscription === true) {
        setSpaceRequest(undefined);
        resetPrivileged();
        store.clearPrivilegedTerminals();
        store.setEngineUsage(null);
        activeProjectId = next.initialProjectId ?? CHAT_SCOPE;
        activeLiveThreads = [];
        skipStoreFallbackOnNextSubscribe = true;
        needsReconnectSnapshot = false;
        setMobileLastConfirmedAt(null);
      }
      hasDisconnectedOnce = false;
      clearPendingStreams();
      clearPendingQueries();
      forgetPreview(false);
      clearAllDiffTimers();
      store.clearDiffLoading();
      store.clearThreadHistoryLoading();
      setHasPairingToken(pairingToken !== null);
      setReconnectAttempt(0);
      setAuthState("ok");
    });

    connect();
  }

  /** Cancels any pending backoff timer and reconnects immediately. */
  function reconnectNow(): void {
    if (disposed) {
      return;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    desktopTokenRefreshedForAttempt = false;
    connect();
  }

  /** Reports mobile/browser foreground presence without queuing when disconnected. */
  function setClientPresence(foreground: boolean): boolean {
    const frame: ClientFrame = { t: "clientPresence", foreground };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return false;
    }
    return sendFrame(frame);
  }

  function setForeground(value: boolean): void {
    if (foreground === value) return;
    if (!value) flushSurfaceDrafts();
    foreground = value;
    setPrivilegedForeground(value);
    if (!value) {
      resetPrivileged();
      store.clearPrivilegedTerminals();
    }
    if (value) flushSurfaceDrafts();
    if (!value) {
      clearMcpProfile();
      clearEngineAuth();
      clearHtmlRequests();
    }
    setClientPresence(value && (typeof document === "undefined" || !document.hidden));
    setLiveThreads(value ? activeLiveThreads : []);
    if (value) resumeActivePrivileged();
  }

  function disconnect(): void {
    invalidateHostSnapshot();
    connectGeneration += 1;
    clearResumeVerify();
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket) {
      if (!disposed && !duplicateOf()) releaseChatCommands();
      const prev = socket;
      socket = null;
      prev.onopen = null;
      prev.onclose = null;
      prev.onerror = null;
      prev.onmessage = null;
      try {
        prev.close(1000, "client disconnect");
      } catch {
        // ignore
      }
    }
    resetSentSubscriptionState();
    batch(() => {
      clearPendingStreams();
      setStatus("disconnected");
      clearPendingQueries();
      forgetPreview(false);
      clearAllDiffTimers();
      if (!duplicateOf()) store.clearDiffLoading();
    });
  }

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.hidden) flushSurfaceDrafts();
    setSurfaceVisible(!document.hidden);
    if (document.hidden) {
      if (requireFreshMobileSnapshot) beginWorkspaceResync();
      else suspendPrivilegedSessions();
      failPendingPrivileged();
    }
    setClientPresence(foreground && !document.hidden);
    if (document.hidden) {
      clearResumeVerify();
      return;
    }
    flushPendingStreams();
    store.flushHiddenBuffer();
    if (!requireFreshMobileSnapshot) {
      resumeActivePrivileged();
      flushSurfaceDrafts();
      return;
    }
    if (status() === "connected" && socket && socket.readyState === WS_OPEN) {
      beginWorkspaceResync();
      if (pendingResumeRequestId !== null) {
        return;
      }
      const reqId = ulid();
      pendingResumeRequestId = reqId;
      pendingResumeLegacyEligible = false;
      queueMicrotask(() => {
        if (pendingResumeRequestId === reqId) {
          pendingResumeLegacyEligible = true;
        }
      });
      if (!sendSubscribe(true, reqId)) {
        clearResumeVerify();
        reconnectNow();
        return;
      }
      resumeVerifyTimer = setTimeout(() => {
        if (disposed || pendingResumeRequestId !== reqId) return;
        clearResumeVerify();
        reconnectNow();
      }, resumeVerifyTimeoutMs);
      return;
    }
    if (status() === "reconnecting" || status() === "connected") {
      reconnectNow();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  function reportWorkspaceNotSynced(commandId = ulid()) {
    store.onCommandError({
      t: "command.error",
      commandId,
      code: "WORKSPACE_NOT_SYNCED",
      message: tr("Waiting for the latest workspace state. Nothing was sent."),
    });
    return { commandId, sent: false };
  }

  function sendCommand(
    payload: ClientCommandPayload,
    explicitCommandId?: string,
  ): { readonly commandId: string; readonly sent: boolean } {
    const commandId = explicitCommandId ?? ulid();
    if (
      !workspaceVerified() ||
      (!isMobileWorkspaceCurrent() &&
        (payload.type === "SendPrompt" ||
          payload.type === "ClearQueuedThreadPrompt" ||
          payload.type === "StartChat" ||
          payload.type === "HandoffChatToCoordinator" ||
          payload.type === "ResolvePermission" ||
          payload.type === "BatchResolvePermissions" ||
          payload.type === "ResolveDecision" ||
          payload.type === "CancelTurn"))
    ) {
      return reportWorkspaceNotSynced(commandId);
    }
    const frame: ClientFrame = {
      t: "command",
      commandId,
      payload,
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      store.onCommandError({
        t: "command.error",
        commandId,
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        message: `${payload.type} is not allowed for this remote device scope.`,
      });
      return { commandId, sent: false };
    }
    const sent = sendFrame(frame);
    if (!sent) {
      store.onCommandError({
        t: "command.error",
        commandId,
        code: "NOT_CONNECTED",
        message: "Daemon WebSocket is not connected.",
      });
    }
    return { commandId, sent };
  }

  function createProject(input: {
    readonly additionalRootPaths?: readonly string[];
    readonly name: string;
    readonly rootPath?: string;
    readonly defaultBaseBranch?: string;
    readonly defaultCoordinatorEngine?: EngineId;
    readonly defaultWorkerEngine?: EngineId;
  }) {
    const projectId = ulid();
    const repoId = input.rootPath?.trim() ? ulid() : null;
    const primaryThreadId = ulid();
    const payload: ClientCommandPayload = {
      type: "CreateProject",
      ...(input.additionalRootPaths?.length
        ? { additionalRootPaths: input.additionalRootPaths }
        : {}),
      name: input.name,
      ...(repoId && input.rootPath ? { rootPath: input.rootPath, repoId } : {}),
      projectId,
      primaryThreadId,
      ...(input.defaultBaseBranch !== undefined
        ? { defaultBaseBranch: input.defaultBaseBranch }
        : {}),
      ...(input.defaultCoordinatorEngine !== undefined
        ? { defaultCoordinatorEngine: input.defaultCoordinatorEngine }
        : {}),
      ...(input.defaultWorkerEngine !== undefined
        ? { defaultWorkerEngine: input.defaultWorkerEngine }
        : {}),
    };
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "CreateProject" });
    const res = sendCommand(payload, commandId);
    // The workspace selects the new project only after command.ack.
    return { ...res, projectId, repoId, primaryThreadId };
  }

  function sendGroupCommand(
    payload: RepoGroupCommand | Extract<ClientCommandPayload, { type: "CreateProject" }>,
  ) {
    const commandId =
      payload.type === "SendGroupPrompt" && payload.draftId ? payload.draftId : ulid();
    if (
      !groupsSynced() ||
      !isMobileWorkspaceCurrent() ||
      !store.isCommandAllowed("UpdateRepoGroup")
    )
      return { sent: false, commandId };
    store.trackPendingCommand({ commandId, type: "GroupCommand" });
    return sendCommand(payload, commandId);
  }
  function sendChatCommand(
    payload: Extract<
      ClientCommandPayload,
      {
        type:
          | "StartChat"
          | "MoveChat"
          | "HandoffChatToCoordinator"
          | "ManageLibraryItem"
          | "TrashArchivedWorkers"
          | "TrashPastArenas";
      }
    >,
  ) {
    const commandId = ulid();
    // メッセージの先行表示とは独立に、所属変更を含むコミットの応答を待つ。
    store.trackPendingCommand({
      commandId,
      type: payload.type,
      ...("threadId" in payload ? { threadId: payload.threadId } : {}),
    });
    return sendCommand(payload, commandId);
  }

  function changeRepository(
    payload: Extract<
      ClientCommandPayload,
      {
        type:
          | "SetFolderSharedWrite"
          | "AttachRepository"
          | "SetPrimaryRepository"
          | "DetachRepository";
      }
    >,
  ) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: payload.type });
    return sendCommand(payload, commandId);
  }

  function createThread(input: {
    readonly repoId?: string | null;
    readonly projectId: string;
    readonly title: string;
    readonly role?: ThreadRole;
    readonly origin?: ThreadOrigin;
    readonly preferredEngine?: EngineId;
    readonly createWorktree?: boolean;
    readonly baseBranch?: string;
    readonly model?: string;
    readonly effort?: string;
  }) {
    const threadId = ulid();
    const commandId = ulid();
    const payload: ClientCommandPayload = {
      type: "CreateThread",
      projectId: input.projectId,
      ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
      title: input.title,
      threadId,
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.preferredEngine !== undefined ? { preferredEngine: input.preferredEngine } : {}),
      ...(input.createWorktree !== undefined ? { createWorktree: input.createWorktree } : {}),
      ...(input.baseBranch !== undefined && input.baseBranch.trim().length > 0
        ? { baseBranch: input.baseBranch.trim() }
        : {}),
      ...(input.model !== undefined && input.model.trim().length > 0
        ? { model: input.model.trim() }
        : {}),
      ...(input.effort !== undefined && input.effort.trim().length > 0
        ? { effort: input.effort.trim() }
        : {}),
    };
    store.trackPendingCommand({ commandId, type: "CreateThread", threadId });
    const res = sendCommand(payload, commandId);
    return { ...res, threadId };
  }

  function changeWorkRequest(
    type: "CloseWorkRequest" | "ReopenWorkRequest",
    projectId: string,
    workRequestId: string,
  ) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type, projectId });
    return sendCommand({ type, projectId, workRequestId }, commandId);
  }

  function clearQueuedPrompt(prompt: import("@anyprojects/contracts").QueuedThreadPrompt) {
    const commandId = ulid();
    const { threadId, projectId, id: queuedPromptId } = prompt;
    store.trackPendingCommand({ commandId, type: "ClearQueuedThreadPrompt", threadId, projectId });
    return sendCommand(
      { type: "ClearQueuedThreadPrompt", threadId, projectId, queuedPromptId },
      commandId,
    );
  }
  function sendPrompt(input: {
    readonly learnMode?: boolean;
    readonly consumeQueuedPromptId?: string;
    readonly targetWorkRequestId?: string;
    readonly attachments?: readonly import("@anyprojects/contracts").PromptAttachment[];
    readonly projectId: string;
    readonly threadId: string;
    readonly text: string;
  }) {
    const commandId = ulid();
    const userMessageId = ulid();
    const turnId = ulid();

    const thread = store.state.threads[input.threadId];
    const turn = store.state.turns[store.state.latestTurnIdByThread[input.threadId] ?? ""];
    if (
      input.consumeQueuedPromptId ||
      thread?.status === "queued" ||
      (turn &&
        ["requested", "dispatched", "streaming"].includes(turn.status) &&
        (thread?.role !== "coordinator" || turn.triggerKind === "user"))
    ) {
      store.trackPendingCommand({
        commandId,
        threadId: input.threadId,
        projectId: input.projectId,
        type: "SendPrompt",
        userMessageId,
      });
    } else
      store.addOptimisticUserMessage({
        commandId,
        projectId: input.projectId,
        threadId: input.threadId,
        turnId,
        userMessageId,
        text: input.text,
        ...(input.attachments ? { attachments: input.attachments } : {}),
      });

    const res = sendCommand(
      {
        type: "SendPrompt",
        ...(input.learnMode ? { learnMode: true } : {}),
        ...(input.consumeQueuedPromptId
          ? { consumeQueuedPromptId: input.consumeQueuedPromptId }
          : {}),
        ...(input.targetWorkRequestId ? { targetWorkRequestId: input.targetWorkRequestId } : {}),
        projectId: input.projectId,
        threadId: input.threadId,
        userMessageId,
        turnId,
        text: input.text,
        ...(input.attachments ? { attachments: input.attachments } : {}),
      },
      commandId,
    );

    return { ...res, userMessageId, turnId };
  }

  function resolvePermission(input: {
    readonly projectId: string;
    readonly permissionId: string;
    readonly decision: PermissionDecision;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "ResolvePermission" });
    return sendCommand(
      {
        type: "ResolvePermission",
        projectId: input.projectId,
        permissionId: input.permissionId,
        decision: input.decision,
      },
      commandId,
    );
  }

  function resolveElicitation(input: {
    readonly projectId: string;
    readonly elicitationId: string;
    readonly action: ElicitationAction;
    readonly content?: ElicitationResponseContent;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "ResolveElicitation" });
    return sendCommand(
      {
        type: "ResolveElicitation",
        projectId: input.projectId,
        elicitationId: input.elicitationId,
        action: input.action,
        ...(input.content !== undefined ? { content: input.content } : {}),
      },
      commandId,
    );
  }

  function cancelTurn(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly turnId?: string;
    readonly reason?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "CancelTurn",
      threadId: input.threadId,
    });
    return sendCommand(
      {
        type: "CancelTurn",
        projectId: input.projectId,
        threadId: input.threadId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      commandId,
    );
  }

  function switchEngine(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly engine: EngineId;
    readonly model?: string | null;
    readonly effort?: string | null;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "SwitchEngine",
      threadId: input.threadId,
    });
    return sendCommand(
      {
        type: "SwitchEngine",
        projectId: input.projectId,
        threadId: input.threadId,
        engine: input.engine,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      },
      commandId,
    );
  }

  function createPullRequest(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly title: string;
    readonly body: string;
    readonly baseBranch?: string;
    readonly draft?: boolean;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "CreatePullRequest",
      threadId: input.threadId,
    });
    return sendCommand(
      {
        type: "CreatePullRequest",
        projectId: input.projectId,
        threadId: input.threadId,
        title: input.title,
        body: input.body,
        ...(input.baseBranch !== undefined && input.baseBranch.trim().length > 0
          ? { baseBranch: input.baseBranch.trim() }
          : {}),
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
      },
      commandId,
    );
  }

  function updateGoalDocument(input: {
    readonly projectId: string;
    readonly sections: readonly SharedContextSection[];
    readonly expectedVersion?: number;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "UpdateGoalDocument",
    });
    return sendCommand(
      {
        type: "UpdateGoalDocument",
        projectId: input.projectId,
        sections: input.sections.map((section) => ({ ...section })),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      },
      commandId,
    );
  }

  function appendContextEntry(input: {
    readonly projectId: string;
    readonly docName: SharedContextEntryDocName;
    readonly title: string;
    readonly body: string;
    readonly entryId?: string;
    readonly sourceThreadId?: string | null;
  }) {
    const commandId = ulid();
    const entryId = input.entryId ?? ulid();
    store.trackPendingCommand({
      commandId,
      type: "AppendContextEntry",
      ...(input.sourceThreadId ? { threadId: input.sourceThreadId } : {}),
    });
    const res = sendCommand(
      {
        type: "AppendContextEntry",
        projectId: input.projectId,
        docName: input.docName,
        title: input.title,
        body: input.body,
        entryId,
        ...(input.sourceThreadId !== undefined ? { sourceThreadId: input.sourceThreadId } : {}),
      },
      commandId,
    );
    return { ...res, entryId };
  }

  function replaceContextSection(input: {
    readonly projectId: string;
    readonly docName: "goal" | "architecture";
    readonly sectionId: string;
    readonly heading: string;
    readonly body: string;
    readonly expectedVersion: number;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "ReplaceContextSection",
    });
    return sendCommand(
      {
        type: "ReplaceContextSection",
        projectId: input.projectId,
        docName: input.docName,
        sectionId: input.sectionId,
        heading: input.heading,
        body: input.body,
        expectedVersion: input.expectedVersion,
      },
      commandId,
    );
  }

  function sendCuration(
    payload: Extract<
      ClientCommandPayload,
      { type: "ReviewContextCuration" | "RevertContextCuration" }
    >,
  ) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: payload.type });
    return sendCommand(payload, commandId);
  }
  function reviewContextProposal(input: {
    readonly projectId: string;
    readonly proposalId: string;
    readonly decision: "accept" | "reject";
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "ReviewContextProposal",
    });
    return sendCommand(
      {
        type: "ReviewContextProposal",
        projectId: input.projectId,
        proposalId: input.proposalId,
        decision: input.decision,
      },
      commandId,
    );
  }

  function updateTaskStatus(input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly status: TaskStatus;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "UpdateTaskStatus",
    });
    return sendCommand(
      {
        type: "UpdateTaskStatus",
        projectId: input.projectId,
        taskId: input.taskId,
        status: input.status,
      },
      commandId,
    );
  }

  function resumeAutonomousLoop(input: { readonly projectId: string; readonly threadId?: string }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "ResumeAutonomousLoop",
      ...(input.threadId ? { threadId: input.threadId } : {}),
    });
    return sendCommand(
      {
        type: "ResumeAutonomousLoop",
        projectId: input.projectId,
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      },
      commandId,
    );
  }

  function requestBtw(input: {
    readonly repoId?: string | null;
    readonly projectId: string;
    readonly coordinatorThreadId: string;
    readonly text: string;
    readonly mentions?: readonly string[];
    readonly engine?: EngineId;
    readonly model?: string;
    readonly effort?: string;
    readonly fromThreadId?: string;
    readonly readOnly?: boolean;
    readonly selectedWorkerThreadId?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "BtwRequested",
      threadId: input.coordinatorThreadId,
    });
    return sendCommand(
      {
        type: "BtwRequested",
        projectId: input.projectId,
        ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
        coordinatorThreadId: input.coordinatorThreadId,
        text: input.text,
        ...(input.mentions !== undefined ? { mentions: [...input.mentions] } : {}),
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.fromThreadId !== undefined ? { fromThreadId: input.fromThreadId } : {}),
        ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
        ...(input.selectedWorkerThreadId !== undefined
          ? { selectedWorkerThreadId: input.selectedWorkerThreadId }
          : {}),
      },
      commandId,
    );
  }

  function forkThread(input: {
    readonly fromTurnId?: string;
    readonly projectId: string;
    readonly sourceThreadId: string;
    readonly fromSeq?: number;
    readonly engine?: EngineId;
    readonly model?: string;
    readonly effort?: string;
    readonly title?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "ForkThread",
      threadId: input.sourceThreadId,
    });
    return sendCommand(
      {
        type: "ForkThread",
        projectId: input.projectId,
        sourceThreadId: input.sourceThreadId,
        ...(input.fromTurnId !== undefined ? { fromTurnId: input.fromTurnId } : {}),
        ...(input.fromSeq !== undefined ? { fromSeq: input.fromSeq } : {}),
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.title !== undefined && input.title.trim().length > 0
          ? { title: input.title.trim() }
          : {}),
      },
      commandId,
    );
  }

  function startArena(input: {
    readonly permissionMode?: PermissionMode | null;
    readonly repoId?: string | null;
    readonly projectId: string;
    readonly sourceThreadId: string;
    readonly title: string;
    readonly prompt: string;
    readonly engines: readonly EngineId[];
    readonly fromSeq?: number;
    readonly baseBranch?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "StartArena",
      threadId: input.sourceThreadId,
    });
    return sendCommand(
      {
        type: "StartArena",
        projectId: input.projectId,
        permissionMode: input.permissionMode ?? null,
        ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
        sourceThreadId: input.sourceThreadId,
        title: input.title,
        prompt: input.prompt,
        engines: [...input.engines],
        ...(input.fromSeq !== undefined ? { fromSeq: input.fromSeq } : {}),
        ...(input.baseBranch !== undefined && input.baseBranch.trim().length > 0
          ? { baseBranch: input.baseBranch.trim() }
          : {}),
      },
      commandId,
    );
  }

  function adoptArenaWinner(input: {
    readonly projectId: string;
    readonly arenaGroupId: string;
    readonly winnerThreadId: string;
    readonly strategy?: "merge" | "pr";
    readonly prTitle?: string;
    readonly prBody?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "AdoptArenaWinner",
      threadId: input.winnerThreadId,
    });
    return sendCommand(
      {
        type: "AdoptArenaWinner",
        projectId: input.projectId,
        arenaGroupId: input.arenaGroupId,
        winnerThreadId: input.winnerThreadId,
        ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
        ...(input.prTitle !== undefined ? { prTitle: input.prTitle } : {}),
        ...(input.prBody !== undefined ? { prBody: input.prBody } : {}),
      },
      commandId,
    );
  }

  function discardArena(input: { readonly projectId: string; readonly arenaGroupId: string }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "DiscardArena",
    });
    return sendCommand(
      {
        type: "DiscardArena",
        projectId: input.projectId,
        arenaGroupId: input.arenaGroupId,
      },
      commandId,
    );
  }

  function archiveWorkers(input: {
    readonly projectId: string;
    readonly threadIds: readonly string[];
  }) {
    const commandId = ulid();
    return sendCommand(
      {
        type: "ArchiveWorkers",
        projectId: input.projectId,
        threadIds: [...input.threadIds],
      },
      commandId,
    );
  }

  function scheduleReminder(input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly remindAt: number;
    readonly note?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "ScheduleReminder",
      threadId: input.threadId,
    });
    return sendCommand(
      {
        type: "ScheduleReminder",
        projectId: input.projectId,
        threadId: input.threadId,
        remindAt: input.remindAt,
        ...(input.note !== undefined && input.note.trim().length > 0
          ? { note: input.note.trim() }
          : {}),
      },
      commandId,
    );
  }

  function cancelReminder(input: { readonly projectId: string; readonly threadId: string }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "CancelReminder",
      threadId: input.threadId,
    });
    return sendCommand(
      {
        type: "CancelReminder",
        projectId: input.projectId,
        threadId: input.threadId,
      },
      commandId,
    );
  }

  function acceptFailover(input: {
    readonly projectId: string;
    readonly suggestionId: string;
    readonly targetEngine?: EngineId;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "AcceptFailover",
    });
    return sendCommand(
      {
        type: "AcceptFailover",
        projectId: input.projectId,
        suggestionId: input.suggestionId,
        ...(input.targetEngine !== undefined ? { targetEngine: input.targetEngine } : {}),
      },
      commandId,
    );
  }

  function dismissFailover(input: { readonly projectId: string; readonly suggestionId: string }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "DismissFailover",
    });
    return sendCommand(
      {
        type: "DismissFailover",
        projectId: input.projectId,
        suggestionId: input.suggestionId,
      },
      commandId,
    );
  }

  function updateThreadPermissionMode(input: {
    projectId: string;
    threadId: string;
    permissionMode: PermissionMode | null;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "UpdateThreadPermissionMode",
      threadId: input.threadId,
    });
    return sendCommand({ type: "UpdateThreadPermissionMode", ...input }, commandId);
  }

  function updateProjectSettings(input: {
    readonly permissionMode?: PermissionMode;
    readonly projectId: string;
    readonly autoFailoverEnabled?: boolean;
    readonly worktreeCopyPaths?: readonly string[];
    readonly worktreeSetupScript?: string | null;
    readonly maxConcurrentWorkers?: number;
    readonly maxAutonomousTurns?: number;
    readonly routingPreset?: RoutingPreset;
    readonly requireIndependentReview?: boolean;
    readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string | null>>>;
    readonly slotRouteOverrides?: SlotRouteOverridesPatch;
    readonly autoRepairEnabled?: boolean;
    readonly maxRepairAttempts?: MaxRepairAttempts;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "UpdateProjectSettings",
    });
    return sendCommand(
      {
        type: "UpdateProjectSettings",
        projectId: input.projectId,
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        ...(input.autoFailoverEnabled !== undefined
          ? { autoFailoverEnabled: input.autoFailoverEnabled }
          : {}),
        ...(input.worktreeCopyPaths !== undefined
          ? { worktreeCopyPaths: input.worktreeCopyPaths }
          : {}),
        ...(input.worktreeSetupScript !== undefined
          ? { worktreeSetupScript: input.worktreeSetupScript }
          : {}),
        ...(input.maxConcurrentWorkers !== undefined
          ? { maxConcurrentWorkers: input.maxConcurrentWorkers }
          : {}),
        ...(input.maxAutonomousTurns !== undefined
          ? { maxAutonomousTurns: input.maxAutonomousTurns }
          : {}),
        ...(input.routingPreset !== undefined ? { routingPreset: input.routingPreset } : {}),
        ...(input.requireIndependentReview !== undefined
          ? { requireIndependentReview: input.requireIndependentReview }
          : {}),
        ...(input.slotProfileOverrides !== undefined
          ? { slotProfileOverrides: input.slotProfileOverrides }
          : {}),
        ...(input.slotRouteOverrides !== undefined
          ? { slotRouteOverrides: input.slotRouteOverrides }
          : {}),
        ...(input.autoRepairEnabled !== undefined
          ? { autoRepairEnabled: input.autoRepairEnabled }
          : {}),
        ...(input.maxRepairAttempts !== undefined
          ? { maxRepairAttempts: input.maxRepairAttempts }
          : {}),
      },
      commandId,
    );
  }

  function updateRepositoryVerificationSpec(input: {
    readonly groupDefaults?:
      | { readonly expectedRepoGroupId: string; readonly expectedGroupVersion: number }
      | undefined;
    readonly projectId: string;
    readonly repoId?: string;
    readonly commands: readonly VerificationCommandSpec[];
    readonly surfaceGlobs?: readonly string[];
    readonly testGlobs?: readonly string[];
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "UpdateRepositoryVerificationSpec",
    });
    return sendCommand(
      {
        type: "UpdateRepositoryVerificationSpec",
        ...(input.groupDefaults ? { alsoUpdateGroupDefault: true, ...input.groupDefaults } : {}),
        projectId: input.projectId,
        ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
        commands: input.commands.map((cmd) => ({
          ...cmd,
          args: [...cmd.args],
          ...(cmd.stages !== undefined ? { stages: [...cmd.stages] } : {}),
          ...(cmd.envAllowlist !== undefined ? { envAllowlist: [...cmd.envAllowlist] } : {}),
        })),
        ...(input.surfaceGlobs !== undefined ? { surfaceGlobs: [...input.surfaceGlobs] } : {}),
        ...(input.testGlobs !== undefined ? { testGlobs: [...input.testGlobs] } : {}),
      },
      commandId,
    );
  }

  function runVerification(input: {
    readonly projectId: string;
    readonly repoId?: string | null;
    readonly threadId: string;
    readonly baseTarget?: "local" | "remote";
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "RunVerification",
      threadId: input.threadId,
    });
    return sendCommand(
      {
        type: "RunVerification",
        projectId: input.projectId,
        ...(typeof input.repoId === "string" && input.repoId.length > 0
          ? { repoId: input.repoId }
          : {}),
        threadId: input.threadId,
        ...(input.baseTarget !== undefined ? { baseTarget: input.baseTarget } : {}),
      },
      commandId,
    );
  }

  function resolveDecision(input: {
    readonly projectId: string;
    readonly decisionId: string;
    readonly optionId: string;
    readonly responseNote?: string | null;
    readonly recordToDecisionsDoc?: boolean;
    readonly extraAllowedCommands?: readonly ExtraAllowedCommandRule[];
  }) {
    const commandId = ulid();
    store.trackPendingCommand({
      commandId,
      type: "ResolveDecision",
    });
    return sendCommand(
      {
        type: "ResolveDecision",
        projectId: input.projectId,
        decisionId: input.decisionId,
        optionId: input.optionId,
        ...(typeof input.responseNote === "string" && input.responseNote.length > 0
          ? { responseNote: input.responseNote }
          : {}),
        ...(input.recordToDecisionsDoc !== undefined
          ? { recordToDecisionsDoc: input.recordToDecisionsDoc }
          : {}),
        ...(input.extraAllowedCommands !== undefined
          ? {
              extraAllowedCommands: input.extraAllowedCommands.map((rule) => ({
                executable: rule.executable,
                argsPrefix: [...rule.argsPrefix],
              })),
            }
          : {}),
      },
      commandId,
    );
  }

  function createSubscription(input: {
    readonly projectId: string;
    readonly name: string;
    readonly config: SubscriptionConfig;
    readonly enabled?: boolean;
  }) {
    const commandId = ulid();
    const subscriptionId = ulid();
    store.trackPendingCommand({ commandId, type: "CreateSubscription" });
    const res = sendCommand(
      {
        type: "CreateSubscription",
        projectId: input.projectId,
        subscriptionId,
        name: input.name,
        config: input.config,
        enabled: input.enabled ?? true,
      },
      commandId,
    );
    return { ...res, subscriptionId };
  }

  function updateSubscription(input: {
    readonly projectId: string;
    readonly subscriptionId: string;
    readonly name?: string;
    readonly config?: SubscriptionConfig;
    readonly enabled?: boolean;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "UpdateSubscription" });
    return sendCommand(
      {
        type: "UpdateSubscription",
        projectId: input.projectId,
        subscriptionId: input.subscriptionId,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
      commandId,
    );
  }

  function deleteSubscription(input: {
    readonly onlyStoppedPrWatch?: boolean;
    readonly projectId: string;
    readonly subscriptionId: string;
  }) {
    const commandId = ulid();
    // 旧デーモンは DeleteSubscription の追加フィールドを無視するため、整理は専用の型で送る。
    const type = input.onlyStoppedPrWatch ? "PruneStoppedPrWatch" : "DeleteSubscription";
    store.trackPendingCommand({ commandId, type });
    return sendCommand(
      {
        type,
        projectId: input.projectId,
        subscriptionId: input.subscriptionId,
      },
      commandId,
    );
  }

  function triggerSubscriptionPoll(input: {
    readonly projectId: string;
    readonly subscriptionId: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "TriggerSubscriptionPoll" });
    return sendCommand(
      {
        type: "TriggerSubscriptionPoll",
        projectId: input.projectId,
        subscriptionId: input.subscriptionId,
      },
      commandId,
    );
  }

  function batchResolvePermissions(input: {
    readonly projectId: string;
    readonly permissionIds: readonly string[];
    readonly decision: PermissionDecision;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "BatchResolvePermissions" });
    return sendCommand(
      {
        type: "BatchResolvePermissions",
        projectId: input.projectId,
        permissionIds: [...input.permissionIds],
        decision: input.decision,
      },
      commandId,
    );
  }

  function issueDeviceToken(input: {
    readonly deviceName: string;
    readonly scope?: RemoteScope;
    readonly ttlMs?: number | null;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "IssueDeviceToken" });
    return sendCommand(
      {
        type: "IssueDeviceToken",
        deviceName: input.deviceName,
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      },
      commandId,
    );
  }

  function revokeDeviceToken(input: { readonly deviceId: string }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "RevokeDeviceToken" });
    return sendCommand({ type: "RevokeDeviceToken", deviceId: input.deviceId }, commandId);
  }

  function configureTailscaleServe(input: { readonly enabled: boolean }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "ConfigureTailscaleServe" });
    return sendCommand({ type: "ConfigureTailscaleServe", enabled: input.enabled }, commandId);
  }

  function issueMobilePairingTicket(
    input: {
      readonly suggestedDeviceName?: string;
      readonly scope?: RemoteScope;
      readonly ttlMs?: number;
    } = {},
  ) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "IssueMobilePairingTicket" });
    return sendCommand(
      {
        type: "IssueMobilePairingTicket",
        ...(input.suggestedDeviceName !== undefined
          ? { suggestedDeviceName: input.suggestedDeviceName }
          : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      },
      commandId,
    );
  }

  function configureCompanionTransports(input: {
    readonly lanEnabled?: boolean;
    readonly tailscaleEnabled?: boolean;
    readonly cloudflaredEnabled?: boolean;
    readonly cloudflaredMode?: CloudflaredMode;
    readonly sleepPolicy?: RemoteSleepPolicy;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "ConfigureCompanionTransports" });
    return sendCommand(
      {
        type: "ConfigureCompanionTransports",
        ...(input.lanEnabled !== undefined ? { lanEnabled: input.lanEnabled } : {}),
        ...(input.tailscaleEnabled !== undefined
          ? { tailscaleEnabled: input.tailscaleEnabled }
          : {}),
        ...(input.cloudflaredEnabled !== undefined
          ? { cloudflaredEnabled: input.cloudflaredEnabled }
          : {}),
        ...(input.cloudflaredMode !== undefined ? { cloudflaredMode: input.cloudflaredMode } : {}),
        ...(input.sleepPolicy !== undefined ? { sleepPolicy: input.sleepPolicy } : {}),
      },
      commandId,
    );
  }

  function registerPushSubscription(input: {
    readonly platform: PushPlatform;
    readonly pushToken: string;
    readonly privacyMode?: PushPrivacyMode;
    readonly filter?: PushSubscriptionFilter;
    readonly relayUrl?: string;
  }) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "RegisterPushSubscription" });
    return sendCommand(
      {
        type: "RegisterPushSubscription",
        platform: input.platform,
        pushToken: input.pushToken,
        ...(input.privacyMode !== undefined ? { privacyMode: input.privacyMode } : {}),
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.relayUrl !== undefined ? { relayUrl: input.relayUrl } : {}),
      },
      commandId,
    );
  }

  function unregisterPushSubscription() {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "UnregisterPushSubscription" });
    return sendCommand({ type: "UnregisterPushSubscription" }, commandId);
  }

  function beginDaemonDrain(
    input: { readonly reason?: string; readonly pendingUpdateVersion?: string } = {},
  ) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "BeginDaemonDrain" });
    return sendCommand(
      {
        type: "BeginDaemonDrain",
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.pendingUpdateVersion !== undefined
          ? { pendingUpdateVersion: input.pendingUpdateVersion }
          : {}),
      },
      commandId,
    );
  }

  function cancelDaemonDrain() {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "CancelDaemonDrain" });
    return sendCommand({ type: "CancelDaemonDrain" }, commandId);
  }

  function forceInterruptAndDrain(input: { readonly reason?: string } = {}) {
    const commandId = ulid();
    store.trackPendingCommand({ commandId, type: "ForceInterruptAndDrain" });
    return sendCommand(
      {
        type: "ForceInterruptAndDrain",
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      commandId,
    );
  }

  function dismissIssuedToken(): void {
    store.dismissIssuedToken();
  }

  function dismissPairingTicket(): void {
    store.dismissPairingTicket();
  }

  function dispose(): void {
    flushSurfaceDrafts();
    disposed = true;
    unsubscribeDiffInvalidation();
    needsReconnectSnapshot = false;
    resetPrivileged();
    disconnect();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    store.dispose();
  }

  if (options.autoConnect !== false) {
    connect();
  }

  function requestEngineUsage(options?: {
    readonly refresh?: boolean;
    readonly force?: boolean;
    readonly engine?: EngineId;
  }): boolean {
    const frame: ClientFrame = {
      t: "requestEngineUsage",
      requestId: ulid(),
      ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
      ...(options?.force !== undefined ? { force: options.force } : {}),
      ...(options?.engine !== undefined ? { engine: options.engine } : {}),
    };
    if (!isClientFrameAllowedForAuthContext(frame, store.state.authContext)) {
      return false;
    }
    return sendFrame(frame);
  }

  return {
    get wsUrl() {
      return activeWsUrl;
    },
    status,
    reconnectAttempt,
    isMobileWorkspaceCurrent,
    workspaceVerified,
    groupsSynced,
    sendGroupCommand,
    requestGroupDetails,
    requestGroupDispatchReceipt,
    reportWorkspaceNotSynced,
    duplicateOf,
    setForeground,
    mobileLastConfirmedAt,
    authState,
    hasPairingToken,
    authenticateWithPairingToken,
    clearPairingToken,
    switchEndpoint,
    reconnectNow,
    setClientPresence,
    connect,
    disconnect,
    dispose,
    setSubscription,
    setSpaceActive(value: boolean) {
      spaceActive = value;
    },
    spaceRequest,
    setLiveThreads,
    resubscribe,
    requestBody,
    requestThreadHistory,
    requestTimelinePage,
    reviewGuides,
    requestVerification,
    requestRoutingOutcomes,
    requestProjectInstructions,
    requestHtmlArtifact,
    requestHtmlDocument,
    openSurfaceDraft,
    unsavedSurfaceDrafts,
    flushSurfaceDrafts,
    surfaceVisible,
    requestFilePreview,
    requestMediaTicket,
    openMediaTransfer,
    readMediaChunk,
    closeMediaTransfer,
    requestMediaHistory,
    listDirectory,
    pickRepositoryDirectories,
    loadModels,
    loadCommands,
    requestEngineUsage,
    requestEngineBinaryUpdate(engine?: EngineId) {
      const frame: ClientFrame = {
        t: "requestEngineBinaryUpdate",
        requestId: ulid(),
        ...(engine ? { engine } : {}),
      };
      return (
        !store.state.safeMode.active &&
        isClientFrameAllowedForAuthContext(frame, store.state.authContext) &&
        sendFrame(frame)
      );
    },
    resolveMcpReadiness(
      threadId: string,
      turnId: string,
      attempt: number,
      action: "retry" | "continue",
    ) {
      const frame = { t: "resolveMcpReadiness", threadId, turnId, attempt, action } as const;
      if (
        status() === "connected" &&
        workspaceVerified() &&
        isMobileWorkspaceCurrent() &&
        privilegedForeground() &&
        isClientFrameAllowedForAuthContext(frame, store.state.authContext)
      )
        sendFrame(frame);
    },
    antigravityMcp,
    canSendEngineAuth,
    requestEngineAuth,
    privileged,
    resetPrivileged,
    engineAuth,
    clearEngineAuth,
    authRequestId,
    requestDiff,
    canPreview,
    observePreviews,
    sendCommand,
    createProject,
    sendChatCommand,
    changeRepository,
    createThread,
    transferAttachment,
    getSpaceAvatarsHttpTarget,
    getAttachmentHttpTarget,
    markAttachmentHttpUnavailable,
    sendPrompt,
    clearQueuedPrompt,
    closeWorkRequest: (projectId: string, workRequestId: string) =>
      changeWorkRequest("CloseWorkRequest", projectId, workRequestId),
    reopenWorkRequest: (projectId: string, workRequestId: string) =>
      changeWorkRequest("ReopenWorkRequest", projectId, workRequestId),
    resolvePermission,
    resolveElicitation,
    recordBackgroundTurnFeedback: (projectId: string, threadId: string, turnId: string) =>
      sendCommand({ type: "RecordBackgroundTurnFeedback", projectId, threadId, turnId }),
    cancelTurn,
    switchEngine,
    createPullRequest,
    updateGoalDocument,
    appendContextEntry,
    replaceContextSection,
    sendCuration,
    reviewContextProposal,
    updateTaskStatus,
    resumeAutonomousLoop,
    requestBtw,
    forkThread,
    startArena,
    adoptArenaWinner,
    discardArena,
    archiveWorkers,
    scheduleReminder,
    cancelReminder,
    acceptFailover,
    dismissFailover,
    updateProjectSettings,
    updateThreadPermissionMode,
    updateRepositoryVerificationSpec,
    runVerification,
    resolveDecision,
    createSubscription,
    updateSubscription,
    deleteSubscription,
    triggerSubscriptionPoll,
    batchResolvePermissions,
    issueDeviceToken,
    revokeDeviceToken,
    configureTailscaleServe,
    issueMobilePairingTicket,
    configureCompanionTransports,
    registerPushSubscription,
    unregisterPushSubscription,
    beginDaemonDrain,
    cancelDaemonDrain,
    forceInterruptAndDrain,
    dismissIssuedToken,
    dismissPairingTicket,
  };
}

export type WorkspaceWsClient = ReturnType<typeof createWorkspaceWsClient>;
