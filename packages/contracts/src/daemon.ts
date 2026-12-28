import { isUntrustedPermission, type Permission, type TrustLevel } from "./domain.js";
import type { DecisionKind, DecisionRiskLevel } from "./evidence.js";

/**
 * Phase 5 daemon lifecycle and `control.sock` IPC (docs/02-backend-and-data-spec.md §1, §1.2, §1.4).
 *
 * `apps/desktop` (Electron main) talks to the `apps/server` daemon ONLY through this NDJSON
 * protocol over the `0600` Unix domain socket: one JSON object per `\n`-terminated line.
 */

export const CONTROL_SOCKET_PROTOCOL_VERSION_V1 = 1;
export const CONTROL_SOCKET_PROTOCOL_VERSION = 2;

export function isWindowsNamedPipePath(path: string): boolean {
  return path.startsWith("\\\\.\\pipe\\");
}

export const CONTROL_SOCKET_FILE_NAME = "control.sock";
export const MCP_SOCKET_FILE_NAME = "mcp.sock";

/** Maximum UTF-8 byte length of a Unix domain socket path (`sun_path` minus NUL). */
export const MAX_UNIX_SOCKET_PATH_BYTES_DARWIN = 103;
export const MAX_UNIX_SOCKET_PATH_BYTES_LINUX = 107;

/** Pure UTF-8 byte length helper (no Node `Buffer` dependency in contracts). */
export function utf8ByteLength(value: string): number {
  const len = value.length;
  let bytes = len;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      continue;
    }
    if (code <= 0x7ff) {
      bytes += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Surrogate pair: 2 UTF-16 code units -> 4 UTF-8 bytes (+2 net over `len`).
        bytes += 2;
        i += 1;
      } else {
        bytes += 2;
      }
    } else {
      bytes += 2;
    }
  }
  return bytes;
}

export function getMaxUnixSocketPathBytes(platform: string): number {
  return platform === "darwin"
    ? MAX_UNIX_SOCKET_PATH_BYTES_DARWIN
    : MAX_UNIX_SOCKET_PATH_BYTES_LINUX;
}

function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return path.slice(0, end);
}

export const DAEMON_ENDPOINTS_REL_PATH = "run/endpoints.json";

export interface DaemonEndpointsRecord {
  readonly version: 1;
  readonly pid: number;
  readonly epoch?: string;
  readonly controlSocketPath: string;
  readonly mcpSocketPath: string;
  readonly tempSocketDir?: string | null;
  readonly updatedAt: number;
}

/** Linux のクライアントは所有者と権限を確認したファイルを読み、公開済みの値を使う。 */
export function parseDaemonEndpoints(raw: string): DaemonEndpointsRecord | null {
  try {
    const record: Partial<DaemonEndpointsRecord> | null = JSON.parse(raw);
    if (
      record?.version !== 1 ||
      !Number.isSafeInteger(record.pid) ||
      !record.pid ||
      record.pid < 1 ||
      !Number.isSafeInteger(record.updatedAt) ||
      (record.epoch !== undefined && typeof record.epoch !== "string") ||
      (record.tempSocketDir != null && typeof record.tempSocketDir !== "string") ||
      typeof record.controlSocketPath !== "string" ||
      typeof record.mcpSocketPath !== "string" ||
      record.controlSocketPath === record.mcpSocketPath
    )
      return null;
    const control = record.controlSocketPath;
    const mcp = record.mcpSocketPath;
    if (isWindowsNamedPipePath(control)) {
      if (
        !/^\\\\\.\\pipe\\anyprojects-[0-9a-f]{12}-[0-9a-f]{16}-control$/.test(control) ||
        mcp !== control.replace(/-control$/, "-mcp") ||
        !record.epoch ||
        record.tempSocketDir !== null
      )
        return null;
    } else if (
      [control, mcp].some(
        (path) =>
          !path.startsWith("/") ||
          path.startsWith("//") ||
          path.includes("\0") ||
          utf8ByteLength(path) > MAX_UNIX_SOCKET_PATH_BYTES_LINUX,
      )
    )
      return null;
    return record as DaemonEndpointsRecord;
  } catch {
    return null;
  }
}

export interface ResolveDaemonSocketPathOptions {
  readonly runtimeDir?: string;
  readonly endpointsFileName?: string;
  /** Linux の長いパス用にサーバーが mkdtemp で確保したディレクトリ。 */
  readonly tempSocketDir?: string;
  readonly dataDir: string;
  readonly fileName?: string;
  readonly platform?: string;
  readonly uid?: number;
  /** Short fallback base directory used only when `<dataDir>/<fileName>` exceeds `sun_path`. */
  readonly fallbackRootDir?: string;
}

export function daemonEndpointsPath(options: ResolveDaemonSocketPathOptions): string {
  return `${stripTrailingSlashes(options.dataDir)}/${options.endpointsFileName ?? DAEMON_ENDPOINTS_REL_PATH}`;
}

export interface ResolvedDaemonSocketPath {
  readonly usedRuntimeDir: boolean;
  readonly socketPath: string;
  readonly socketDir: string;
  readonly usedShortFallback: boolean;
  readonly maxBytes: number;
}

/** Linux は検証済みの runtimeDir を優先し、長いパスでは一時ディレクトリを必須にする。 */
export function resolveDaemonSocketPath(
  options: ResolveDaemonSocketPathOptions,
): ResolvedDaemonSocketPath {
  const fileName = options.fileName ?? CONTROL_SOCKET_FILE_NAME;
  const platform = options.platform ?? "darwin";
  if (platform === "win32")
    throw new Error("Windows Named Pipe は run/endpoints.json を参照してください");
  const maxBytes = getMaxUnixSocketPathBytes(platform);
  if (platform === "linux" && options.runtimeDir?.trim()) {
    const socketDir = `${stripTrailingSlashes(options.runtimeDir)}/anyprojects`;
    const socketPath = `${socketDir}/${fileName}`;
    if (utf8ByteLength(socketPath) <= maxBytes) {
      return { socketDir, socketPath, usedRuntimeDir: true, usedShortFallback: false, maxBytes };
    }
  }
  const normalizedDataDir = stripTrailingSlashes(options.dataDir);
  const directPath = `${normalizedDataDir}/${fileName}`;
  // 片方だけ長さ超過でも、確保済みの一時ディレクトリを両ソケットで共有する。
  if (!(platform === "linux" && options.tempSocketDir) && utf8ByteLength(directPath) <= maxBytes) {
    return {
      socketPath: directPath,
      usedRuntimeDir: false,
      socketDir: normalizedDataDir,
      usedShortFallback: false,
      maxBytes,
    };
  }
  const fallbackRoot = stripTrailingSlashes(options.fallbackRootDir ?? "/tmp");
  const uidPart =
    options.uid !== undefined && Number.isFinite(options.uid) ? String(options.uid) : "u";
  const hash = fnv1a64Hex(normalizedDataDir).slice(0, 12);
  const socketDir =
    platform === "linux" ? options.tempSocketDir : `${fallbackRoot}/ap-${uidPart}-${hash}`;
  if (!socketDir)
    throw new Error(`Linux socket directory required, see ${daemonEndpointsPath(options)}`);
  const socketPath = `${socketDir}/${fileName}`;
  if (utf8ByteLength(socketPath) > maxBytes) {
    throw new Error(
      `Resolved daemon socket path exceeds ${maxBytes} UTF-8 bytes (${utf8ByteLength(socketPath)}B): ${socketPath}`,
    );
  }
  return {
    socketPath,
    socketDir,
    usedShortFallback: true,
    usedRuntimeDir: false,
    maxBytes,
  };
}

export type DaemonPhase = "running" | "draining" | "shutting_down";

export const WS_PROTOCOL_VERSION = 1;

export interface DaemonStatusSnapshot {
  readonly wsProtocolVersion?: number;
  readonly capabilities?: readonly string[];
  readonly phase: DaemonPhase;
  readonly pid: number;
  readonly buildId?: string;
  readonly version: string;
  readonly protocolVersion: number;
  readonly startedAt: number;
  readonly wsPort: number;
  readonly safeMode: boolean;
  readonly activeTurnCount: number;
  readonly pendingPermissionCount: number;
  readonly pendingElicitationCount?: number;
  readonly activeWorkerCount: number;
  readonly drainReason?: string;
  readonly drainStartedAt?: number;
  readonly pendingUpdateVersion?: string;
}

/** New turns (user, inbox, subscription) may only be dispatched while `running`. */
export function canDaemonAcceptNewTurns(phase: DaemonPhase): boolean {
  return phase === "running";
}

/** Drain is complete (safe to `shutdown` and swap binaries) once no turn is in flight. */
export function isDaemonDrainReady(status: DaemonStatusSnapshot): boolean {
  return status.phase === "draining" && status.activeTurnCount === 0;
}

export type DesktopNotificationKind =
  | "permission_requested"
  | "untrusted_approval"
  | "worker_finished"
  | "worker_failed"
  | "quota_failover"
  | "reminder_triggered"
  | "conflict_detected"
  | "drain_ready"
  | "decision_requested"
  | "verification_ready";

/** Untrusted requests get the dedicated `untrusted_approval` notification. */
export function resolvePermissionNotificationKind(
  permission: Pick<Permission, "trustLevel">,
): "permission_requested" | "untrusted_approval" {
  return isUntrustedPermission(permission) ? "untrusted_approval" : "permission_requested";
}

export type AttentionTier = "silent" | "briefing" | "interrupt" | "deliverable";

export function classifyAttentionTier(
  event: Pick<
    DesktopNotificationEvent,
    "decisionKind" | "decisionReason" | "verifiedDeliverable"
  > & { readonly kind: DesktopNotificationKind | "question"; readonly superseded?: boolean },
): AttentionTier {
  if (event.superseded) return "silent";
  switch (event.kind) {
    case "decision_requested":
      if (
        event.decisionKind === "context_proposal" ||
        event.decisionReason === "untrusted_briefing" ||
        event.decisionReason === "routing_recommendation"
      )
        return "briefing";
      return event.decisionKind === "adopt" ? "deliverable" : "interrupt";
    case "verification_ready":
      return event.verifiedDeliverable ? "deliverable" : "briefing";
    case "worker_failed":
    case "conflict_detected":
    case "worker_finished":
      return "briefing";
    default:
      return "interrupt";
  }
}

export interface DesktopNotificationEvent {
  readonly repoId?: string | null;
  readonly id: string;
  readonly kind: DesktopNotificationKind;
  readonly decisionKind?: DecisionKind;
  readonly decisionReason?: string;
  readonly verifiedDeliverable?: boolean;
  /** `null` only for daemon-wide notifications such as `drain_ready`. */
  readonly projectId: string | null;
  readonly threadId?: string;
  readonly permissionId?: string;
  readonly suggestionId?: string;
  readonly arenaId?: string;
  readonly decisionId?: string;
  readonly verificationRunId?: string;
  readonly riskLevel?: DecisionRiskLevel;
  readonly requiresInteractiveReview?: boolean;
  readonly trustLevel?: TrustLevel;
  readonly title: string;
  readonly body: string;
  readonly createdAt: number;
}

export interface DrainBeginParams {
  readonly reason?: string;
  readonly pendingUpdateVersion?: string;
}

export interface ForceInterruptParams {
  readonly reason?: string;
}

export interface ShutdownParams {
  /** `false` (default) rejects with `INVALID_PHASE` unless the drain is ready. */
  readonly force?: boolean;
}

export interface NotificationsPollParams {
  /** Return events strictly after this id; `null`/omitted = all retained events. */
  readonly afterId?: string | null;
  readonly limit?: number;
}

export interface ControlSocketParamsMap {
  readonly status: undefined;
  readonly "drain.begin": DrainBeginParams;
  readonly "drain.cancel": undefined;
  readonly "drain.force_interrupt": ForceInterruptParams;
  readonly shutdown: ShutdownParams;
  readonly "notifications.poll": NotificationsPollParams;
  readonly "notifications.subscribe": undefined;
}

export interface NotificationsPollResult {
  readonly events: readonly DesktopNotificationEvent[];
  /** Pass back as `afterId` on the next poll; `null` when no event has ever been retained. */
  readonly cursor: string | null;
}

export interface ControlSocketResultMap {
  readonly status: DaemonStatusSnapshot;
  readonly "drain.begin": DaemonStatusSnapshot;
  readonly "drain.cancel": DaemonStatusSnapshot;
  readonly "drain.force_interrupt": DaemonStatusSnapshot;
  readonly shutdown: { readonly accepted: true };
  readonly "notifications.poll": NotificationsPollResult;
  readonly "notifications.subscribe": { readonly subscribed: true };
}

export type ControlSocketMethod = keyof ControlSocketParamsMap;

export const ALL_CONTROL_SOCKET_METHODS: readonly ControlSocketMethod[] = [
  "status",
  "drain.begin",
  "drain.cancel",
  "drain.force_interrupt",
  "shutdown",
  "notifications.poll",
  "notifications.subscribe",
] as const;

type ControlSocketRequestFor<M extends ControlSocketMethod> =
  ControlSocketParamsMap[M] extends undefined
    ? { readonly kind: "request"; readonly id: string; readonly method: M }
    : {
        readonly kind: "request";
        readonly id: string;
        readonly method: M;
        readonly params?: ControlSocketParamsMap[M];
      };

export type ControlSocketRequest = {
  readonly [M in ControlSocketMethod]: ControlSocketRequestFor<M>;
}[ControlSocketMethod];

export type ControlSocketErrorCode =
  | "UNAUTHORIZED"
  | "BAD_REQUEST"
  | "UNKNOWN_METHOD"
  | "INVALID_PHASE"
  | "UNSUPPORTED_PROTOCOL"
  | "INTERNAL";

export interface ControlSocketError {
  readonly code: ControlSocketErrorCode;
  readonly message: string;
}

export type ControlSocketResponse =
  | {
      readonly [M in ControlSocketMethod]: {
        readonly kind: "response";
        readonly id: string;
        readonly method: M;
        readonly ok: true;
        readonly result: ControlSocketResultMap[M];
      };
    }[ControlSocketMethod]
  | {
      readonly kind: "response";
      readonly id: string;
      readonly method: ControlSocketMethod | null;
      readonly ok: false;
      readonly error: ControlSocketError;
    };

/** Unsolicited server -> desktop lines, sent only after `notifications.subscribe`. */
export type ControlSocketPush =
  | {
      readonly kind: "push";
      readonly topic: "notification";
      readonly event: DesktopNotificationEvent;
    }
  | { readonly kind: "push"; readonly topic: "status"; readonly status: DaemonStatusSnapshot };

export type ControlSocketServerMessage = ControlSocketResponse | ControlSocketPush;

/** Serializes one NDJSON line (always `\n`-terminated, never containing a raw newline). */
export function encodeControlSocketLine(
  message: ControlSocketRequest | ControlSocketServerMessage,
): string {
  return `${JSON.stringify(message)}\n`;
}

const CONTROL_SOCKET_METHOD_SET: ReadonlySet<string> = new Set(ALL_CONTROL_SOCKET_METHODS);

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(line: string): Readonly<Record<string, unknown>> | null {
  const len = line.length;
  let start = 0;
  while (start < len) {
    const code = line.charCodeAt(start);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      start += 1;
      continue;
    }
    // Avoid throwing SyntaxError (expensive stack capture) for obvious non-object lines.
    if (code !== 0x7b) {
      return null;
    }
    break;
  }
  if (start >= len) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return isPlainObject(value) ? value : null;
}

export function isControlSocketMethod(value: unknown): value is ControlSocketMethod {
  return typeof value === "string" && CONTROL_SOCKET_METHOD_SET.has(value);
}

/**
 * Parses one desktop -> daemon NDJSON line. Returns `null` for malformed JSON, a non-request
 * envelope, an unknown method, or non-object `params`. Field-level param validation stays with
 * the handler.
 */
export function parseControlSocketRequest(line: string): ControlSocketRequest | null {
  const obj = parseJsonObject(line);
  if (obj?.["kind"] !== "request" || typeof obj["id"] !== "string") {
    return null;
  }
  if (!isControlSocketMethod(obj["method"])) {
    return null;
  }
  const params = obj["params"];
  if (params !== undefined && !isPlainObject(params)) {
    return null;
  }
  return obj as unknown as ControlSocketRequest;
}

/** Parses one daemon -> desktop NDJSON line (response or push). */
export function parseControlSocketServerMessage(line: string): ControlSocketServerMessage | null {
  const obj = parseJsonObject(line);
  if (!obj) {
    return null;
  }
  if (obj["kind"] === "response") {
    if (typeof obj["id"] !== "string" || typeof obj["ok"] !== "boolean") {
      return null;
    }
    return obj as unknown as ControlSocketResponse;
  }
  if (obj["kind"] === "push") {
    const validTopic =
      (obj["topic"] === "notification" && isPlainObject(obj["event"])) ||
      (obj["topic"] === "status" && isPlainObject(obj["status"]));
    return validTopic ? (obj as unknown as ControlSocketPush) : null;
  }
  return null;
}

// Desktop 内の案内用。デーモンの WS / control フレームには含めない。
export type ManualUpdate = "apt" | "readonly" | "signature" | "translocated" | "rollback_failed";

export interface UpdateDetails {
  readonly deferredReason?:
    | "disabled"
    | "suppressed"
    | "daemon_not_running"
    | "active_turns"
    | "pending_permissions"
    | "awaiting_second_idle"
    | "active_remote_host"
    | "unsaved_drafts"
    | "draft_check_failed";
  readonly manualUpdate?: ManualUpdate;
  readonly source?: "local_bundle" | "github_release";
  readonly buildId?: string;
  readonly bootBuildId?: string;
  readonly bootVersion?: string;
  readonly checking?: boolean;
  readonly lastCheckedAt?: number | null;
  readonly error?: string | null;
  readonly autoApplyLocalBuilds?: boolean;
}
export function updateDeferralLabel(
  reason: NonNullable<UpdateDetails["deferredReason"]>,
  locale: "en" | "ja",
) {
  const labels = {
    disabled: ["Automatic updates disabled", "自動更新はオフです"],
    suppressed: ["Previous update failed", "前回の更新に失敗しました"],
    daemon_not_running: ["Waiting for daemon", "デーモンの起動待ちです"],
    active_turns: ["Waiting for turns to finish", "ターンの終了待ちです"],
    pending_permissions: ["Waiting for permissions", "承認待ちです"],
    awaiting_second_idle: ["Confirming idle state", "アイドル状態を確認中です"],
    active_remote_host: ["Remote connection active", "リモート接続中です"],
    unsaved_drafts: ["Unsaved drafts", "未保存の下書きがあります"],
    draft_check_failed: ["Could not check drafts", "下書きを確認できませんでした"],
  } as const;
  return labels[reason][locale === "ja" ? 1 : 0];
}
export type DesktopUpdateStatus = UpdateDetails &
  (
    | { readonly kind: "none" }
    | { readonly kind: "available"; readonly version: string }
    | { readonly kind: "in_progress"; readonly version: string; readonly stage: string }
  );
