import { type ChildProcess, spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import {
  type CancelSemantics,
  type ElicitationDeliveryMode,
  type ElicitationFormSchema,
  type ElicitationResponseContent,
  type EngineCaps,
  type EngineErrorKind,
  type EngineId,
  type EngineLimitKind,
  type EngineQuotaPool,
  type ModelSwitchMode,
  normalizeElicitationFormSchema,
  sanitizeElicitationMessage,
} from "@anyprojects/contracts";
import { deriveEngineCaps } from "./caps.js";
import {
  type AcpTurnModelUsage,
  extractAntigravityTierLabel,
  extractTurnUsageMeta,
  parseAcpQuotaPools,
  parseTimestampMs,
} from "./quota-probe.js";
import type { EngineSpawnStagger } from "./spawn-stagger.js";
import {
  buildEngineSpawnSpec,
  type EngineSpawnOptions,
  type EngineSpawnSpec,
  resolveEngineSpawnSpec,
} from "./specs.js";
import {
  attachNdjsonLineSplitter,
  classifyAcpStdoutLine,
  DEFAULT_MAX_NDJSON_LINE_LENGTH,
  DiagnosticRingBuffer,
} from "./transport-filter.js";

const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_REQUEST_CANCELLED = -32800;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000;
const MAX_STDERR_CHARS = 64 * 1024;
const MAX_TOOL_METADATA_ENTRIES = 512;
const MAX_AVAILABLE_COMMANDS = 256;
const COMMAND_CONTROL_CHAR_RE = /\p{C}/u;
const COMMAND_CONTROL_CHARS_G_RE = /\p{C}+/gu;
const COMMAND_WS_RE = /\s/;
const COMMAND_COLLAPSE_WS_RE = /\s+/g;
const EMPTY_RECORD: Readonly<Record<string, unknown>> = Object.freeze({});
const MODEL_OR_EFFORT_CONFIG_IDS = new Set([
  "model",
  "effort",
  "thought_level",
  "reasoning_effort",
]);
const MODEL_CONFIG_CANDIDATE_IDS: readonly string[] = ["model"];
/** 許可の判定を AnyProjects に一元化するため、Claude は常に「毎回確認する」モードで動かす。 */
const CLAUDE_PERMISSION_MODE = "default";
const PERMISSION_MODE_CONFIG_ID = "mode";
const MAX_PERMISSION_MODE_SYNC_ATTEMPTS = 3;
const MAX_PROVISIONAL_SESSION_SETTINGS = 64;
const EFFORT_CONFIG_CANDIDATE_IDS: readonly string[] = [
  "effort",
  "thought_level",
  "reasoning_effort",
];

export type AcpProcessSpawner = (
  spec: EngineSpawnSpec,
  env: NodeJS.ProcessEnv,
  cwd: string,
) => ChildProcess;

export interface McpServerEnvVar {
  readonly name: string;
  readonly value: string;
}

export interface McpServerStdioConfig {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>> | readonly McpServerEnvVar[];
}

export type AcpContentBlock =
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: { readonly uri: string; readonly mimeType: string; readonly text: string };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name: string;
      readonly mimeType?: string;
    }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: string; readonly [key: string]: unknown };

export interface AcpSystemPrompt {
  readonly mode: "append" | "override";
  readonly content: readonly AcpContentBlock[];
}

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | (string & {});

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other"
  | (string & {});

export type AcpToolCallStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | (string & {});

export type AcpTerminalToolCallStatus = "completed" | "failed" | "cancelled";

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | (string & {});
}

export interface AcpUsageCost {
  readonly amount: number;
  readonly currency: string;
}

export interface AcpAvailableCommand {
  readonly name: string;
  readonly description: string;
  readonly inputHint?: string;
  readonly isSkill?: boolean;
}

export type AcpSessionEvent =
  | {
      readonly type: "TextDelta";
      readonly sessionId: string;
      readonly text: string;
    }
  | {
      readonly type: "ThoughtDelta";
      readonly sessionId: string;
      readonly text: string;
    }
  | {
      readonly type: "ToolCallStarted";
      readonly mcpServerConflict?: true;
      readonly implicitStatus?: true;
      readonly hasExplicitToolName: boolean;
      readonly mcpServer?: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly title: string;
      readonly toolKind: AcpToolKind;
      readonly status: AcpToolCallStatus;
      readonly rawInput?: unknown;
      readonly locations?: readonly unknown[];
    }
  | {
      readonly type: "ToolCallUpdated";
      readonly mcpServerConflict?: true;
      readonly hasExplicitToolName: boolean;
      readonly mcpServer?: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly title?: string;
      readonly toolKind?: AcpToolKind;
      readonly status?: AcpToolCallStatus;
      readonly rawInput?: unknown;
      readonly rawOutput?: unknown;
      readonly content?: readonly unknown[];
      readonly locations?: readonly unknown[];
    }
  | {
      readonly type: "ToolCallCompleted";
      readonly mcpServerConflict?: true;
      readonly hasExplicitToolName: boolean;
      readonly mcpServer?: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly title?: string;
      readonly toolKind?: AcpToolKind;
      readonly status: AcpTerminalToolCallStatus;
      readonly rawInput?: unknown;
      readonly rawOutput?: unknown;
      readonly content?: readonly unknown[];
    }
  | {
      readonly type: "PermissionAutoAllowed";
      readonly sessionId: string;
      readonly toolCallId: string;
    }
  | {
      readonly type: "PermissionRequested";
      /** この要求が応答・取消・切断で失効すると中断する。同じ RPC ID の再利用とは独立。 */
      readonly requestSignal: AbortSignal;
      readonly syntheticToolCallId?: true;
      readonly mcpServerConflict?: true;
      readonly invalidWrapperArguments?: true;
      readonly requestId: string;
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly title: string;
      readonly toolKind: AcpToolKind;
      readonly rawInput?: unknown;
      readonly mcpServer?: string;
      /** MCP の識別に使える明示名。表示タイトルや、入力と対応しないラッパー名は除く。 */
      readonly hasExplicitToolName?: boolean;
      readonly options: readonly AcpPermissionOption[];
      readonly invalidPermissionOptions?: true;
    }
  | {
      readonly type: "PermissionCancelled";
      readonly requestId: string;
      readonly sessionId: string;
      readonly reason: "agent_cancelled";
    }
  | {
      readonly type: "ElicitationRequested";
      readonly requestId: string;
      readonly sessionId: string;
      readonly promptGeneration: number;
      readonly toolCallId?: string;
      readonly toolName?: string;
      readonly mcpServer?: string;
      readonly message: string;
      readonly requestedSchema: ElicitationFormSchema;
      readonly hasSecretField: boolean;
      readonly hasFreeformField: boolean;
      readonly delivery: ElicitationDeliveryMode;
      readonly autoResolutionMs: number | null;
      readonly meta?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "ElicitationCancelled";
      readonly requestId: string;
      readonly sessionId: string;
      readonly reason: "agent_cancelled" | "turn_ended";
    }
  | {
      readonly type: "TurnEnded";
      readonly sessionId: string;
      readonly stopReason: AcpStopReason;
      readonly cancelSemantics: CancelSemantics;
      readonly rewound: boolean;
      readonly turnUsage?: readonly AcpTurnModelUsage[];
    }
  | {
      readonly type: "UsageUpdated";
      readonly sessionId: string;
      readonly used: number;
      readonly size: number;
      readonly cost?: AcpUsageCost;
    }
  | {
      readonly type: "QuotaStatusUpdated";
      readonly engine: EngineId;
      readonly pools: readonly EngineQuotaPool[];
    }
  | {
      readonly type: "PlanTierDetected";
      readonly engine: EngineId;
      readonly planLabel: string;
    }
  | {
      readonly type: "AvailableCommandsUpdated";
      readonly sessionId: string;
      readonly commands: readonly AcpAvailableCommand[];
    }
  | {
      readonly type: "ExtNotification";
      readonly engine: EngineId;
      readonly method: string;
      readonly params: unknown;
    };

export type PermissionResolution =
  | {
      readonly decision: "approve" | "approved";
      readonly optionId?: string;
      readonly always?: boolean;
    }
  | {
      readonly decision: "deny" | "denied";
      readonly hint?: string;
      readonly optionId?: string;
      readonly always?: boolean;
    }
  | { readonly decision: "cancel" | "cancelled" }
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

export type ElicitationResolution =
  | { readonly action: "accept"; readonly content: ElicitationResponseContent }
  | { readonly action: "decline" | "cancel" };

export interface AcpErrorDetails {
  readonly engine: EngineId;
  readonly message: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  readonly timedOut?: boolean;
  readonly cause?: unknown;
}

export abstract class AcpEngineError extends Error {
  public abstract readonly kind: EngineErrorKind;
  public readonly engine: EngineId;
  public readonly stderr: string;
  public readonly exitCode: number | null;
  public readonly signal: NodeJS.Signals | null;
  public readonly rpcCode?: number;
  public readonly rpcData?: unknown;
  public readonly timedOut: boolean;

  protected constructor(name: string, details: AcpErrorDetails) {
    super(details.message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = name;
    this.engine = details.engine;
    this.stderr = details.stderr ?? "";
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
    this.timedOut = details.timedOut === true;
    if (details.rpcCode !== undefined) {
      this.rpcCode = details.rpcCode;
    }
    if (details.rpcData !== undefined) {
      this.rpcData = details.rpcData;
    }
  }
}

export interface QuotaErrorDetails extends AcpErrorDetails {
  readonly limitKind?: EngineLimitKind;
  readonly providerResetsAt?: number | null;
}

export class QuotaExceededError extends AcpEngineError {
  public readonly kind = "QuotaExceededError" as const;
  public readonly limitKind: EngineLimitKind;
  public readonly providerResetsAt: number | null;

  public constructor(details: QuotaErrorDetails) {
    super("QuotaExceededError", details);
    this.limitKind = details.limitKind ?? "quota";
    this.providerResetsAt = details.providerResetsAt ?? null;
  }
}

export class AuthExpiredError extends AcpEngineError {
  public readonly kind = "AuthExpiredError" as const;

  public constructor(
    details: AcpErrorDetails,
    public readonly confirmedByRpc = false,
  ) {
    super("AuthExpiredError", details);
  }
}

export class ProcessCrashedError extends AcpEngineError {
  public readonly kind = "ProcessCrashedError" as const;

  public constructor(details: AcpErrorDetails) {
    super("ProcessCrashedError", details);
  }
}

export class TimeoutError extends AcpEngineError {
  public readonly kind = "TimeoutError" as const;

  public constructor(details: AcpErrorDetails) {
    super("TimeoutError", { ...details, timedOut: true });
  }
}

export class UnknownEngineError extends AcpEngineError {
  public readonly kind = "UnknownEngineError" as const;

  public constructor(details: AcpErrorDetails) {
    super("UnknownEngineError", details);
  }
}

/** ターン中に Claude の権限モードを戻せなかった。プロセスを再利用せず破棄する必要がある。 */
export class PermissionModeRecoveryError extends UnknownEngineError {}

export interface ClassifyAcpErrorInput {
  readonly engine: EngineId;
  readonly message?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  readonly crashed?: boolean;
  readonly timedOut?: boolean;
  readonly cause?: unknown;
}

const QUOTA_PATTERNS: readonly RegExp[] = [
  /\b429\b/i,
  /\brate[_\s-]?limit(?:ed|s)?\b/i,
  /\btoo many requests\b/i,
  /\bquota(?:\s+exceeded|\s+exhausted|\s+limit)?\b/i,
  /\binsufficient[_\s-]?quota\b/i,
  /\bcredit(?:s)?\s+(?:balance|exhausted|depleted|limit)\b/i,
  /\bno\s+(?:remaining\s+)?credits?\b/i,
  /\bout of credits\b/i,
  /\busage\s+limit\b/i,
  /\bplan\s+limit\b/i,
  /\bspending\s+limit\b/i,
  /\bcapacity\s+exceeded\b/i,
  /\boverloaded[_\s-]?error\b/i,
  /\bmodel\s+is\s+(?:currently\s+)?overloaded\b/i,
  /\bbilling\s+(?:hard\s+)?limit\b/i,
  // Antigravity / Google Gemini / gRPC quota & capacity errors
  /\bRESOURCE_EXHAUSTED\b/i,
  /\bRATE_LIMIT_EXCEEDED\b/i,
  /\bMODEL_CAPACITY_EXHAUSTED\b/i,
  /\brequests?\s+per\s+(?:minute|day|second|hour)\b/i,
  /\btokens?\s+per\s+(?:minute|day)\b/i,
  // Vendor-qualified quota / rate-limit errors (Antigravity / Gemini / xAI / Grok)
  /\b(?:gemini|google|cloud\s*code|antigravity|xai|grok)\b.*\b(?:quota|rate[_\s-]?limit|exhausted|capacity)\b/i,
];

const AUTH_PATTERNS: readonly RegExp[] = [
  /\b401\b/i,
  /\b403\b/i,
  /\bunauthorized\b/i,
  /\bunauthenticated\b/i,
  /\bauth(?:entication)?[_\s-]?(?:required|failed|expired|error)\b/i,
  /\binvalid[_\s-]?api[_\s-]?key\b/i,
  /\bapi[_\s-]?key\s+(?:is\s+)?(?:invalid|expired|missing|revoked)\b/i,
  /\b(?:access\s+|oauth\s+|refresh\s+)?token\s+(?:has\s+)?(?:expired|invalid|revoked)\b/i,
  /\btoken[_\s-]?expired\b/i,
  /\btoken\s+refresh\s+failed\b/i,
  /\bsession\s+expired\b/i,
  /\boauth\s+(?:expired|failed|invalid|revoked|error|refresh\s+failed)\b/i,
  /\boauth2?\s+(?:token|client|credentials?|flow|login)\s+(?:has\s+)?(?:expired|failed|invalid|revoked|missing|required)\b/i,
  /\binvalid_grant\b/i,
  /\b(?:not\s+logged\s+in|login\s+required|please\s+log\s*in|re-?authenticate)\b/i,
  /\bcredentials?\s+(?:are\s+)?(?:expired|invalid|missing|not\s+found)\b/i,
  // Antigravity (`agy`) / Google OAuth patterns
  /\bagy\s+(?:acp\s+)?--login\b/i,
  /\bgoogle\s+oauth\b.*\b(?:expired|invalid|revoked|failed|required|error)\b/i,
  /\b(?:missing|invalid|expired|unset)\s+(?:google\s+)?(?:oauth|auth)\s+(?:token|credentials?)\b/i,
  /\b(?:google|gemini|cloud\s*code|oauth|api)\b.*\bPERMISSION_DENIED\b/i,
  // Grok Build (`grok`) / xAI auth patterns
  /\bgrok\s+(?:agent\s+)?--reauth(?:enticate)?\b/i,
  /\.grok\/auth\.json\b/i,
  /\bXAI_API_KEY\b/i,
  /\bxai\b.*\b(?:auth|api[_\s-]?key|unauthorized|token|login)\b/i,
];

function isRpcAuthRequired(code: number, message: string, data: unknown): boolean {
  if (code === -32002) return false;
  if (code === 401) return true;
  if (
    isRecord(data) &&
    (data["kind"] === "AuthExpiredError" || data["name"] === "AuthExpiredError")
  )
    return true;
  return (
    (code === -32000 || code === 403) &&
    /^(?:auth(?:entication)?[ _-](?:required|expired)|unauthenticated|not logged in|login required|token expired|invalid_grant)\b/i.test(
      message.trim(),
    )
  );
}

const CRASH_PATTERNS: readonly RegExp[] = [
  /\bENOENT\b/,
  /\bEACCES\b/,
  /\bEPIPE\b/,
  /\bSIG(?:SEGV|ABRT|KILL|BUS|ILL|TERM)\b/,
  /\bspawn\b.*\bfailed\b/i,
  /\bexited\s+unexpectedly\b/i,
  /\bsegmentation\s+fault\b/i,
  /\bpanic\b/i,
];

const OVERLOADED_PATTERNS: readonly RegExp[] = [
  /\bcapacity\s+exceeded\b/i,
  /\boverloaded[_\s-]?error\b/i,
  /\bmodel\s+is\s+(?:currently\s+)?overloaded\b/i,
  /\bMODEL_CAPACITY_EXHAUSTED\b/i,
  /\b(?:gemini|google|cloud\s*code|antigravity|xai|grok)\b.*\bcapacity\b/i,
];

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\b429\b/i,
  /\brate[_\s-]?limit(?:ed|s)?\b/i,
  /\btoo many requests\b/i,
  /\bRATE_LIMIT_EXCEEDED\b/i,
  /\brequests?\s+per\s+(?:minute|day|second|hour)\b/i,
  /\btokens?\s+per\s+(?:minute|day)\b/i,
];

const HARD_QUOTA_PATTERNS: readonly RegExp[] = [
  /\bquota(?:\s+exceeded|\s+exhausted|\s+limit)?\b/i,
  /\binsufficient[_\s-]?quota\b/i,
  /\bcredit(?:s)?\s+(?:balance|exhausted|depleted|limit)\b/i,
  /\bno\s+(?:remaining\s+)?credits?\b/i,
  /\bout of credits\b/i,
  /\busage\s+limit\b/i,
  /\bplan\s+limit\b/i,
  /\bspending\s+limit\b/i,
  /\bbilling\s+(?:hard\s+)?limit\b/i,
];

const OVERLOADED_REGEX = new RegExp(
  OVERLOADED_PATTERNS.map((p) => `(?:${p.source})`).join("|"),
  "i",
);
const RATE_LIMIT_REGEX = new RegExp(
  RATE_LIMIT_PATTERNS.map((p) => `(?:${p.source})`).join("|"),
  "i",
);
const HARD_QUOTA_REGEX = new RegExp(
  HARD_QUOTA_PATTERNS.map((p) => `(?:${p.source})`).join("|"),
  "i",
);
const QUOTA_REGEX = new RegExp(QUOTA_PATTERNS.map((p) => `(?:${p.source})`).join("|"), "i");
const AUTH_REGEX = new RegExp(AUTH_PATTERNS.map((p) => `(?:${p.source})`).join("|"), "i");
const CRASH_SENSITIVE_REGEX = new RegExp(
  CRASH_PATTERNS.filter((p) => !p.ignoreCase)
    .map((p) => `(?:${p.source})`)
    .join("|"),
);
const CRASH_INSENSITIVE_REGEX = new RegExp(
  CRASH_PATTERNS.filter((p) => p.ignoreCase)
    .map((p) => `(?:${p.source})`)
    .join("|"),
  "i",
);

function serializeRpcData(rpcData: unknown): string {
  if (rpcData === undefined || rpcData === null) {
    return "";
  }
  if (typeof rpcData === "string") {
    return rpcData;
  }
  try {
    return JSON.stringify(rpcData);
  } catch {
    return "";
  }
}

const JSON_RPC_QUOTA_EXCEEDED = -32003;

function extractProviderResetsAt(rpcData: unknown): number | null {
  if (!isRecord(rpcData)) {
    return null;
  }
  const direct = parseTimestampMs(rpcData["resetsAt"] ?? rpcData["resets_at"]);
  if (direct !== null) {
    return direct;
  }
  const rateLimit = isRecord(rpcData["rateLimit"]) ? rpcData["rateLimit"] : null;
  if (rateLimit) {
    const nested = parseTimestampMs(rateLimit["resetsAt"] ?? rateLimit["resets_at"]);
    if (nested !== null) {
      return nested;
    }
  }
  const meter = isRecord(rpcData["meter"]) ? rpcData["meter"] : null;
  if (meter) {
    return parseTimestampMs(meter["resetsAt"] ?? meter["resets_at"]);
  }
  return null;
}

function classifyQuotaLimitKind(rpcCode: number | undefined, combined: string): EngineLimitKind {
  if (rpcCode === JSON_RPC_QUOTA_EXCEEDED) {
    return "quota";
  }
  if (/\bMODEL_CAPACITY_EXHAUSTED\b/i.test(combined)) {
    return "overloaded";
  }
  if (/\bRATE_LIMIT_EXCEEDED\b/i.test(combined)) {
    return "rate_limit";
  }
  if (OVERLOADED_REGEX.test(combined) && !HARD_QUOTA_REGEX.test(combined)) {
    return "overloaded";
  }
  if (HARD_QUOTA_REGEX.test(combined)) {
    return "quota";
  }
  if (rpcCode === 429 || RATE_LIMIT_REGEX.test(combined)) {
    return "rate_limit";
  }
  return "quota";
}

function isSensitiveStartupLine(line: string): boolean {
  return (
    /\b(?:authorization|x-api-key|cookie|(?:\w+[_-])?(?:password|key|token|secret))["']?\s*[:=]|\bbearer\s+/i.test(
      line,
    ) || /\b[A-Z_][A-Z0-9_]*=|[?&][\w.-]+=/.test(line)
  );
}

// 起動時の stderr には環境変数や認証情報が混在する。診断には固定の文字列だけを返す。
function startupDiagnostic(stderr: string): { message: string; limitKind?: EngineLimitKind } {
  if (/mise\s+ERROR\s+unknown command:\s*acp\b/i.test(stderr))
    return { message: "mise ERROR unknown command: acp" };
  if (/permission denied|\bEACCES\b/i.test(stderr)) return { message: "Permission denied" };
  if (/no such file or directory|command not found|\bENOENT\b/i.test(stderr))
    return { message: "Executable or dependency not found" };
  if (/exec format error|bad cpu type/i.test(stderr)) return { message: "Incompatible executable" };
  if (/unknown (?:command|option|flag)|unrecognized (?:command|option|argument)/i.test(stderr))
    return { message: "Unsupported CLI command or option" };
  if (/\b(?:spawn|exec(?:vp|ve)?)\b.*\b(?:failed|error)\b|\bfailed to (?:spawn|exec)/i.test(stderr))
    return { message: "CLI execution failed" };

  // ヘッダーや環境変数の値に含まれる 401 / 429 などを CLI の診断と混同しない。
  const lines = stderr
    .split(/[\r\n]/)
    // 「Invalid API key: 値」の詳細だけを捨て、ヘッダーや変数名の接頭辞は検査に残す。
    .map((line) => line.replace(/\binvalid\s+api\s+key\b.*/i, "Invalid API key"))
    .filter((line) => !isSensitiveStartupLine(line));
  if (lines.some((line) => QUOTA_REGEX.test(line))) {
    const limitKind = classifyQuotaLimitKind(undefined, lines.join("\n"));
    const messages = {
      quota: "Quota exceeded",
      rate_limit: "Rate limit exceeded",
      overloaded: "Model is overloaded",
    };
    return { message: messages[limitKind], limitKind };
  }
  if (
    lines.some(
      (line) => AUTH_REGEX.test(line) || /\b(?:please sign in|not authenticated)\b/i.test(line),
    )
  )
    return { message: "Authentication required" };
  return { message: "" };
}

export function classifyAcpError(input: ClassifyAcpErrorInput): AcpEngineError {
  const stderr = input.stderr ?? "";
  const rpcDataText = serializeRpcData(input.rpcData);
  const msg = input.message ?? "";
  let combined = msg;
  if (stderr.length > 0) {
    combined = combined.length > 0 ? `${combined}\n${stderr}` : stderr;
  }
  if (rpcDataText.length > 0) {
    combined = combined.length > 0 ? `${combined}\n${rpcDataText}` : rpcDataText;
  }
  const fallbackMessage =
    input.message ??
    (stderr.trim().length > 0
      ? stderr.trim().slice(0, 300)
      : `ACP engine "${input.engine}" failed`);

  const details: AcpErrorDetails = {
    engine: input.engine,
    message: fallbackMessage,
    stderr,
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.rpcCode !== undefined ? { rpcCode: input.rpcCode } : {}),
    ...(input.rpcData !== undefined ? { rpcData: input.rpcData } : {}),
    ...(input.cause !== undefined ? { cause: input.cause } : {}),
  };

  if (input.timedOut === true) {
    return new TimeoutError(details);
  }

  if (
    input.rpcCode === JSON_RPC_QUOTA_EXCEEDED ||
    input.rpcCode === 429 ||
    (combined.length > 0 && QUOTA_REGEX.test(combined))
  ) {
    return new QuotaExceededError({
      ...details,
      limitKind: classifyQuotaLimitKind(input.rpcCode, combined),
      providerResetsAt: extractProviderResetsAt(input.rpcData),
    });
  }

  if (
    input.rpcCode === 401 ||
    input.rpcCode === 403 ||
    (combined.length > 0 && AUTH_REGEX.test(combined))
  ) {
    return new AuthExpiredError(details);
  }

  const hasNonZeroExit =
    input.exitCode !== undefined && input.exitCode !== null && input.exitCode !== 0;
  const hasSignal = input.signal !== undefined && input.signal !== null;
  if (
    input.crashed === true ||
    hasNonZeroExit ||
    hasSignal ||
    (combined.length > 0 &&
      (CRASH_SENSITIVE_REGEX.test(combined) || CRASH_INSENSITIVE_REGEX.test(combined)))
  ) {
    return new ProcessCrashedError(details);
  }

  return new UnknownEngineError(details);
}

export interface AcpSessionClientOptions {
  readonly engine: EngineId;
  readonly cwd: string;
  readonly spec?: EngineSpawnSpec;
  readonly spawnOptions?: EngineSpawnOptions;
  readonly spawnStagger?: EngineSpawnStagger;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawner?: AcpProcessSpawner;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly clientCapabilities?: Record<string, unknown>;
  readonly diagnosticCapacity?: number;
  readonly defaultRequestTimeoutMs?: number;
  readonly maxStdoutLineLength?: number;
  /** 権限・質問・ツールの到達を、能力未広告などで拒否する前にも通知する。 */
  readonly onInteractionAttempt?: () => void;
  readonly antigravityBuiltin?: {
    readonly tools: ReadonlySet<string>;
  };
  readonly allowsMcpInput?: (input: unknown, kind: AcpToolKind, name: string) => boolean;
  readonly autoAllowMcpServers?: readonly string[];
  readonly onRpcAuthRequired?: () => void;
  readonly onEvent?: (event: AcpSessionEvent) => void;
  readonly onError?: (error: AcpEngineError) => void;
}

export interface InitializeOptions {
  readonly protocolVersion?: number;
  readonly clientCapabilities?: Record<string, unknown>;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly timeoutMs?: number;
}

export interface InitializeSessionResult {
  readonly caps: EngineCaps;
  readonly rawResult: Record<string, unknown>;
}

export interface NewSessionParams {
  readonly cwd?: string;
  readonly mcpServers?: readonly McpServerStdioConfig[];
  readonly additionalDirectories?: readonly string[];
  readonly systemPrompt?: AcpSystemPrompt;
  /**
   * Optional role contract / prompt appendix injected via `_meta.antigravity.systemPrompt.append`
   * ONLY when `caps.systemPrompt === "append"` (Antigravity `agy`).
   * Never sent via Claude's `systemPrompt.override`.
   */
  readonly systemPromptAppend?: string | null;
  readonly _meta?: Record<string, unknown>;
  readonly timeoutMs?: number;
}

export interface NewSessionResult {
  readonly sessionId: string;
  readonly modes?: unknown;
  readonly configOptions?: unknown;
  readonly rawResult: Record<string, unknown>;
}

export interface LoadSessionParams {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly mcpServers?: readonly McpServerStdioConfig[];
  readonly additionalDirectories?: readonly string[];
  readonly systemPrompt?: AcpSystemPrompt;
  /**
   * Optional role contract / prompt appendix injected via `_meta.antigravity.systemPrompt.append`
   * ONLY when `caps.systemPrompt === "append"` (Antigravity `agy`).
   * Never sent via Claude's `systemPrompt.override`.
   */
  readonly systemPromptAppend?: string | null;
  readonly _meta?: Record<string, unknown>;
  /**
   * Suppress replayed `session/update` notifications emitted by the agent while
   * `session/load` is in flight. Defaults to `true`.
   */
  readonly suppressReplay?: boolean;
  readonly timeoutMs?: number;
}

export interface LoadSessionResult {
  readonly sessionId: string;
  readonly returnedSessionId: string | null;
  readonly replayedUpdateCount: number;
  readonly modes?: unknown;
  readonly configOptions?: unknown;
  readonly rawResult: Record<string, unknown>;
}

export interface PromptParams {
  readonly sessionId?: string;
  readonly prompt: string | readonly AcpContentBlock[];
  readonly _meta?: Record<string, unknown>;
  readonly timeoutMs?: number;
}

export interface PromptResult {
  readonly sessionId: string;
  readonly stopReason: AcpStopReason;
  readonly cancelSemantics: CancelSemantics;
  readonly rewound: boolean;
  /** `session/prompt` を送る前に中断されたときだけ false。エージェントは内容を受け取っていない。 */
  readonly promptSent: boolean;
  readonly rawResult: Record<string, unknown>;
}

export interface CancelSessionResult {
  readonly sessionId: string | undefined;
  readonly sent: boolean;
  readonly cancelledPermissionCount: number;
  readonly cancelledElicitationCount?: number;
  readonly cancelSemantics: CancelSemantics;
  readonly rewindsHistory: boolean;
}

export interface SetModelEffortParams {
  readonly sessionId?: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly timeoutMs?: number;
}

export interface RuntimeConfigSwitchResult {
  readonly applied: boolean;
  readonly requiresRespawn: boolean;
  readonly appliedModel?: boolean;
  readonly appliedEffort?: boolean;
  readonly methodUsed?: "session/set_config_option" | "session/set_model";
  readonly unsupportedReason?: string;
}

export interface AcpExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: AcpEngineError;
}

interface PendingRpcRequest {
  lastActivityMs?: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: AcpEngineError) => void;
  readonly timeoutMs?: number;
  readonly resetOnActivity?: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
  readonly onTimeout?: () => void;
  readonly onSettled?: () => void;
}

interface PendingPermissionEntry {
  readonly lifetime: AbortController;
  readonly requestId: string;
  readonly jsonRpcId: string | number;
  readonly jsonRpcKey: string;
  readonly sessionId: string;
  readonly options: readonly AcpPermissionOption[];
  readonly duplicateOptionIds: boolean;
  state: "pending" | "claimed";
  deferredCancel: boolean;
}

interface PendingElicitationEntry {
  readonly requestId: string;
  readonly jsonRpcId: string | number;
  readonly jsonRpcKey: string;
  readonly sessionId: string;
  readonly promptGeneration: number;
  readonly delivery: ElicitationDeliveryMode;
  state: "pending" | "claimed";
  deferredCancel: boolean;
  deferredCancelOrigin: "agent_cancelled" | "client_cancelled" | "turn_ended" | null;
  turnClosed: boolean;
}

function toJsonRpcIdKey(id: string | number): string {
  return typeof id === "number" ? `n:${String(id)}` : `s:${id}`;
}

function hasFormElicitationCap(capabilities: unknown): boolean {
  if (!isRecord(capabilities)) {
    return false;
  }
  const elicitation = capabilities["elicitation"];
  if (!isRecord(elicitation)) {
    return false;
  }
  return isRecord(elicitation["form"]);
}

interface ToolCallMetadata {
  readonly mcpServerConflict?: true;
  readonly invalidWrapperArguments?: true;
  readonly observedServer?: string;
  readonly toolName: string;
  readonly hasExplicitName: boolean;
  readonly title: string;
  readonly toolKind: AcpToolKind;
  readonly mcpServer?: string;
  readonly rawInput?: unknown;
}

function toolMetadataKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, toolCallId]);
}

function argumentRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
}

// 入力を含まない差分通知や承認要求で、先行通知の入力を消さない。
function effectiveToolInput(
  incoming: unknown,
  previous: ToolCallMetadata | undefined,
  name: string,
): unknown {
  const cached = previous?.rawInput;
  if (cached === undefined) return incoming;
  if (
    incoming == null ||
    (typeof incoming === "string" && !incoming.trim()) ||
    (Array.isArray(incoming) && incoming.length === 0) ||
    (isRecord(incoming) && Object.keys(incoming).length === 0)
  )
    return cached;
  if (
    previous?.toolName === name &&
    isRecord(incoming) &&
    isRecord(cached) &&
    isStructuredMcpTool(name)
  ) {
    const merged = { ...cached, ...incoming };
    for (const key of ["Arguments", "arguments"]) {
      if (!Object.hasOwn(cached, key) || !Object.hasOwn(incoming, key)) continue;
      const wrapper = MCP_WRAPPER_TOOL_NAMES.has(name);
      const prior = wrapper ? argumentRecord(cached[key]) : cached[key];
      const delta = wrapper ? argumentRecord(incoming[key]) : incoming[key];
      if (isRecord(prior) && isRecord(delta)) merged[key] = { ...prior, ...delta };
      else if (wrapper && (delta || prior)) merged[key] = delta ?? prior;
    }
    return merged;
  }
  return incoming;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelId(value: unknown): string | null {
  const id = typeof value === "string" ? value.trim() : "";
  return id && !/^(none|null)$/i.test(id) ? id : null;
}

function firstModel(options: unknown): string | null {
  if (!Array.isArray(options)) return null;
  for (const item of options) {
    const option = asRecord(item);
    if (Array.isArray(option["options"])) {
      const nested = firstModel(option["options"]);
      if (nested) return nested;
      continue;
    }
    const id =
      modelId(item) ??
      modelId(option["value"]) ??
      modelId(option["modelId"]) ??
      modelId(option["id"]);
    if (id) return id;
  }
  return null;
}

function turnUsageFrom(raw: Record<string, unknown>): readonly AcpTurnModelUsage[] {
  if (!raw["_meta"] && !raw["usageMetadata"] && !raw["usage"] && !raw["tokenUsage"]) return [];
  const native = extractTurnUsageMeta(raw);
  if (native.length) return native;
  for (const source of [raw, asRecord(raw["_meta"])]) {
    for (const key of ["usageMetadata", "usage", "tokenUsage"]) {
      const usage = source[key];
      if (!isRecord(usage)) continue;
      const count = (field: string) => {
        const n = usage[field];
        return typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
      };
      const input = count("promptTokenCount");
      const output = count("candidatesTokenCount") + count("thoughtsTokenCount");
      const cached = count("cachedContentTokenCount");
      // Gemini のキャッシュ分は入力に含まれるため、合計には加算しない。
      const total = count("totalTokenCount") || input + output;
      if (total || cached)
        return [
          {
            model: null,
            inputTokens: input,
            outputTokens: output,
            cachedTokens: cached,
            totalTokens: total,
          },
        ];
      const rows = extractTurnUsageMeta({ _meta: { quota: { token_count: usage } } });
      if (rows.length) return rows;
    }
  }
  return [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : (EMPTY_RECORD as Record<string, unknown>);
}

function hasSkillMeta(value: unknown, depth = 0): boolean {
  if (depth > 5 || !isRecord(value)) {
    return false;
  }
  if (value["kind"] === "skill") {
    return true;
  }
  if (typeof value["skillPath"] === "string" && value["skillPath"].trim().length > 0) {
    return true;
  }
  for (const nested of Object.values(value)) {
    if (isRecord(nested) && hasSkillMeta(nested, depth + 1)) {
      return true;
    }
  }
  return false;
}

function clampUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text;
  }
  let end = maxUnits;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function normalizeMcpServers(servers: readonly McpServerStdioConfig[] | undefined): Array<{
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly McpServerEnvVar[];
}> {
  if (!servers || servers.length === 0) {
    return [];
  }
  return servers.map((server) => {
    let envList: readonly McpServerEnvVar[];
    if (Array.isArray(server.env)) {
      envList = server.env;
    } else if (isRecord(server.env)) {
      envList = Object.entries(server.env).map(([name, value]) => ({
        name,
        value: String(value),
      }));
    } else {
      envList = [];
    }
    return {
      name: server.name,
      command: server.command,
      args: [...(server.args ?? [])],
      env: envList,
    };
  });
}

function extractTextFromContent(content: unknown): string | undefined {
  if (isRecord(content)) {
    if (content["type"] === "text" && typeof content["text"] === "string") {
      return content["text"];
    }
    if (typeof content["text"] === "string") {
      return content["text"];
    }
    return undefined;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
        parts.push(block["text"]);
      }
    }
    return parts.length > 0 ? parts.join("") : undefined;
  }
  return undefined;
}

function isTerminalToolStatus(status: unknown): status is AcpTerminalToolCallStatus {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function parsePermissionOptions(raw: unknown) {
  const options: AcpPermissionOption[] = [];
  const seen = new Set<string>();
  let duplicateOptionIds = false;
  let invalidPermissionOptions = false;
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!isRecord(item) || typeof item["optionId"] !== "string") {
      invalidPermissionOptions = true;
      continue;
    }
    const optionId = item["optionId"];
    // 空 ID を除外する前に、許可と拒否を区別できない重複を検出する。
    if (seen.has(optionId)) duplicateOptionIds = true;
    seen.add(optionId);
    if (!optionId) {
      invalidPermissionOptions = true;
      continue;
    }
    // 旧クライアント向けの kind 補完を、明示的な「今回だけ」とは扱わない。
    if (typeof item["kind"] !== "string") invalidPermissionOptions = true;
    const name = typeof item["name"] === "string" ? item["name"] : optionId;
    const kind = typeof item["kind"] === "string" ? item["kind"] : "allow_once";
    options.push({ optionId, name, kind });
  }
  return {
    options,
    duplicateOptionIds,
    invalidPermissionOptions: invalidPermissionOptions || duplicateOptionIds,
  };
}

function selectOptionForDecision(
  options: readonly AcpPermissionOption[],
  decision: "approve" | "deny",
  always: boolean,
  explicitOptionId?: string,
): string | undefined {
  if (explicitOptionId) {
    return explicitOptionId;
  }
  if (decision === "approve") {
    const primaryKind = always ? "allow_always" : "allow_once";
    const secondaryKind = always ? "allow_once" : "allow_always";
    return (
      options.find((o) => o.kind === primaryKind)?.optionId ??
      options.find((o) => o.kind === secondaryKind)?.optionId ??
      options[0]?.optionId ??
      primaryKind
    );
  }
  const primaryKind = always ? "reject_always" : "reject_once";
  const secondaryKind = always ? "reject_once" : "reject_always";
  return (
    options.find((o) => o.kind === primaryKind)?.optionId ??
    options.find((o) => o.kind === secondaryKind)?.optionId
  );
}

const MCP_WRAPPER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "call_mcp_tool",
  "list_resources",
  "read_resource",
]);
const MCP_DOUBLE_UNDERSCORE_RE = /^mcp__([A-Za-z0-9_.-]+?)__([A-Za-z0-9_.-]+)$/;
const MCP_TOOL_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Matches an explicit MCP tool name against `<server>` using strict identifier characters
 * so display titles or shell strings like `mcp__anyprojects__x; rm -rf ~` are rejected.
 */
export function matchesMcpServerToolPrefix(toolName: string, server: string): boolean {
  for (const prefix of [`mcp__${server}__`, `${server}/`, `${server}:`]) {
    if (toolName.startsWith(prefix)) {
      return MCP_TOOL_SEGMENT_RE.test(toolName.slice(prefix.length));
    }
  }
  return false;
}

export function isStructuredMcpTool(name: string): boolean {
  return (
    MCP_WRAPPER_TOOL_NAMES.has(name) ||
    matchesMcpServerToolPrefix(name, "anyprojects") ||
    name.startsWith("mcp_anyprojects_")
  );
}

/**
 * Extracts the target MCP server name from ACP metadata, known MCP wrapper tools
 * (e.g. Antigravity's lazy-loaded `call_mcp_tool` with `rawInput.ServerName`), or
 * strict `mcp__<server>__<tool>` naming. Arbitrary host tools such as `run_command` are
 * ignored when reading `rawInput`, and `title`-fallback tool names (`hasExplicitToolName: false`)
 * never infer an MCP server from `toolName` or `rawInput`.
 */
export function extractMcpServerName(params: {
  readonly toolName: string;
  readonly rawInput?: unknown;
  readonly toolCallMeta?: Record<string, unknown>;
  readonly paramsMeta?: Record<string, unknown>;
  readonly hasExplicitToolName?: boolean;
}): string | undefined {
  return inspectMcpServers(params).mcpServer;
}

function inspectMcpServers(
  params: Parameters<typeof extractMcpServerName>[0],
  previous?: ToolCallMetadata,
  antigravity = false,
) {
  const servers = new Set<string>();
  // 不正な引数の履歴は入力本体と分け、後続の検査対象パスを消さない。
  let invalidWrapperArguments = previous?.invalidWrapperArguments === true;
  for (const meta of [params.toolCallMeta, params.paramsMeta]) {
    for (const key of ["mcpServer", "serverName"]) {
      const value = readNonEmptyString(meta?.[key]);
      if (value) servers.add(value);
    }
  }
  if (params.hasExplicitToolName !== false) {
    if (MCP_WRAPPER_TOOL_NAMES.has(params.toolName)) {
      const input = asRecord(params.rawInput);
      invalidWrapperArguments ||= ["Arguments", "arguments"].some(
        (key) => Object.hasOwn(input, key) && !argumentRecord(input[key]),
      );
      for (const key of ["ServerName", "serverName", "server_name"]) {
        const value = readNonEmptyString(input[key]);
        if (value) servers.add(value);
      }
    }
    const prefix = MCP_DOUBLE_UNDERSCORE_RE.exec(params.toolName)?.[1];
    if (prefix) servers.add(prefix);
  }
  const current = servers.values().next().value;
  // 同じ呼び出しの観測値は矛盾検出にだけ使い、別名の許可根拠にはしない。
  if (previous?.observedServer) servers.add(previous.observedServer);
  // 単一アンダースコア表記は矛盾検出にのみ使い、許可にはカタログ照合を必須とする。
  const expectedServer =
    params.hasExplicitToolName === false
      ? undefined
      : antigravity && params.toolName.startsWith("mcp_anyprojects_")
        ? "anyprojects"
        : /^([A-Za-z0-9_.-]+)[/:][A-Za-z0-9_.-]+$/.exec(params.toolName)?.[1];
  const conflict =
    previous?.mcpServerConflict ||
    servers.size > 1 ||
    (expectedServer !== undefined && servers.size > 0 && !servers.has(expectedServer));
  const observedServer = current ?? previous?.observedServer ?? expectedServer;
  return {
    mcpServer: conflict ? undefined : current,
    evidence: {
      ...(invalidWrapperArguments ? { invalidWrapperArguments: true as const } : {}),
      ...(observedServer ? { observedServer } : {}),
      ...(conflict ? { mcpServerConflict: true as const } : {}),
    },
  };
}

function matchesAutoAllowMcpServer(
  autoAllowServers: readonly string[],
  toolName: string,
  resolvedServer: string | undefined,
  hasExplicitToolName: boolean,
): boolean {
  if (autoAllowServers.length === 0) {
    return false;
  }
  for (const server of autoAllowServers) {
    if (resolvedServer === server) {
      return true;
    }
    if (
      resolvedServer === undefined &&
      hasExplicitToolName &&
      matchesMcpServerToolPrefix(toolName, server)
    ) {
      return true;
    }
  }
  return false;
}

function defaultProcessSpawner(
  spec: EngineSpawnSpec,
  env: NodeJS.ProcessEnv,
  cwd: string,
): ChildProcess {
  return spawn(spec.command, [...spec.args], {
    windowsHide: true,
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** エージェントが報告した設定。`notifiedAt` は最後に通知を受けた時点の `settingsSequence`。 */
interface SessionSettingsState {
  configOptions: readonly Record<string, unknown>[];
  configNotifiedAt: number;
  /** Claude の権限モード。未報告または変更の要求中は undefined。 */
  mode: string | undefined;
  modeNotifiedAt: number;
  modeSync: Promise<void> | undefined;
  /** `session/new` または `session/load` の応答で、このクライアントが開いたと確定した。 */
  opened: boolean;
  /** `cancel` のたびに増やし、モードの同期を待つプロンプトに中断を伝える。 */
  cancelGeneration: number;
}

interface ActivePrompt {
  readonly sessionId: string;
  unsafeModeError: PermissionModeRecoveryError | undefined;
}

export class AcpSessionClient {
  public readonly engine: EngineId;
  public readonly cwd: string;
  public readonly spec: EngineSpawnSpec;

  private readonly env: NodeJS.ProcessEnv;
  private readonly spawner: AcpProcessSpawner;
  private readonly spawnStagger: EngineSpawnStagger | undefined;
  private readonly clientInfo: { readonly name: string; readonly version: string };
  private readonly clientCapabilities: Record<string, unknown>;
  private readonly defaultRequestTimeoutMs: number;
  private readonly maxStdoutLineLength: number;
  private readonly onInteractionAttempt: (() => void) | undefined;
  private readonly allowsMcpInput: NonNullable<AcpSessionClientOptions["allowsMcpInput"]>;
  private readonly antigravityBuiltin: AcpSessionClientOptions["antigravityBuiltin"];
  private readonly autoAllowMcpServers: readonly string[];
  private readonly diagnostics: DiagnosticRingBuffer;

  private readonly onRpcAuthRequired: (() => void) | undefined;
  private readonly eventListeners = new Set<(event: AcpSessionEvent) => void>();
  private singleEventListener: ((event: AcpSessionEvent) => void) | null = null;
  private readonly errorListeners = new Set<(error: AcpEngineError) => void>();
  private readonly exitListeners = new Set<(info: AcpExitInfo) => void>();

  private readonly pendingRequests = new Map<number, PendingRpcRequest>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly pendingPermissionByRpcKey = new Map<string, string>();
  private readonly pendingElicitations = new Map<string, PendingElicitationEntry>();
  private readonly pendingElicitationByRpcKey = new Map<string, string>();
  private readonly toolMetadata = new Map<string, ToolCallMetadata>();

  private child: ChildProcess | undefined;
  private detachStdout: (() => void) | undefined;
  private nextRequestId = 1;
  private nextPromptGeneration = 0;
  private currentPromptGeneration = 0;
  private initializedClientCapabilities: Record<string, unknown> = {};
  private caps: EngineCaps | undefined;
  private sessionId: string | undefined;
  private readonly promptUsage = new Map<
    string,
    { generation: number; rows: readonly AcpTurnModelUsage[] }
  >();
  private sessionModels: unknown;
  private sessionConfigOptions: readonly Record<string, unknown>[] = [];
  private sessionAvailableCommands: readonly AcpAvailableCommand[] = [];
  private cachedModelConfigOption: Record<string, unknown> | undefined;
  private cachedEffortConfigOption: Record<string, unknown> | undefined;
  private stderrChunks: string[] = [];
  private stderrChunkHead = 0;
  private stderrTotalChars = 0;
  private stderrCache: string | null = "";
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private processExited = false;
  private processClosed = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private suppressingReplay = false;
  private suppressedReplayCount = 0;
  /** `session/prompt` の送信から、完了後の権限モードの確認が終わるまでのターン。 */
  private readonly activePrompts = new Set<ActivePrompt>();
  private supportsInitialConfigOptions = false;
  /** `session/new` の応答前に届く通知も失わないよう、セッション ID ごとに持つ。 */
  private readonly sessionSettings = new Map<string, SessionSettingsState>();
  private settingsSequence = 0;
  /** 応答を待っている `session/new` と `session/load` の数。 */
  private startingSessions = 0;
  private lostUnsafeModeWhileStarting = false;

  public constructor(options: AcpSessionClientOptions) {
    this.engine = options.engine;
    this.cwd = options.cwd;
    const searchEnv = {
      PATH: options.env?.PATH ?? options.env?.Path ?? process.env.PATH ?? process.env.Path ?? "",
    };
    this.spec = options.spec
      ? resolveEngineSpawnSpec(options.spec, searchEnv)
      : buildEngineSpawnSpec(options.engine, options.spawnOptions, searchEnv);
    this.env = { ...process.env, ...options.env, ...this.spec.env };
    this.onRpcAuthRequired = options.onRpcAuthRequired;
    this.spawner = options.spawner ?? defaultProcessSpawner;
    this.spawnStagger = options.spawnStagger;
    this.clientInfo = options.clientInfo ?? { name: "anyprojects", version: "0.4.0" };
    this.clientCapabilities = options.clientCapabilities ?? {};
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxStdoutLineLength = options.maxStdoutLineLength ?? DEFAULT_MAX_NDJSON_LINE_LENGTH;
    this.onInteractionAttempt = options.onInteractionAttempt;
    this.allowsMcpInput = options.allowsMcpInput ?? (() => true);
    this.antigravityBuiltin = options.antigravityBuiltin;
    this.autoAllowMcpServers = options.autoAllowMcpServers ?? ["anyprojects"];
    this.diagnostics = new DiagnosticRingBuffer(options.diagnosticCapacity ?? 64);

    if (options.onEvent) {
      this.eventListeners.add(options.onEvent);
      this.singleEventListener = options.onEvent;
    }
    if (options.onError) {
      this.errorListeners.add(options.onError);
    }
  }

  public onEvent(listener: (event: AcpSessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    this.syncSingleEventListener();
    return () => {
      this.eventListeners.delete(listener);
      this.syncSingleEventListener();
    };
  }

  private syncSingleEventListener(): void {
    if (this.eventListeners.size === 1) {
      this.singleEventListener = this.eventListeners.values().next().value ?? null;
    } else {
      this.singleEventListener = null;
    }
  }

  public onError(listener: (error: AcpEngineError) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  public onExit(listener: (info: AcpExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  public getCaps(): EngineCaps | undefined {
    return this.caps;
  }

  public getCancelSemantics(): CancelSemantics {
    if (this.caps) {
      return this.caps.cancelSemantics;
    }
    return this.engine === "grok" ? "rewind" : "keep";
  }

  public getModelSwitchMode(): ModelSwitchMode {
    if (this.caps) {
      return this.caps.modelSwitch;
    }
    return this.engine === "grok" ? "spawn-arg" : "runtime";
  }

  public getSessionId(): string | undefined {
    return this.sessionId;
  }

  public getPid(): number | undefined {
    return this.child?.pid;
  }

  public getChildProcess(): ChildProcess | undefined {
    return this.child;
  }

  public getDiagnostics(): readonly string[] {
    return this.diagnostics.entries();
  }

  public getStderr(): string {
    if (this.stderrCache !== null) {
      return this.stderrCache;
    }
    const active =
      this.stderrChunkHead > 0 ? this.stderrChunks.slice(this.stderrChunkHead) : this.stderrChunks;
    let joined = active.length === 1 ? (active[0] ?? "") : active.join("");
    if (joined.length > MAX_STDERR_CHARS) {
      joined = joined.slice(joined.length - MAX_STDERR_CHARS);
    }
    this.stderrChunks = joined.length > 0 ? [joined] : [];
    this.stderrChunkHead = 0;
    this.stderrTotalChars = joined.length;
    this.stderrCache = joined;
    return joined;
  }

  public getPendingPermissionIds(): readonly string[] {
    return [...this.pendingPermissions.keys()];
  }

  public getPendingElicitationIds(): readonly string[] {
    return [...this.pendingElicitations.keys()];
  }

  public isClosed(): boolean {
    return this.closing || this.processClosed;
  }

  public start(): void {
    if (this.child) {
      return;
    }
    if (this.closing) {
      throw new ProcessCrashedError({
        engine: this.engine,
        message: "Cannot start ACP session client after close",
      });
    }

    const child = this.spawner(this.spec, this.env, this.cwd);
    if (!child.stdin || !child.stdout) {
      throw new ProcessCrashedError({
        engine: this.engine,
        message: "Spawned ACP subprocess must expose piped stdin and stdout",
      });
    }

    this.child = child;

    child.stdin.on("error", (err) => {
      // Ignore EPIPE when the subprocess exits abruptly; process close will reject pending calls.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED") {
        return;
      }
      this.appendStderr(`stdin error: ${err.message}\n`);
    });

    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.appendStderr(chunk);
      });
    }

    this.detachStdout = attachNdjsonLineSplitter(
      child.stdout,
      (line) => {
        this.handleStdoutLine(line);
      },
      {
        maxLineLength: this.maxStdoutLineLength,
        onOversizedLine: (observedLength) => {
          this.handleOversizedStdoutLine(observedLength);
        },
      },
    );

    child.on("error", (err: NodeJS.ErrnoException) => {
      // Node の spawn エラーには実行パスや spawnargs が含まれ得る。
      const code =
        err.code &&
        ["ENOENT", "EACCES", "EPERM", "ENOEXEC", "E2BIG", "EMFILE", "ENOMEM"].includes(err.code)
          ? err.code
          : "unknown";
      this.handleProcessFailure(
        new ProcessCrashedError({
          engine: this.engine,
          message: `ACP spawn failed (${this.engine}, ${code})`,
        }),
      );
    });

    child.on("exit", (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      this.processExited = true;
    });

    child.on("close", (code, signal) => {
      if (this.exitCode === null && code !== null) {
        this.exitCode = code;
      }
      if (this.exitSignal === null && signal !== null) {
        this.exitSignal = signal;
      }
      this.processExited = true;
      this.handleProcessClosed();
    });
  }

  public async initialize(options?: InitializeOptions): Promise<InitializeSessionResult> {
    if (!this.child && this.spawnStagger) {
      await this.spawnStagger.waitTurn(this.engine);
    }
    this.start();
    const effectiveCapabilities = options?.clientCapabilities ?? this.clientCapabilities;
    this.initializedClientCapabilities = isRecord(effectiveCapabilities)
      ? effectiveCapabilities
      : {};
    const raw = await this.sendRequest(
      "initialize",
      {
        protocolVersion: options?.protocolVersion ?? 1,
        clientCapabilities: this.initializedClientCapabilities,
        clientInfo: options?.clientInfo ?? this.clientInfo,
      },
      {
        timeoutMs: options?.timeoutMs ?? this.defaultRequestTimeoutMs,
      },
    );
    const rawResult = asRecord(raw);
    const caps = deriveEngineCaps(this.engine, rawResult);
    this.caps = caps;
    this.supportsInitialConfigOptions = isRecord(
      asRecord(asRecord(rawResult["agentCapabilities"])["sessionCapabilities"])["options"],
    );
    return { caps, rawResult };
  }

  // ログアウト専用の新規プロセスで、セッションを作らずに実行する。
  public async initializeAndLogout(): Promise<void> {
    const { rawResult } = await this.initialize();
    const auth = asRecord(asRecord(rawResult.agentCapabilities).auth);
    if (!isRecord(auth.logout)) throw new Error("ACP logout unavailable");
    await this.sendRequest("logout", {}, { timeoutMs: this.defaultRequestTimeoutMs });
  }

  public async newSession(params: NewSessionParams = {}): Promise<NewSessionResult> {
    this.start();
    const payload: Record<string, unknown> = {
      cwd: params.cwd ?? this.cwd,
      mcpServers: normalizeMcpServers(params.mcpServers),
    };
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      payload["additionalDirectories"] = [...params.additionalDirectories];
    }
    const mergedMeta = this.buildSessionMeta(params);
    if (mergedMeta) {
      payload["_meta"] = mergedMeta;
    }
    this.preparePermissionMode(payload);

    this.toolMetadata.clear();
    this.sessionAvailableCommands = [];
    this.applyConfigOptions([]);

    const { sessionId, rawResult } = await this.whileStartingSession(async () => {
      const requestedAt = this.settingsSequence;
      const raw = await this.sendRequest("session/new", payload, {
        timeoutMs: params.timeoutMs ?? this.defaultRequestTimeoutMs,
      });
      const rawResult = asRecord(raw);
      const sessionId = typeof rawResult["sessionId"] === "string" ? rawResult["sessionId"] : "";
      if (!sessionId) {
        throw new UnknownEngineError({
          engine: this.engine,
          message: "ACP session/new response did not include a valid sessionId",
          stderr: this.getStderr(),
        });
      }
      this.adoptSession(sessionId, rawResult, requestedAt);
      return { sessionId, rawResult };
    });
    const tierLabel = extractAntigravityTierLabel(rawResult);
    if (tierLabel) {
      this.emitEvent({ type: "PlanTierDetected", engine: this.engine, planLabel: tierLabel });
    }
    await this.ensurePermissionMode(sessionId, params.timeoutMs);

    return {
      sessionId,
      ...(rawResult["modes"] !== undefined ? { modes: rawResult["modes"] } : {}),
      ...(rawResult["configOptions"] !== undefined
        ? { configOptions: rawResult["configOptions"] }
        : {}),
      rawResult,
    };
  }

  public async loadSession(params: LoadSessionParams): Promise<LoadSessionResult> {
    this.start();
    const suppressReplay = params.suppressReplay ?? true;
    const payload: Record<string, unknown> = {
      sessionId: params.sessionId,
      cwd: params.cwd ?? this.cwd,
      mcpServers: normalizeMcpServers(params.mcpServers),
    };
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      payload["additionalDirectories"] = [...params.additionalDirectories];
    }
    const mergedMeta = this.buildSessionMeta(params);
    if (mergedMeta) {
      payload["_meta"] = mergedMeta;
    }
    this.preparePermissionMode(payload);

    this.suppressingReplay = suppressReplay;
    this.suppressedReplayCount = 0;
    this.toolMetadata.clear();
    this.sessionAvailableCommands = [];
    this.applyConfigOptions([]);

    try {
      const { effectiveSessionId, returnedSessionId, rawResult } = await this.whileStartingSession(
        async () => {
          const requestedAt = this.settingsSequence;
          const raw = await this.sendRequest("session/load", payload, {
            timeoutMs: params.timeoutMs ?? this.defaultRequestTimeoutMs,
            // Disable replay suppression synchronously the moment the session/load response
            // line is processed so any live session/update lines in the same stdout chunk are
            // never accidentally suppressed.
            onSettled: () => {
              this.suppressingReplay = false;
            },
          });
          const rawResult = asRecord(raw);
          const returnedSessionId =
            typeof rawResult["sessionId"] === "string" && rawResult["sessionId"].trim().length > 0
              ? rawResult["sessionId"].trim()
              : null;
          const effectiveSessionId = returnedSessionId ?? params.sessionId;
          this.adoptSession(effectiveSessionId, rawResult, requestedAt);
          return { effectiveSessionId, returnedSessionId, rawResult };
        },
      );
      await this.ensurePermissionMode(effectiveSessionId, params.timeoutMs);
      return {
        sessionId: effectiveSessionId,
        returnedSessionId,
        replayedUpdateCount: this.suppressedReplayCount,
        ...(rawResult["modes"] !== undefined ? { modes: rawResult["modes"] } : {}),
        ...(rawResult["configOptions"] !== undefined
          ? { configOptions: rawResult["configOptions"] }
          : {}),
        rawResult,
      };
    } finally {
      this.suppressingReplay = false;
    }
  }

  public async setConfigOption(
    configId: string,
    value: string | boolean,
    options?: {
      readonly sessionId?: string;
      readonly timeoutMs?: number;
    },
  ): Promise<RuntimeConfigSwitchResult> {
    if (this.getModelSwitchMode() === "spawn-arg" && MODEL_OR_EFFORT_CONFIG_IDS.has(configId)) {
      return {
        applied: false,
        requiresRespawn: true,
        unsupportedReason: `Engine "${this.engine}" requires respawn with CLI spawn arguments to update "${configId}"`,
      };
    }

    const targetSessionId = options?.sessionId ?? this.sessionId;
    if (!targetSessionId) {
      throw new UnknownEngineError({
        engine: this.engine,
        message: "Cannot send session/set_config_option before creating or loading a session",
        stderr: this.getStderr(),
      });
    }

    const payload: Record<string, unknown> = {
      sessionId: targetSessionId,
      configId,
      value,
      ...(typeof value === "boolean" ? { type: "boolean" } : {}),
    };

    const requestedAt = this.settingsSequence;
    try {
      const raw = await this.sendRequest("session/set_config_option", payload, {
        timeoutMs: options?.timeoutMs ?? this.defaultRequestTimeoutMs,
      });
      this.captureSettingResponse(targetSessionId, raw, requestedAt);
      return {
        applied: true,
        requiresRespawn: false,
        methodUsed: "session/set_config_option",
      };
    } catch (err) {
      if (err instanceof AcpEngineError && err.rpcCode === JSON_RPC_METHOD_NOT_FOUND) {
        return {
          applied: false,
          requiresRespawn: true,
          unsupportedReason: err.message,
        };
      }
      throw err;
    }
  }

  public resolveFallbackModelIfUnselected(): string | null {
    if (this.engine !== "antigravity") return null;
    const option = this.cachedModelConfigOption;
    const models = asRecord(this.sessionModels);
    if (modelId(option?.["currentValue"]) || modelId(models["currentModelId"])) return null;
    return (
      modelId(option?.["defaultValue"]) ??
      modelId(models["defaultModelId"]) ??
      firstModel(option?.["options"]) ??
      firstModel(models["availableModels"])
    );
  }

  public async setModel(
    model: string,
    options?: {
      readonly sessionId?: string;
      readonly timeoutMs?: number;
    },
  ): Promise<RuntimeConfigSwitchResult> {
    const trimmedModel = model.trim();
    if (!trimmedModel) {
      return {
        applied: true,
        requiresRespawn: false,
      };
    }

    if (this.getModelSwitchMode() === "spawn-arg") {
      return {
        applied: false,
        requiresRespawn: true,
        appliedModel: false,
        unsupportedReason: `Engine "${this.engine}" requires respawn with CLI spawn arguments to switch model`,
      };
    }

    const targetSessionId = options?.sessionId ?? this.sessionId;
    if (!targetSessionId) {
      throw new UnknownEngineError({
        engine: this.engine,
        message: "Cannot switch model before creating or loading a session",
        stderr: this.getStderr(),
      });
    }

    const timeoutMs = options?.timeoutMs ?? this.defaultRequestTimeoutMs;
    const modelConfigId =
      this.resolveConfigOptionId("model", MODEL_CONFIG_CANDIDATE_IDS) ?? "model";
    const recordModel = (raw: unknown, requestedAt: number) => {
      const state = this.settingsFor(targetSessionId);
      const isCurrent = targetSessionId === this.sessionId;
      const isStale = state.configNotifiedAt > requestedAt;
      if (!isStale && !Array.isArray(asRecord(raw)["configOptions"])) {
        state.configOptions = state.configOptions.map((option) =>
          option["id"] === modelConfigId ? { ...option, currentValue: trimmedModel } : option,
        );
        if (isCurrent) this.applyConfigOptions(state.configOptions);
      }
      // 新しい通知がモデルを含まなければ、この応答がモデルの最新の値になる。
      if (isCurrent && !(isStale && this.cachedModelConfigOption)) {
        this.sessionModels = { ...asRecord(this.sessionModels), currentModelId: trimmedModel };
      }
      this.captureSettingResponse(targetSessionId, raw, requestedAt);
    };

    let requestedAt = this.settingsSequence;
    try {
      const raw = await this.sendRequest(
        "session/set_config_option",
        {
          sessionId: targetSessionId,
          configId: modelConfigId,
          value: trimmedModel,
        },
        { timeoutMs },
      );
      recordModel(raw, requestedAt);
      return {
        applied: true,
        requiresRespawn: false,
        appliedModel: true,
        methodUsed: "session/set_config_option",
      };
    } catch (err) {
      if (
        !(err instanceof AcpEngineError) ||
        (err.rpcCode !== JSON_RPC_METHOD_NOT_FOUND && err.rpcCode !== JSON_RPC_INVALID_PARAMS)
      ) {
        throw err;
      }
    }

    // Fallback to ACP `session/set_model` for adapters that expose the dedicated method.
    requestedAt = this.settingsSequence;
    try {
      const raw = await this.sendRequest(
        "session/set_model",
        {
          sessionId: targetSessionId,
          modelId: trimmedModel,
        },
        { timeoutMs },
      );
      recordModel(raw, requestedAt);
      return {
        applied: true,
        requiresRespawn: false,
        appliedModel: true,
        methodUsed: "session/set_model",
      };
    } catch (err) {
      if (err instanceof AcpEngineError && err.rpcCode === JSON_RPC_METHOD_NOT_FOUND) {
        return {
          applied: false,
          requiresRespawn: true,
          appliedModel: false,
          unsupportedReason: err.message,
        };
      }
      throw err;
    }
  }

  public async setModelAndEffort(params: SetModelEffortParams): Promise<RuntimeConfigSwitchResult> {
    const model =
      typeof params.model === "string" && params.model.trim().length > 0
        ? params.model.trim()
        : undefined;
    const effort =
      typeof params.effort === "string" && params.effort.trim().length > 0
        ? params.effort.trim()
        : undefined;

    if (!model && !effort) {
      return {
        applied: true,
        requiresRespawn: false,
      };
    }

    if (this.getModelSwitchMode() === "spawn-arg") {
      return {
        applied: false,
        requiresRespawn: true,
        ...(model ? { appliedModel: false } : {}),
        ...(effort ? { appliedEffort: false } : {}),
        unsupportedReason: `Engine "${this.engine}" requires respawn with CLI spawn arguments to switch model or effort`,
      };
    }

    const requestOptions = {
      ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    };

    let appliedModel: boolean | undefined;
    let methodUsed: "session/set_config_option" | "session/set_model" | undefined;

    if (model) {
      const modelRes = await this.setModel(model, requestOptions);
      appliedModel = modelRes.applied;
      if (modelRes.methodUsed) {
        methodUsed = modelRes.methodUsed;
      }
      if (!modelRes.applied) {
        return {
          applied: false,
          requiresRespawn: modelRes.requiresRespawn,
          appliedModel: false,
          ...(effort ? { appliedEffort: false } : {}),
          ...(modelRes.unsupportedReason !== undefined
            ? { unsupportedReason: modelRes.unsupportedReason }
            : {}),
        };
      }
    }

    if (!effort) {
      return {
        applied: true,
        requiresRespawn: false,
        ...(appliedModel !== undefined ? { appliedModel } : {}),
        ...(methodUsed !== undefined ? { methodUsed } : {}),
      };
    }

    const effortRes = await this.applyEffortRuntime(effort, requestOptions);
    return {
      applied: effortRes.applied,
      requiresRespawn: effortRes.requiresRespawn,
      ...(appliedModel !== undefined ? { appliedModel } : {}),
      appliedEffort: effortRes.applied,
      ...(effortRes.methodUsed !== undefined
        ? { methodUsed: effortRes.methodUsed }
        : methodUsed !== undefined
          ? { methodUsed }
          : {}),
      ...(effortRes.unsupportedReason !== undefined
        ? { unsupportedReason: effortRes.unsupportedReason }
        : {}),
    };
  }

  public async prompt(params: PromptParams): Promise<PromptResult> {
    const targetSessionId = params.sessionId ?? this.sessionId;
    if (!targetSessionId) {
      throw new UnknownEngineError({
        engine: this.engine,
        message: "Cannot send session/prompt before creating or loading a session",
        stderr: this.getStderr(),
      });
    }

    const settings = this.sessionSettings.get(targetSessionId);
    const cancelGeneration = settings?.cancelGeneration;
    for (
      let modeSync = this.ensurePermissionMode(targetSessionId);
      modeSync;
      modeSync = this.ensurePermissionMode(targetSessionId)
    ) {
      await modeSync;
      // モードの同期中に中断された場合は、プロンプトを送らずに終える。
      if (cancelGeneration !== settings?.cancelGeneration) {
        const cancelSemantics = this.getCancelSemantics();
        const rewound = cancelSemantics === "rewind";
        this.emitEvent({
          type: "TurnEnded",
          sessionId: targetSessionId,
          stopReason: "cancelled",
          cancelSemantics,
          rewound,
        });
        return {
          sessionId: targetSessionId,
          stopReason: "cancelled",
          cancelSemantics,
          rewound,
          promptSent: false,
          rawResult: {},
        };
      }
    }

    const promptBlocks: readonly AcpContentBlock[] =
      typeof params.prompt === "string" ? [{ type: "text", text: params.prompt }] : params.prompt;

    const payload: Record<string, unknown> = {
      sessionId: targetSessionId,
      prompt: promptBlocks,
    };
    if (params._meta) {
      payload["_meta"] = params._meta;
    }

    this.nextPromptGeneration += 1;
    const promptGeneration = this.nextPromptGeneration;
    this.currentPromptGeneration = promptGeneration;
    this.promptUsage.set(targetSessionId, { generation: promptGeneration, rows: [] });
    const activePrompt: ActivePrompt = { sessionId: targetSessionId, unsafeModeError: undefined };
    this.activePrompts.add(activePrompt);
    try {
      const raw = await this.sendRequest("session/prompt", payload, {
        sessionId: targetSessionId,
        resetOnActivity: true,
        // Synchronously close all pending elicitations belonging to this prompt generation the
        // moment the `session/prompt` response line arrives (before checkpointing or resolving)
        // so late async replies can never spawn an unmanaged turn when the engine becomes idle.
        onSettled: () => {
          this.closePendingElicitationsForPrompt(promptGeneration);
        },
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      }).catch(async (error: unknown) => {
        // 停止するプロセスには危険なモードが残らないため、元のエラーをそのまま伝える。
        if (!this.isClosed()) await this.assertPromptEndedInSafeMode(activePrompt);
        throw error;
      });
      await this.assertPromptEndedInSafeMode(activePrompt);
      const rawResult = asRecord(raw);
      const stopReason: AcpStopReason =
        typeof rawResult["stopReason"] === "string" ? rawResult["stopReason"] : "end_turn";
      const resultMeta = asRecord(rawResult["_meta"]);
      const cancelSemantics: CancelSemantics =
        resultMeta["cancelRewind"] === true ? "rewind" : this.getCancelSemantics();
      const rewound = stopReason === "cancelled" && cancelSemantics === "rewind";
      // 通知と応答は同じターンの累積値。応答を優先して一度だけ記録する。
      const resultUsage = turnUsageFrom(rawResult);
      const pending = this.promptUsage.get(targetSessionId);
      const turnUsage = resultUsage.length
        ? resultUsage
        : pending?.generation === promptGeneration
          ? pending.rows
          : [];

      this.emitEvent({
        type: "TurnEnded",
        sessionId: targetSessionId,
        stopReason,
        cancelSemantics,
        rewound,
        ...(turnUsage.length > 0 ? { turnUsage } : {}),
      });

      return {
        sessionId: targetSessionId,
        stopReason,
        cancelSemantics,
        rewound,
        promptSent: true,
        rawResult,
      };
    } finally {
      this.closePendingElicitationsForPrompt(promptGeneration);
      if (this.promptUsage.get(targetSessionId)?.generation === promptGeneration)
        this.promptUsage.delete(targetSessionId);
      this.activePrompts.delete(activePrompt);
    }
  }

  /**
   * Queries connection-wide account quota pools via ACP `quota/status` when advertised.
   * Returns `null` if the agent does not support `quota/status` or the connection is closed.
   */
  public async requestQuotaStatus(timeoutMs = 5_000): Promise<readonly EngineQuotaPool[] | null> {
    if (!this.caps?.supportsQuotaStatus || !this.child || this.processClosed) {
      return null;
    }
    try {
      const raw = await this.sendRequest("quota/status", {}, { timeoutMs });
      return parseAcpQuotaPools(raw);
    } catch {
      return null;
    }
  }

  public async cancel(sessionId?: string): Promise<CancelSessionResult> {
    const targetSessionId = sessionId ?? this.sessionId;
    const cancelSemantics = this.getCancelSemantics();
    const settings = targetSessionId ? this.sessionSettings.get(targetSessionId) : undefined;
    if (settings) settings.cancelGeneration += 1;
    // Always reply cancelled to pending permission & elicitation requests first so
    // the agent never deadlocks waiting for user input while handling cancel.
    const cancelledPermissionCount = this.cancelPendingPermissions(targetSessionId);
    const cancelledElicitationCount = this.cancelPendingElicitations(targetSessionId);

    if (!targetSessionId || !this.child || this.processClosed) {
      return {
        sessionId: targetSessionId,
        sent: false,
        cancelledPermissionCount,
        cancelledElicitationCount,
        cancelSemantics,
        rewindsHistory: cancelSemantics === "rewind",
      };
    }

    const sent = this.writeJson({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: targetSessionId },
    });

    return {
      sessionId: targetSessionId,
      sent,
      cancelledPermissionCount,
      cancelledElicitationCount,
      cancelSemantics,
      rewindsHistory: cancelSemantics === "rewind",
    };
  }

  public claimPendingPermission(requestId: string): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (entry?.state !== "pending" || entry.deferredCancel) {
      return false;
    }
    entry.state = "claimed";
    return true;
  }

  public releaseClaimedPermission(requestId: string): void {
    const entry = this.pendingPermissions.get(requestId);
    if (entry?.state !== "claimed") {
      return;
    }
    if (entry.deferredCancel) {
      this.deletePendingPermissionEntry(entry);
      this.writeJson({
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        error: {
          code: JSON_RPC_REQUEST_CANCELLED,
          message: "Request cancelled",
        },
      });
      this.syncActivityTimers(entry.sessionId);
      this.emitEvent({
        type: "PermissionCancelled",
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        reason: "agent_cancelled",
      });
      return;
    }
    entry.state = "pending";
  }

  private deletePendingPermissionEntry(entry: PendingPermissionEntry): void {
    this.pendingPermissions.delete(entry.requestId);
    if (this.pendingPermissionByRpcKey.get(entry.jsonRpcKey) === entry.requestId) {
      this.pendingPermissionByRpcKey.delete(entry.jsonRpcKey);
    }
    entry.lifetime.abort();
  }

  public resolvePermission(requestId: string, resolution: PermissionResolution): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry) {
      return false;
    }
    this.deletePendingPermissionEntry(entry);
    if (entry.deferredCancel) {
      this.writeJson({
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        error: {
          code: JSON_RPC_REQUEST_CANCELLED,
          message: "Request cancelled",
        },
      });
      this.syncActivityTimers(entry.sessionId);
      return false;
    }

    let outcome:
      | { readonly outcome: "cancelled" }
      | { readonly outcome: "selected"; readonly optionId: string };

    // 同じ ID が許可と拒否を兼ねる場合、明示選択を含めて選択結果を返せない。
    if (entry.duplicateOptionIds) {
      outcome = { outcome: "cancelled" };
    } else if ("outcome" in resolution) {
      if (resolution.outcome === "cancelled") {
        outcome = { outcome: "cancelled" };
      } else {
        outcome = { outcome: "selected", optionId: resolution.optionId };
      }
    } else {
      switch (resolution.decision) {
        case "cancel":
        case "cancelled":
          outcome = { outcome: "cancelled" };
          break;
        case "approve":
        case "approved": {
          const chosenOptionId = selectOptionForDecision(
            entry.options,
            "approve",
            resolution.always === true,
            resolution.optionId,
          );
          outcome = chosenOptionId
            ? { outcome: "selected", optionId: chosenOptionId }
            : { outcome: "cancelled" };
          break;
        }
        case "deny":
        case "denied": {
          const chosenOptionId = selectOptionForDecision(
            entry.options,
            "deny",
            resolution.always === true,
            resolution.optionId,
          );
          outcome = chosenOptionId
            ? { outcome: "selected", optionId: chosenOptionId }
            : { outcome: "cancelled" };
          break;
        }
      }
    }

    const wrote = this.writeJson({
      jsonrpc: "2.0",
      id: entry.jsonRpcId,
      result: {
        outcome,
        ...("hint" in resolution && resolution.hint
          ? { _meta: { "anyprojects.dev/hint": resolution.hint } }
          : {}),
      },
    });
    this.syncActivityTimers(entry.sessionId);
    return wrote;
  }

  public cancelPendingPermissions(sessionId?: string): number {
    let cancelled = 0;
    for (const [, entry] of [...this.pendingPermissions.entries()]) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) {
        continue;
      }
      this.deletePendingPermissionEntry(entry);
      this.writeJson({
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        result: { outcome: { outcome: "cancelled" } },
      });
      cancelled += 1;
    }
    if (cancelled > 0) {
      this.syncActivityTimers(sessionId);
    }
    return cancelled;
  }

  private deletePendingElicitationEntry(entry: PendingElicitationEntry): void {
    this.pendingElicitations.delete(entry.requestId);
    if (this.pendingElicitationByRpcKey.get(entry.jsonRpcKey) === entry.requestId) {
      this.pendingElicitationByRpcKey.delete(entry.jsonRpcKey);
    }
  }

  public claimPendingElicitation(requestId: string): boolean {
    const entry = this.pendingElicitations.get(requestId);
    if (entry?.state !== "pending" || entry.deferredCancel || entry.turnClosed) {
      return false;
    }
    entry.state = "claimed";
    return true;
  }

  public releaseClaimedElicitation(requestId: string): void {
    const entry = this.pendingElicitations.get(requestId);
    if (entry?.state !== "claimed") {
      return;
    }
    if (entry.deferredCancel || entry.turnClosed) {
      this.deletePendingElicitationEntry(entry);
      const origin = entry.deferredCancelOrigin;
      if (origin === "agent_cancelled") {
        this.writeJson({
          jsonrpc: "2.0",
          id: entry.jsonRpcId,
          error: {
            code: JSON_RPC_REQUEST_CANCELLED,
            message: "Request cancelled",
          },
        });
      } else {
        this.writeJson({
          jsonrpc: "2.0",
          id: entry.jsonRpcId,
          result: { action: "cancel" },
        });
      }
      this.syncActivityTimers(entry.sessionId);
      if (origin === "agent_cancelled" || origin === "turn_ended") {
        this.emitEvent({
          type: "ElicitationCancelled",
          requestId: entry.requestId,
          sessionId: entry.sessionId,
          reason: origin,
        });
      }
      return;
    }
    entry.state = "pending";
  }

  public resolveElicitation(
    requestId: string,
    resolution: ElicitationResolution,
    onFlushed?: (ok: boolean) => void,
  ): boolean {
    const entry = this.pendingElicitations.get(requestId);
    if (!entry) {
      onFlushed?.(false);
      return false;
    }
    this.deletePendingElicitationEntry(entry);

    if (entry.deferredCancel || entry.turnClosed) {
      if (entry.deferredCancelOrigin === "agent_cancelled") {
        this.writeJson({
          jsonrpc: "2.0",
          id: entry.jsonRpcId,
          error: {
            code: JSON_RPC_REQUEST_CANCELLED,
            message: "Request cancelled",
          },
        });
      } else {
        this.writeJson({
          jsonrpc: "2.0",
          id: entry.jsonRpcId,
          result: { action: "cancel" },
        });
      }
      this.syncActivityTimers(entry.sessionId);
      onFlushed?.(false);
      return false;
    }

    const resultPayload =
      resolution.action === "accept"
        ? { action: "accept", content: resolution.content }
        : { action: resolution.action };

    const wrote = this.writeJson(
      {
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        result: resultPayload,
      },
      onFlushed,
    );
    this.syncActivityTimers(entry.sessionId);
    return wrote;
  }

  public rejectElicitation(
    requestId: string,
    error: { readonly code: number; readonly message: string },
  ): boolean {
    const entry = this.pendingElicitations.get(requestId);
    if (!entry) {
      return false;
    }
    this.deletePendingElicitationEntry(entry);
    const wrote = this.writeJson({
      jsonrpc: "2.0",
      id: entry.jsonRpcId,
      error: {
        code: error.code,
        message: error.message,
      },
    });
    this.syncActivityTimers(entry.sessionId);
    return wrote;
  }

  public cancelPendingElicitations(sessionId?: string): number {
    let cancelled = 0;
    for (const [, entry] of [...this.pendingElicitations.entries()]) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) {
        continue;
      }
      if (entry.state === "claimed") {
        entry.deferredCancel = true;
        entry.deferredCancelOrigin ??= "client_cancelled";
        continue;
      }
      this.deletePendingElicitationEntry(entry);
      this.writeJson({
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        result: { action: "cancel" },
      });
      cancelled += 1;
    }
    if (cancelled > 0) {
      this.syncActivityTimers(sessionId);
    }
    return cancelled;
  }

  private closePendingElicitationsForPrompt(promptGeneration: number): void {
    let closedCount = 0;
    let affectedSessionId: string | undefined;
    for (const [, entry] of [...this.pendingElicitations.entries()]) {
      if (entry.promptGeneration !== promptGeneration) {
        continue;
      }
      affectedSessionId ??= entry.sessionId;
      if (entry.state === "claimed") {
        entry.turnClosed = true;
        entry.deferredCancel = true;
        entry.deferredCancelOrigin ??= "turn_ended";
        continue;
      }
      this.deletePendingElicitationEntry(entry);
      this.writeJson({
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        result: { action: "cancel" },
      });
      closedCount += 1;
      this.emitEvent({
        type: "ElicitationCancelled",
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        reason: "turn_ended",
      });
    }
    if (closedCount > 0) {
      this.syncActivityTimers(affectedSessionId);
    }
  }

  public async shutdown(options?: {
    readonly timeoutMs?: number;
    readonly escalateSigkill?: boolean;
  }): Promise<void> {
    return this.close(options);
  }

  public async close(options?: {
    readonly timeoutMs?: number;
    readonly escalateSigkill?: boolean;
  }): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closing = true;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    const escalateSigkill = options?.escalateSigkill ?? true;

    // 1. Reply cancelled to every pending permission and elicitation so the agent cannot hang.
    this.cancelPendingPermissions();
    for (const [, entry] of [...this.pendingElicitations.entries()]) {
      this.deletePendingElicitationEntry(entry);
      this.writeJson({
        jsonrpc: "2.0",
        id: entry.jsonRpcId,
        result: { action: "cancel" },
      });
    }

    // 2. If a turn is active, notify session/cancel before terminating.
    if (this.sessionId && this.activePrompts.size > 0 && this.child && !this.processClosed) {
      this.writeJson({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.sessionId },
      });
    }

    // 3. Reject any remaining pending RPC requests cleanly.
    const closeErr = new ProcessCrashedError({
      engine: this.engine,
      message: "ACP session client closed",
      stderr: this.getStderr(),
    });
    this.rejectAllPendingRequests(closeErr);

    const child = this.child;
    if (!child || this.processClosed) {
      this.detachStdout?.();
      this.detachStdout = undefined;
      this.processClosed = true;
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    this.closePromise = new Promise<void>((resolveClose) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        this.detachStdout?.();
        this.detachStdout = undefined;
        resolveClose();
      };

      const sendSigterm = (): void => {
        if (settled || this.processExited || child.killed) {
          return;
        }
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      };

      // Give the subprocess a brief window to read flushed cancel/permission replies
      // and exit cleanly on stdin EOF before escalating to SIGTERM -> SIGKILL.
      const termDelayMs = Math.min(150, Math.floor(timeoutMs / 4));
      const termTimer = setTimeout(sendSigterm, termDelayMs);
      termTimer.unref();

      const killTimer = setTimeout(() => {
        const isAlive =
          !this.processExited &&
          (child.exitCode === null || child.exitCode === undefined) &&
          (child.signalCode === null || child.signalCode === undefined);
        if (escalateSigkill && isAlive) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already gone.
          }
        }
        finish();
      }, timeoutMs);
      killTimer.unref();

      child.once("close", finish);

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        } else {
          sendSigterm();
        }
      } catch {
        sendSigterm();
      }
    });

    return this.closePromise;
  }

  private hasPendingUserInteractionForSession(sessionId?: string): boolean {
    if (sessionId === undefined) {
      if (this.pendingPermissions.size > 0) {
        return true;
      }
      for (const entry of this.pendingElicitations.values()) {
        if (entry.delivery === "sync") {
          return true;
        }
      }
      return false;
    }
    for (const entry of this.pendingPermissions.values()) {
      if (entry.sessionId === sessionId || entry.sessionId === "") {
        return true;
      }
    }
    for (const entry of this.pendingElicitations.values()) {
      if (entry.delivery === "sync" && (entry.sessionId === sessionId || entry.sessionId === "")) {
        return true;
      }
    }
    return false;
  }

  private armRequestTimer(pending: PendingRpcRequest): void {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    if (pending.timeoutMs === undefined || pending.timeoutMs <= 0 || !pending.onTimeout) {
      return;
    }
    if (pending.resetOnActivity && this.hasPendingUserInteractionForSession(pending.sessionId)) {
      return;
    }
    pending.lastActivityMs = Date.now();
    pending.timer = setTimeout(pending.onTimeout, pending.timeoutMs);
  }

  public recordExternalActivity(sessionId?: string): void {
    this.syncActivityTimers(sessionId);
  }

  private syncActivityTimers(sessionId?: string): void {
    for (const pending of this.pendingRequests.values()) {
      if (!pending.resetOnActivity) {
        continue;
      }
      if (
        sessionId !== undefined &&
        sessionId !== "" &&
        pending.sessionId !== undefined &&
        pending.sessionId !== sessionId
      ) {
        continue;
      }
      this.armRequestTimer(pending);
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    options?: {
      readonly timeoutMs?: number;
      readonly sessionId?: string;
      readonly resetOnActivity?: boolean;
      readonly onSettled?: () => void;
    },
  ): Promise<unknown> {
    if (!this.child || this.closing || this.processClosed) {
      return Promise.reject(
        classifyAcpError({
          engine: this.engine,
          message: `Cannot send "${method}": ACP subprocess is not running`,
          stderr: this.getStderr(),
          exitCode: this.exitCode,
          signal: this.exitSignal,
          crashed: true,
        }),
      );
    }

    const id = this.nextRequestId;
    this.nextRequestId += 1;

    return new Promise<unknown>((resolve, reject) => {
      const startedMs = Date.now();
      const timeoutMs = options?.timeoutMs;
      const onTimeout =
        timeoutMs !== undefined && timeoutMs > 0
          ? () => {
              const entry = this.pendingRequests.get(id);
              if (!entry) {
                return;
              }
              this.pendingRequests.delete(id);
              entry.onSettled?.();
              const now = Date.now();
              const reason = options?.resetOnActivity
                ? `No response from ${this.engine} for ${timeoutMs / 1000} seconds.`
                : `ACP request "${method}" to ${this.engine} timed out after ${timeoutMs / 1000} seconds.`;
              reject(
                classifyAcpError({
                  engine: this.engine,
                  message: `${reason} elapsedSinceLastActivityMs=${now - (entry.lastActivityMs ?? startedMs)} totalElapsedMs=${now - startedMs}`,
                  stderr: this.getStderr(),
                  timedOut: true,
                }),
              );
            }
          : undefined;

      const pending: PendingRpcRequest = {
        method,
        resolve,
        reject,
        ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(options?.resetOnActivity === true ? { resetOnActivity: true } : {}),
        ...(onTimeout !== undefined ? { onTimeout } : {}),
        ...(options?.onSettled !== undefined ? { onSettled: options.onSettled } : {}),
      };
      this.pendingRequests.set(id, pending);
      this.armRequestTimer(pending);

      const wrote = this.writeJson({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });

      if (!wrote) {
        this.pendingRequests.delete(id);
        if (pending.timer) {
          clearTimeout(pending.timer);
          pending.timer = undefined;
        }
        options?.onSettled?.();
        reject(
          classifyAcpError({
            engine: this.engine,
            message: `Failed to write ACP request "${method}" to subprocess stdin`,
            stderr: this.getStderr(),
            exitCode: this.exitCode,
            signal: this.exitSignal,
            crashed: true,
          }),
        );
      }
    });
  }

  private writeJson(
    payload: Record<string, unknown> | object,
    onFlushed?: (ok: boolean) => void,
  ): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      onFlushed?.(false);
      return false;
    }
    try {
      const line = `${JSON.stringify(payload)}\n`;
      if (onFlushed) {
        stdin.write(line, (err) => {
          onFlushed(!err);
        });
      } else {
        stdin.write(line);
      }
      return true;
    } catch {
      onFlushed?.(false);
      return false;
    }
  }

  private appendStderr(chunk: string): void {
    const chunkLen = chunk.length;
    if (chunkLen === 0) {
      return;
    }
    this.stderrCache = null;
    if (chunkLen >= MAX_STDERR_CHARS) {
      this.stderrChunks = [chunk.slice(chunkLen - MAX_STDERR_CHARS)];
      this.stderrChunkHead = 0;
      this.stderrTotalChars = MAX_STDERR_CHARS;
      return;
    }
    this.stderrChunks.push(chunk);
    this.stderrTotalChars += chunkLen;
    while (this.stderrChunkHead < this.stderrChunks.length) {
      const oldest = this.stderrChunks[this.stderrChunkHead];
      if (oldest === undefined || this.stderrTotalChars - oldest.length < MAX_STDERR_CHARS) {
        break;
      }
      this.stderrTotalChars -= oldest.length;
      this.stderrChunkHead += 1;
    }
    if (this.stderrChunkHead >= 64 && this.stderrChunkHead * 2 >= this.stderrChunks.length) {
      this.stderrChunks = this.stderrChunks.slice(this.stderrChunkHead);
      this.stderrChunkHead = 0;
    }
  }

  private rememberToolMetadata(
    sessionId: string,
    toolCallId: string,
    metadata: ToolCallMetadata,
  ): void {
    const key = toolMetadataKey(sessionId, toolCallId);
    if (!this.toolMetadata.has(key) && this.toolMetadata.size >= MAX_TOOL_METADATA_ENTRIES) {
      const oldestKey = this.toolMetadata.keys().next();
      if (!oldestKey.done) {
        this.toolMetadata.delete(oldestKey.value);
      }
    }
    this.toolMetadata.set(key, metadata);
  }

  private handleStdoutLine(line: string): void {
    const classified = classifyAcpStdoutLine(this.engine, line);
    switch (classified.kind) {
      case "empty":
        return;
      case "non_json":
        this.diagnostics.push(classified.rawLine);
        return;
      case "ext_notification":
        this.syncActivityTimers();
        this.emitEvent({
          type: "ExtNotification",
          engine: classified.notification.engine,
          method: classified.notification.method,
          params: classified.notification.params,
        });
        return;
      case "ext_request":
        this.syncActivityTimers();
        this.writeJson(classified.reply);
        return;
      case "acp_message":
        this.handleAcpMessage(classified.message);
        return;
    }
  }

  private handleAcpMessage(msg: Record<string, unknown>): void {
    const rawId = msg["id"];
    const hasId = rawId !== undefined && Object.hasOwn(msg, "id");

    // Hot path: Agent-initiated JSON-RPC Notification (method, no id — e.g. streaming session/update)
    if (!hasId) {
      if (msg["method"] === "session/update") {
        const updateParams = asRecord(msg["params"]);
        const updateSessionId =
          typeof updateParams["sessionId"] === "string" ? updateParams["sessionId"] : undefined;
        this.syncActivityTimers(updateSessionId);
        this.handleSessionUpdate(msg["params"]);
      } else if (msg["method"] === "quota/status_update") {
        this.syncActivityTimers();
        const pools = parseAcpQuotaPools(msg["params"]);
        this.emitEvent({ type: "QuotaStatusUpdated", engine: this.engine, pools });
      } else if (msg["method"] === "$/cancel_request") {
        this.handleCancelRequestNotification(msg["params"]);
      }
      return;
    }

    const method = typeof msg["method"] === "string" ? msg["method"] : undefined;

    // 1. JSON-RPC Response to a client-initiated request
    if (!method) {
      if (typeof rawId !== "number") {
        return;
      }
      const pending = this.pendingRequests.get(rawId);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(rawId);
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.onSettled?.();

      if (isRecord(msg["error"])) {
        const errObj = msg["error"];
        const rpcCode = typeof errObj["code"] === "number" ? errObj["code"] : undefined;
        const rpcMessage =
          typeof errObj["message"] === "string"
            ? errObj["message"]
            : `ACP JSON-RPC error in ${pending.method}`;
        // stderr を含む一般のエラー分類は認証の証拠にしない。quota の RPC も対象外。
        if (
          rpcCode !== undefined &&
          [
            "initialize",
            "session/new",
            "session/load",
            "session/resume",
            "session/fork",
            "session/prompt",
          ].includes(pending.method) &&
          isRpcAuthRequired(rpcCode, rpcMessage, errObj["data"])
        ) {
          pending.reject(
            new AuthExpiredError(
              {
                engine: this.engine,
                rpcCode,
                message: "Authentication required",
              },
              true,
            ),
          );
          this.onRpcAuthRequired?.();
          return;
        }
        pending.reject(
          classifyAcpError({
            engine: this.engine,
            message: rpcMessage,
            stderr: this.getStderr(),
            ...(rpcCode !== undefined ? { rpcCode } : {}),
            ...(errObj["data"] !== undefined ? { rpcData: errObj["data"] } : {}),
          }),
        );
        return;
      }

      pending.resolve(msg["result"]);
      return;
    }

    // 2. Agent-initiated JSON-RPC Request (has both id and method)
    const jsonRpcId: string | number | null =
      typeof rawId === "string" || typeof rawId === "number" ? rawId : null;

    if (method === "session/request_permission" && jsonRpcId !== null) {
      this.onInteractionAttempt?.();
      this.handlePermissionRequest(jsonRpcId, msg["params"]);
      return;
    }

    if (method === "elicitation/create" && jsonRpcId !== null) {
      this.onInteractionAttempt?.();
      this.handleElicitationCreateRequest(jsonRpcId, msg["params"]);
      return;
    }

    this.writeJson({
      jsonrpc: "2.0",
      id: jsonRpcId,
      error: {
        code: JSON_RPC_METHOD_NOT_FOUND,
        message: `Unsupported client request method: ${method}`,
      },
    });
  }

  private handlePermissionRequest(jsonRpcId: string | number, rawParams: unknown): void {
    const params = asRecord(rawParams);
    const sessionId =
      typeof params["sessionId"] === "string" ? params["sessionId"] : (this.sessionId ?? "");
    const toolCall = asRecord(params["toolCall"]);
    const explicitId =
      typeof toolCall["toolCallId"] === "string" ? toolCall["toolCallId"] : undefined;
    const toolCallId = explicitId ?? String(jsonRpcId);
    // toolCallId がないときの表示用 RPC ID は、キャッシュの照合には使わない。
    const cachedTool = explicitId
      ? this.toolMetadata.get(toolMetadataKey(sessionId, toolCallId))
      : undefined;

    const title =
      typeof toolCall["title"] === "string" ? toolCall["title"] : (cachedTool?.title ?? "");
    const requestHasExplicitName = typeof toolCall["name"] === "string";
    const explicitName = requestHasExplicitName || cachedTool?.hasExplicitName === true;
    const toolName = requestHasExplicitName
      ? (toolCall["name"] as string)
      : (cachedTool?.toolName ?? (title || "unknown"));
    const toolKind: AcpToolKind =
      typeof toolCall["kind"] === "string" ? toolCall["kind"] : (cachedTool?.toolKind ?? "other");
    const rawInput = effectiveToolInput(toolCall["rawInput"], cachedTool, toolName);
    const cachedServer =
      cachedTool && cachedTool.hasExplicitName === explicitName && cachedTool.toolName === toolName
        ? cachedTool.mcpServer
        : undefined;
    // 補完前の入力と明示名で同定済みのサーバーだけを引き継ぐ。
    // 後段でも別のツールの ServerName をラッパー名から再解釈させない。
    const hasExplicitToolName =
      explicitName &&
      !(rawInput !== toolCall["rawInput"] && MCP_WRAPPER_TOOL_NAMES.has(toolName) && !cachedServer);
    const { mcpServer: currentServer, evidence } = inspectMcpServers(
      {
        toolName,
        rawInput: toolCall["rawInput"],
        toolCallMeta: asRecord(toolCall["_meta"]),
        paramsMeta: asRecord(params["_meta"]),
        hasExplicitToolName: explicitName,
      },
      cachedTool,
      this.engine === "antigravity",
    );
    const prefix = "mcp_anyprojects_";
    const eager = this.engine === "antigravity" && toolName.startsWith(prefix);
    const conflict = evidence.mcpServerConflict;
    const mcpServer = conflict ? undefined : (currentServer ?? cachedServer);
    if (explicitId && (evidence.observedServer || evidence.invalidWrapperArguments || cachedTool)) {
      this.rememberToolMetadata(sessionId, toolCallId, {
        toolName,
        hasExplicitName: explicitName,
        title,
        toolKind,
        rawInput,
        ...evidence,
        ...(mcpServer ? { mcpServer } : {}),
      });
    }
    const { options, duplicateOptionIds, invalidPermissionOptions } = parsePermissionOptions(
      params["options"],
    );

    // Auto-allow configured built-in MCP servers (e.g. "anyprojects") per spec §2.1(3).
    if (
      !conflict &&
      !evidence.invalidWrapperArguments &&
      (eager
        ? hasExplicitToolName &&
          this.autoAllowMcpServers.includes("anyprojects") &&
          (mcpServer === undefined || mcpServer === "anyprojects") &&
          this.antigravityBuiltin?.tools.has(toolName.slice(prefix.length))
        : matchesAutoAllowMcpServer(
            this.autoAllowMcpServers,
            toolName,
            mcpServer,
            hasExplicitToolName,
          )) &&
      this.allowsMcpInput(rawInput, toolKind, toolName)
    ) {
      const optionId = duplicateOptionIds
        ? undefined
        : selectOptionForDecision(options, "approve", false);
      const sent = this.writeJson({
        jsonrpc: "2.0",
        id: jsonRpcId,
        result: {
          outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
        },
      });
      if (
        sent &&
        explicitId &&
        optionId &&
        (options.length === 0 ||
          options.some(
            (o) =>
              o.optionId === optionId && (o.kind === "allow_once" || o.kind === "allow_always"),
          ))
      ) {
        this.emitEvent({ type: "PermissionAutoAllowed", sessionId, toolCallId: explicitId });
      }
      return;
    }

    let requestId = String(jsonRpcId);
    if (this.pendingPermissions.has(requestId)) {
      let suffix = 1;
      while (this.pendingPermissions.has(`${requestId}#${suffix}`)) {
        suffix += 1;
      }
      requestId = `${requestId}#${suffix}`;
    }

    const jsonRpcKey = toJsonRpcIdKey(jsonRpcId);
    const lifetime = new AbortController();
    this.pendingPermissions.set(requestId, {
      lifetime,
      requestId,
      jsonRpcId,
      jsonRpcKey,
      sessionId,
      options,
      duplicateOptionIds,
      state: "pending",
      deferredCancel: false,
    });
    this.pendingPermissionByRpcKey.set(jsonRpcKey, requestId);
    this.syncActivityTimers(sessionId);

    this.emitEvent({
      type: "PermissionRequested",
      requestSignal: lifetime.signal,
      ...(!explicitId ? { syntheticToolCallId: true } : {}),
      ...(evidence.invalidWrapperArguments ? { invalidWrapperArguments: true } : {}),
      ...(conflict ? { mcpServerConflict: true } : {}),
      requestId,
      sessionId,
      toolCallId,
      toolName,
      title,
      toolKind,
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(mcpServer !== undefined ? { mcpServer } : {}),
      hasExplicitToolName,
      ...(invalidPermissionOptions ? { invalidPermissionOptions: true } : {}),
      options,
    });
  }

  private handleElicitationCreateRequest(jsonRpcId: string | number, rawParams: unknown): void {
    if (!hasFormElicitationCap(this.initializedClientCapabilities)) {
      this.writeJson({
        jsonrpc: "2.0",
        id: jsonRpcId,
        error: {
          code: JSON_RPC_METHOD_NOT_FOUND,
          message: "Form elicitation capability was not advertised for this session",
        },
      });
      return;
    }

    const params = asRecord(rawParams);
    const mode = typeof params["mode"] === "string" ? params["mode"] : "form";
    if (mode !== "form") {
      this.writeJson({
        jsonrpc: "2.0",
        id: jsonRpcId,
        error: {
          code: JSON_RPC_INVALID_PARAMS,
          message: `Unsupported elicitation mode: ${mode}`,
        },
      });
      return;
    }

    const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"].trim() : "";
    if (!sessionId || this.activePrompts.size === 0) {
      this.writeJson({
        jsonrpc: "2.0",
        id: jsonRpcId,
        result: { action: "cancel" },
      });
      return;
    }

    const rawMeta = isRecord(params["_meta"]) ? params["_meta"] : undefined;
    const normalized = normalizeElicitationFormSchema(params["requestedSchema"], rawMeta);
    if (!normalized.ok) {
      this.writeJson({
        jsonrpc: "2.0",
        id: jsonRpcId,
        error: {
          code: JSON_RPC_INVALID_PARAMS,
          message: normalized.reason,
        },
      });
      return;
    }

    const codexMeta = rawMeta && isRecord(rawMeta["codex"]) ? rawMeta["codex"] : null;
    const delivery: ElicitationDeliveryMode =
      codexMeta?.["delivery"] === "async" ? "async" : "sync";

    let autoResolutionMs: number | null = null;
    const rawAutoRes = codexMeta?.["autoResolutionMs"];
    if (rawAutoRes !== undefined && rawAutoRes !== null) {
      if (typeof rawAutoRes !== "number" || !Number.isFinite(rawAutoRes)) {
        this.writeJson({
          jsonrpc: "2.0",
          id: jsonRpcId,
          error: {
            code: JSON_RPC_INVALID_PARAMS,
            message: "Invalid autoResolutionMs in elicitation metadata",
          },
        });
        return;
      }
      if (rawAutoRes <= 0) {
        this.writeJson({
          jsonrpc: "2.0",
          id: jsonRpcId,
          result: { action: "cancel" },
        });
        return;
      }
      autoResolutionMs = Math.floor(rawAutoRes);
    }

    const toolCallId =
      typeof params["toolCallId"] === "string" && params["toolCallId"].trim().length > 0
        ? params["toolCallId"].trim()
        : undefined;
    const cachedTool = toolCallId
      ? this.toolMetadata.get(toolMetadataKey(sessionId, toolCallId))
      : undefined;
    const message = sanitizeElicitationMessage(params["message"]);

    let requestId = `elicit:${String(jsonRpcId)}`;
    if (this.pendingElicitations.has(requestId)) {
      let suffix = 1;
      while (this.pendingElicitations.has(`${requestId}#${suffix}`)) {
        suffix += 1;
      }
      requestId = `${requestId}#${suffix}`;
    }

    const jsonRpcKey = toJsonRpcIdKey(jsonRpcId);
    const promptGeneration = this.currentPromptGeneration;
    this.pendingElicitations.set(requestId, {
      requestId,
      jsonRpcId,
      jsonRpcKey,
      sessionId,
      promptGeneration,
      delivery,
      state: "pending",
      deferredCancel: false,
      deferredCancelOrigin: null,
      turnClosed: false,
    });
    this.pendingElicitationByRpcKey.set(jsonRpcKey, requestId);
    this.syncActivityTimers(sessionId);

    this.emitEvent({
      type: "ElicitationRequested",
      requestId,
      sessionId,
      promptGeneration,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(cachedTool?.toolName !== undefined ? { toolName: cachedTool.toolName } : {}),
      ...(cachedTool?.mcpServer !== undefined ? { mcpServer: cachedTool.mcpServer } : {}),
      message,
      requestedSchema: normalized.schema,
      hasSecretField: normalized.hasSecretField,
      hasFreeformField: normalized.hasFreeformField,
      delivery,
      autoResolutionMs,
      ...(rawMeta !== undefined ? { meta: rawMeta } : {}),
    });
  }

  private handleCancelRequestNotification(rawParams: unknown): void {
    const params = asRecord(rawParams);
    const rawReqId = params["requestId"];
    if (typeof rawReqId !== "string" && typeof rawReqId !== "number") {
      return;
    }
    const key = toJsonRpcIdKey(rawReqId);

    const elicitRequestId = this.pendingElicitationByRpcKey.get(key);
    if (elicitRequestId !== undefined) {
      const entry = this.pendingElicitations.get(elicitRequestId);
      if (entry) {
        if (entry.state === "claimed") {
          entry.deferredCancel = true;
          entry.deferredCancelOrigin = "agent_cancelled";
          return;
        }
        this.deletePendingElicitationEntry(entry);
        this.writeJson({
          jsonrpc: "2.0",
          id: entry.jsonRpcId,
          error: {
            code: JSON_RPC_REQUEST_CANCELLED,
            message: "Request cancelled",
          },
        });
        this.syncActivityTimers(entry.sessionId);
        this.emitEvent({
          type: "ElicitationCancelled",
          requestId: entry.requestId,
          sessionId: entry.sessionId,
          reason: "agent_cancelled",
        });
        return;
      }
    }

    const permRequestId = this.pendingPermissionByRpcKey.get(key);
    if (permRequestId !== undefined) {
      const entry = this.pendingPermissions.get(permRequestId);
      if (entry) {
        if (entry.state === "claimed") {
          entry.deferredCancel = true;
          return;
        }
        this.deletePendingPermissionEntry(entry);
        this.writeJson({
          jsonrpc: "2.0",
          id: entry.jsonRpcId,
          error: {
            code: JSON_RPC_REQUEST_CANCELLED,
            message: "Request cancelled",
          },
        });
        this.syncActivityTimers(entry.sessionId);
        this.emitEvent({
          type: "PermissionCancelled",
          requestId: entry.requestId,
          sessionId: entry.sessionId,
          reason: "agent_cancelled",
        });
      }
    }
  }

  private handleSessionUpdate(rawParams: unknown): void {
    if (this.suppressingReplay) {
      const replayParams = asRecord(rawParams);
      const replayUpdate = asRecord(replayParams["update"]);
      if (replayUpdate["sessionUpdate"] === "available_commands_update") {
        this.captureAvailableCommands(replayUpdate["availableCommands"]);
      } else if (typeof replayParams["sessionId"] === "string") {
        this.captureSettingNotification(replayParams["sessionId"], replayUpdate);
      }
      this.suppressedReplayCount += 1;
      return;
    }

    const params = asRecord(rawParams);
    const sessionId =
      typeof params["sessionId"] === "string" ? params["sessionId"] : (this.sessionId ?? "");
    const update = asRecord(params["update"]);
    const pending = this.promptUsage.get(sessionId);
    if (pending) {
      const rows = turnUsageFrom(update);
      const snapshot = rows.length ? rows : turnUsageFrom(params);
      if (snapshot.length) pending.rows = snapshot;
    }
    const kind = update["sessionUpdate"];
    if (typeof kind !== "string") {
      return;
    }

    switch (kind) {
      case "agent_message_chunk": {
        const text = extractTextFromContent(update["content"]);
        if (text !== undefined) {
          this.emitEvent({ type: "TextDelta", sessionId, text });
        }
        return;
      }

      case "agent_thought_chunk": {
        const text = extractTextFromContent(update["content"]);
        if (text !== undefined) {
          this.emitEvent({ type: "ThoughtDelta", sessionId, text });
        }
        return;
      }

      case "tool_call": {
        this.onInteractionAttempt?.();
        const toolCallId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : "";
        if (!toolCallId) {
          return;
        }
        const title = typeof update["title"] === "string" ? update["title"] : "";
        const hasExplicitName = typeof update["name"] === "string";
        const toolName = hasExplicitName ? (update["name"] as string) : title || "unknown";
        const toolKind: AcpToolKind = typeof update["kind"] === "string" ? update["kind"] : "other";
        const status: AcpToolCallStatus =
          typeof update["status"] === "string" ? update["status"] : "in_progress";

        const previous = this.toolMetadata.get(toolMetadataKey(sessionId, toolCallId));
        const { mcpServer, evidence } = inspectMcpServers(
          {
            toolName,
            rawInput: update["rawInput"],
            toolCallMeta: asRecord(update["_meta"]),
            paramsMeta: asRecord(params["_meta"]),
            hasExplicitToolName: hasExplicitName,
          },
          previous,
          this.engine === "antigravity",
        );

        this.rememberToolMetadata(sessionId, toolCallId, {
          ...evidence,
          toolName,
          hasExplicitName,
          title,
          toolKind,
          ...(mcpServer !== undefined ? { mcpServer } : {}),
          rawInput: effectiveToolInput(update["rawInput"], previous, toolName),
        });

        this.emitEvent({
          type: "ToolCallStarted",
          ...(evidence.mcpServerConflict ? { mcpServerConflict: true } : {}),
          ...(typeof update["status"] !== "string" ? { implicitStatus: true } : {}),
          hasExplicitToolName: hasExplicitName,
          ...(mcpServer !== undefined ? { mcpServer } : {}),
          sessionId,
          toolCallId,
          toolName,
          title,
          toolKind,
          status,
          ...(update["rawInput"] !== undefined ? { rawInput: update["rawInput"] } : {}),
          ...(Array.isArray(update["locations"]) ? { locations: update["locations"] } : {}),
        });

        if (isTerminalToolStatus(status)) {
          this.emitEvent({
            type: "ToolCallCompleted",
            ...(evidence.mcpServerConflict ? { mcpServerConflict: true } : {}),
            hasExplicitToolName: hasExplicitName,
            ...(mcpServer !== undefined ? { mcpServer } : {}),
            sessionId,
            toolCallId,
            toolName,
            title,
            toolKind,
            status,
            ...(update["rawInput"] !== undefined ? { rawInput: update["rawInput"] } : {}),
            ...(update["rawOutput"] !== undefined ? { rawOutput: update["rawOutput"] } : {}),
            ...(Array.isArray(update["content"]) ? { content: update["content"] } : {}),
          });
        }
        return;
      }

      case "tool_call_update": {
        this.onInteractionAttempt?.();
        const toolCallId = typeof update["toolCallId"] === "string" ? update["toolCallId"] : "";
        if (!toolCallId) {
          return;
        }
        const prev = this.toolMetadata.get(toolMetadataKey(sessionId, toolCallId));
        const updateHasExplicitName = typeof update["name"] === "string";
        const hasExplicitName = updateHasExplicitName ? true : (prev?.hasExplicitName ?? false);
        const toolName = updateHasExplicitName ? (update["name"] as string) : prev?.toolName;
        const title = typeof update["title"] === "string" ? update["title"] : prev?.title;
        const toolKind =
          typeof update["kind"] === "string" ? (update["kind"] as AcpToolKind) : prev?.toolKind;

        const effectiveToolName = toolName ?? "unknown";
        const inheritedServer =
          prev && prev.hasExplicitName === hasExplicitName && prev.toolName === effectiveToolName
            ? prev.mcpServer
            : undefined;
        const { mcpServer: currentServer, evidence } = inspectMcpServers(
          {
            toolName: effectiveToolName,
            rawInput: update["rawInput"],
            toolCallMeta: asRecord(update["_meta"]),
            paramsMeta: asRecord(params["_meta"]),
            hasExplicitToolName: hasExplicitName,
          },
          prev,
          this.engine === "antigravity",
        );
        const mcpServer = evidence.mcpServerConflict
          ? undefined
          : (currentServer ?? inheritedServer);

        const effectiveRawInput = effectiveToolInput(update["rawInput"], prev, effectiveToolName);

        if (
          evidence.mcpServerConflict ||
          toolName !== undefined ||
          title !== undefined ||
          toolKind !== undefined ||
          mcpServer !== undefined ||
          effectiveRawInput !== undefined
        ) {
          this.rememberToolMetadata(sessionId, toolCallId, {
            ...evidence,
            toolName: effectiveToolName,
            hasExplicitName,
            title: title ?? prev?.title ?? "",
            toolKind: toolKind ?? prev?.toolKind ?? "other",
            ...(mcpServer !== undefined ? { mcpServer } : {}),
            ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
          });
        }

        const rawStatus = update["status"];
        if (isTerminalToolStatus(rawStatus)) {
          this.emitEvent({
            type: "ToolCallCompleted",
            ...(evidence.mcpServerConflict ? { mcpServerConflict: true } : {}),
            hasExplicitToolName: hasExplicitName,
            ...(mcpServer !== undefined ? { mcpServer } : {}),
            sessionId,
            toolCallId,
            ...(toolName !== undefined ? { toolName } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(toolKind !== undefined ? { toolKind } : {}),
            status: rawStatus,
            ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
            ...(update["rawOutput"] !== undefined ? { rawOutput: update["rawOutput"] } : {}),
            ...(Array.isArray(update["content"]) ? { content: update["content"] } : {}),
          });
          return;
        }

        this.emitEvent({
          type: "ToolCallUpdated",
          ...(evidence.mcpServerConflict ? { mcpServerConflict: true } : {}),
          hasExplicitToolName: hasExplicitName,
          ...(mcpServer !== undefined ? { mcpServer } : {}),
          sessionId,
          toolCallId,
          ...(toolName !== undefined ? { toolName } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(toolKind !== undefined ? { toolKind } : {}),
          ...(typeof rawStatus === "string" ? { status: rawStatus } : {}),
          ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
          ...(update["rawOutput"] !== undefined ? { rawOutput: update["rawOutput"] } : {}),
          ...(Array.isArray(update["content"]) ? { content: update["content"] } : {}),
          ...(Array.isArray(update["locations"]) ? { locations: update["locations"] } : {}),
        });
        return;
      }

      case "usage_update": {
        const used = typeof update["used"] === "number" ? update["used"] : undefined;
        const size = typeof update["size"] === "number" ? update["size"] : undefined;
        if (used === undefined || size === undefined) {
          return;
        }
        const costObj = asRecord(update["cost"]);
        const cost: AcpUsageCost | undefined =
          typeof costObj["amount"] === "number" && typeof costObj["currency"] === "string"
            ? { amount: costObj["amount"], currency: costObj["currency"] }
            : undefined;
        this.emitEvent({
          type: "UsageUpdated",
          sessionId,
          used,
          size,
          ...(cost !== undefined ? { cost } : {}),
        });
        return;
      }

      case "config_option_update":
      case "current_mode_update": {
        this.captureSettingNotification(sessionId, update);
        this.reassertPermissionMode(sessionId);
        return;
      }

      case "available_commands_update": {
        const commands = this.captureAvailableCommands(update["availableCommands"]);
        if (commands !== null) {
          this.emitEvent({ type: "AvailableCommandsUpdated", sessionId, commands });
        }
        return;
      }

      default:
        return;
    }
  }

  private buildSessionMeta(params: {
    readonly systemPrompt?: AcpSystemPrompt;
    readonly systemPromptAppend?: string | null;
    readonly _meta?: Record<string, unknown>;
  }): Record<string, unknown> | undefined {
    // Never use Claude's `systemPrompt.override` (docs/03 §1); only inject
    // `_meta.antigravity.systemPrompt.append` when the initialized engine advertises `append`.
    const explicitAppend =
      typeof params.systemPromptAppend === "string" && params.systemPromptAppend.trim().length > 0
        ? params.systemPromptAppend
        : undefined;
    const legacyAppend =
      explicitAppend === undefined && params.systemPrompt?.mode === "append"
        ? extractTextFromContent(params.systemPrompt.content)
        : undefined;
    const appendText = explicitAppend ?? legacyAppend;

    if (this.caps?.systemPrompt !== "append" || !appendText || appendText.trim().length === 0) {
      return params._meta ? { ...params._meta } : undefined;
    }

    const baseMeta = isRecord(params._meta) ? { ...params._meta } : {};
    const baseAntigravity = isRecord(baseMeta["antigravity"]) ? { ...baseMeta["antigravity"] } : {};
    const baseSysPrompt = isRecord(baseAntigravity["systemPrompt"])
      ? { ...baseAntigravity["systemPrompt"] }
      : {};

    baseMeta["antigravity"] = {
      ...baseAntigravity,
      systemPrompt: {
        ...baseSysPrompt,
        append: appendText,
      },
    };
    return baseMeta;
  }

  /** 既存セッションの候補のみを参照し、一覧取得のためにセッションを作らない。 */
  getModelOptions() {
    const model = this.cachedModelConfigOption;
    const sessionModels = isRecord(this.sessionModels) ? this.sessionModels : undefined;
    return {
      currentModel: model?.["currentValue"] ?? sessionModels?.["currentModelId"],
      models: model?.["options"] ?? sessionModels?.["availableModels"],
      efforts: this.cachedEffortConfigOption?.["options"],
    };
  }

  public getAvailableCommands(): readonly AcpAvailableCommand[] {
    return this.sessionAvailableCommands;
  }

  private captureAvailableCommands(raw: unknown): readonly AcpAvailableCommand[] | null {
    if (!Array.isArray(raw)) {
      return null;
    }
    const seen = new Set<string>();
    const parsed: AcpAvailableCommand[] = [];
    for (const item of raw) {
      if (parsed.length >= MAX_AVAILABLE_COMMANDS) {
        break;
      }
      if (!isRecord(item)) {
        continue;
      }
      const rawName = typeof item["name"] === "string" ? item["name"].trim() : "";
      if (
        rawName.length === 0 ||
        rawName.length > 128 ||
        COMMAND_WS_RE.test(rawName) ||
        COMMAND_CONTROL_CHAR_RE.test(rawName)
      ) {
        continue;
      }
      const dedupeKey = rawName.toLowerCase();
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);

      const rawDesc = typeof item["description"] === "string" ? item["description"] : "";
      const description = clampUtf16Safe(
        rawDesc
          .replace(COMMAND_CONTROL_CHARS_G_RE, " ")
          .replace(COMMAND_COLLAPSE_WS_RE, " ")
          .trim(),
        240,
      );

      const inputObj = isRecord(item["input"]) ? item["input"] : undefined;
      const rawHint = inputObj && typeof inputObj["hint"] === "string" ? inputObj["hint"] : "";
      const inputHint = clampUtf16Safe(
        rawHint
          .replace(COMMAND_CONTROL_CHARS_G_RE, " ")
          .replace(COMMAND_COLLAPSE_WS_RE, " ")
          .trim(),
        120,
      );

      const isSkill = rawName.startsWith("$") || hasSkillMeta(item["_meta"]);

      parsed.push({
        name: rawName,
        description,
        ...(inputHint.length > 0 ? { inputHint } : {}),
        ...(isSkill ? { isSkill: true } : {}),
      });
    }
    this.sessionAvailableCommands = parsed;
    return parsed;
  }

  private syncCachedConfigOptions(): void {
    this.cachedModelConfigOption = this.findConfigOption("model", MODEL_CONFIG_CANDIDATE_IDS);
    this.cachedEffortConfigOption = this.findConfigOption(
      "thought_level",
      EFFORT_CONFIG_CANDIDATE_IDS,
    );
  }

  private applyConfigOptions(options: readonly Record<string, unknown>[]): void {
    this.sessionConfigOptions = options;
    this.syncCachedConfigOptions();
  }

  private settingsFor(sessionId: string): SessionSettingsState {
    const state = this.sessionSettings.get(sessionId) ?? {
      configOptions: [],
      configNotifiedAt: 0,
      mode: undefined,
      modeNotifiedAt: 0,
      modeSync: undefined,
      opened: false,
      cancelGeneration: 0,
    };
    // 最近使った順に並べる。
    this.sessionSettings.delete(sessionId);
    this.sessionSettings.set(sessionId, state);
    return state;
  }

  /** 開始の応答より先に届く通知を失わないよう、応答を待つ間だけ未知のセッションも記録する。 */
  private async whileStartingSession<T>(start: () => Promise<T>): Promise<T> {
    this.startingSessions += 1;
    try {
      return await start();
    } finally {
      this.startingSessions -= 1;
      if (this.startingSessions === 0) {
        this.lostUnsafeModeWhileStarting = false;
        for (const [id] of this.provisionalSettings()) this.sessionSettings.delete(id);
      }
    }
  }

  /** 開いたと確定しておらず、使用中でもないセッションの設定。古い順。 */
  private provisionalSettings(): [string, SessionSettingsState][] {
    return [...this.sessionSettings].filter(
      ([id, state]) => !state.opened && !state.modeSync && !this.hasActivePrompt(id),
    );
  }

  /** 別モードの記録は捨てない。捨てなければ収まらないときは、開始そのものを失敗させる。 */
  private trimProvisionalSettings(latestSessionId: string): void {
    const provisional = this.provisionalSettings();
    let excess = provisional.length - MAX_PROVISIONAL_SESSION_SETTINGS;
    for (const [id, { mode }] of provisional) {
      if (excess <= 0) return;
      if (mode !== undefined && mode !== CLAUDE_PERMISSION_MODE) continue;
      this.sessionSettings.delete(id);
      excess -= 1;
    }
    if (excess > 0) {
      this.sessionSettings.delete(latestSessionId);
      this.lostUnsafeModeWhileStarting = true;
    }
  }

  private captureSettingNotification(sessionId: string, update: Record<string, unknown>): void {
    const kind = update["sessionUpdate"];
    if (kind !== "current_mode_update" && kind !== "config_option_update") return;
    if (
      this.startingSessions === 0 &&
      !this.sessionSettings.has(sessionId) &&
      !this.hasActivePrompt(sessionId)
    ) {
      return;
    }
    this.settingsSequence += 1;
    const state = this.settingsFor(sessionId);
    const configOptions = update["configOptions"];
    if (kind === "config_option_update" && Array.isArray(configOptions)) {
      state.configOptions = configOptions.filter(isRecord);
      state.configNotifiedAt = this.settingsSequence;
      if (sessionId === this.sessionId) this.applyConfigOptions(state.configOptions);
    }
    const mode =
      kind === "current_mode_update"
        ? this.reportedPermissionMode(update, undefined)
        : this.reportedPermissionMode(undefined, configOptions);
    if (mode !== undefined) {
      state.mode = mode;
      state.modeNotifiedAt = this.settingsSequence;
    }
    this.trimProvisionalSettings(sessionId);
  }

  /** 設定変更の応答を取り込む。要求中に届いた通知の方が新しいため、該当する値は上書きしない。 */
  private captureSettingResponse(sessionId: string, raw: unknown, requestedAt: number): void {
    const configOptions = asRecord(raw)["configOptions"];
    if (!Array.isArray(configOptions)) return;
    const state = this.settingsFor(sessionId);
    if (state.configNotifiedAt <= requestedAt) {
      state.configOptions = configOptions.filter(isRecord);
      if (sessionId === this.sessionId) this.applyConfigOptions(state.configOptions);
    }
    const mode = this.reportedPermissionMode(undefined, configOptions);
    if (mode !== undefined && state.modeNotifiedAt <= requestedAt) state.mode = mode;
    this.reassertPermissionMode(sessionId);
  }

  /** `session/new` と `session/load` の応答を、要求中に届いた通知と合わせて取り込む。 */
  private adoptSession(
    sessionId: string,
    rawResult: Record<string, unknown>,
    requestedAt: number,
  ): void {
    if (this.lostUnsafeModeWhileStarting) {
      throw new UnknownEngineError({
        engine: this.engine,
        message:
          "Cannot confirm the Claude permission mode: too many sessions reported other modes while starting",
        stderr: this.getStderr(),
      });
    }
    this.sessionId = sessionId;
    this.sessionModels = rawResult["models"];
    const state = this.settingsFor(sessionId);
    state.opened = true;
    const configOptions = rawResult["configOptions"];
    if (state.configNotifiedAt <= requestedAt) {
      state.configOptions = Array.isArray(configOptions) ? configOptions.filter(isRecord) : [];
    }
    this.applyConfigOptions(state.configOptions);
    const mode = this.reportedPermissionMode(rawResult["modes"], configOptions);
    // 開始時はどちらが新しいか決められない。default でない側を採用し、必ず同期する。
    if (
      mode !== undefined &&
      (state.modeNotifiedAt <= requestedAt || state.mode === CLAUDE_PERMISSION_MODE)
    ) {
      state.mode = mode;
    }
    this.captureAvailableCommands(rawResult["availableCommands"]);
  }

  private preparePermissionMode(payload: Record<string, unknown>): void {
    if (this.engine === "claude" && this.supportsInitialConfigOptions) {
      payload["configOptions"] = [
        { configId: PERMISSION_MODE_CONFIG_ID, value: CLAUDE_PERMISSION_MODE },
      ];
    }
  }

  private reportedPermissionMode(modes: unknown, configOptions: unknown): string | undefined {
    if (this.engine !== "claude") return undefined;
    const option = Array.isArray(configOptions)
      ? configOptions.find((item) => asRecord(item)["id"] === PERMISSION_MODE_CONFIG_ID)
      : undefined;
    const reported = [asRecord(modes)["currentModeId"], asRecord(option)["currentValue"]].filter(
      (mode): mode is string => typeof mode === "string" && mode.length > 0,
    );
    // 2 つの報告が食い違うときは、同期が必要な側を採用する。
    return reported.find((item) => item !== CLAUDE_PERMISSION_MODE) ?? reported[0];
  }

  /** ターン中の plan は変更を自動許可しないため許容し、次のターンの前に戻す。 */
  private hasPermissionModeDrift(sessionId: string, state: SessionSettingsState): boolean {
    if (state.mode === undefined || state.mode === CLAUDE_PERMISSION_MODE) return false;
    return state.mode !== "plan" || !this.hasActivePrompt(sessionId);
  }

  private hasActivePrompt(sessionId: string): boolean {
    for (const prompt of this.activePrompts) if (prompt.sessionId === sessionId) return true;
    return false;
  }

  /** ずれがあるときだけ同期する。戻せなければ拒否し、別モードのままターンを始めない。 */
  private ensurePermissionMode(
    sessionId: string,
    timeoutMs = this.defaultRequestTimeoutMs,
  ): Promise<void> | undefined {
    const state = this.sessionSettings.get(sessionId);
    if (!state) return undefined;
    if (!state.modeSync && this.hasPermissionModeDrift(sessionId, state)) {
      state.modeSync = this.syncPermissionMode(sessionId, state, timeoutMs)
        .catch((error: unknown) => {
          // 同期の終了より先に記録し、同時に完了したターンにも必ず伝える。
          if (this.hasPermissionModeDrift(sessionId, state)) {
            this.failPromptsInUnsafeMode(sessionId, error);
          }
          throw error;
        })
        .finally(() => {
          state.modeSync = undefined;
        });
    }
    return state.modeSync;
  }

  /** 報告されたモードがずれていれば、次のプロンプトを待たずに戻す。 */
  private reassertPermissionMode(sessionId: string): void {
    if (sessionId !== this.sessionId && !this.hasActivePrompt(sessionId)) return;
    this.ensurePermissionMode(sessionId)?.catch((error: unknown) => {
      this.diagnostics.push(
        `Failed to restore Claude permission mode: ${error instanceof Error ? error.message : "unknown"}`,
      );
    });
  }

  private permissionModeRecoveryError(
    reason: string,
    cause?: unknown,
  ): PermissionModeRecoveryError {
    return new PermissionModeRecoveryError({
      engine: this.engine,
      message: `Stopped the turn because Claude could not return to permission mode "${CLAUDE_PERMISSION_MODE}": ${reason}`,
      stderr: this.getStderr(),
      ...(cause !== undefined ? { cause } : {}),
    });
  }

  private failPromptsInUnsafeMode(sessionId: string, cause: unknown): void {
    const prompts = [...this.activePrompts].filter((prompt) => prompt.sessionId === sessionId);
    if (prompts.length === 0) return;
    const error = this.permissionModeRecoveryError(
      cause instanceof Error ? cause.message : "unknown",
      cause,
    );
    for (const prompt of prompts) prompt.unsafeModeError ??= error;
    void this.cancel(sessionId);
    // cancel に従わないエージェントもあるため、応答を待たずにターンを失敗させる。
    for (const [id, pending] of [...this.pendingRequests]) {
      if (pending.method === "session/prompt" && pending.sessionId === sessionId) {
        this.rejectPendingRequest(id, pending, error);
      }
    }
  }

  /** ターンの応答が復旧より先に届いても、戻せたと確認できるまで正常終了にしない。 */
  private async assertPromptEndedInSafeMode(prompt: ActivePrompt): Promise<void> {
    const state = this.sessionSettings.get(prompt.sessionId);
    while (state?.modeSync) await state.modeSync.catch(() => undefined);
    if (prompt.unsafeModeError) throw prompt.unsafeModeError;
    if (state && this.hasPermissionModeDrift(prompt.sessionId, state)) {
      throw this.permissionModeRecoveryError(`reported "${state.mode}"`);
    }
  }

  private async syncPermissionMode(
    sessionId: string,
    state: SessionSettingsState,
    timeoutMs: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_PERMISSION_MODE_SYNC_ATTEMPTS; attempt += 1) {
      const drifted = state.mode;
      // 応答より先に届いた報告を上書きしないよう、要求中は未報告に戻す。
      state.mode = undefined;
      try {
        await this.requestPermissionMode(sessionId, state, timeoutMs);
      } catch (error) {
        state.mode ??= drifted;
        throw error;
      }
      state.mode ??= CLAUDE_PERMISSION_MODE;
      if (!this.hasPermissionModeDrift(sessionId, state)) return;
    }
    throw new UnknownEngineError({
      engine: this.engine,
      message: `Claude did not switch to permission mode "${CLAUDE_PERMISSION_MODE}" (reported "${state.mode}")`,
      stderr: this.getStderr(),
    });
  }

  private async requestPermissionMode(
    sessionId: string,
    state: SessionSettingsState,
    timeoutMs: number,
  ): Promise<void> {
    try {
      await this.sendRequest(
        "session/set_mode",
        { sessionId, modeId: CLAUDE_PERMISSION_MODE },
        { timeoutMs },
      );
    } catch (error) {
      if (
        !(error instanceof AcpEngineError) ||
        error.rpcCode !== JSON_RPC_METHOD_NOT_FOUND ||
        !state.configOptions.some((option) => option["id"] === PERMISSION_MODE_CONFIG_ID)
      ) {
        throw error;
      }
      // 待つ間に許容できるモードへ移っていれば、代わりの要求で plan を解除しない。
      if (state.mode !== undefined && !this.hasPermissionModeDrift(sessionId, state)) return;
      const requestedAt = this.settingsSequence;
      const raw = await this.sendRequest(
        "session/set_config_option",
        { sessionId, configId: PERMISSION_MODE_CONFIG_ID, value: CLAUDE_PERMISSION_MODE },
        { timeoutMs },
      );
      this.captureSettingResponse(sessionId, raw, requestedAt);
    }
  }

  private findConfigOption(
    category: string,
    candidateIds: readonly string[],
  ): Record<string, unknown> | undefined {
    for (const option of this.sessionConfigOptions) {
      const id = typeof option["id"] === "string" ? option["id"] : undefined;
      if (id && option["category"] === category) {
        return option;
      }
    }
    for (const candidate of candidateIds) {
      for (const option of this.sessionConfigOptions) {
        if (option["id"] === candidate) {
          return option;
        }
      }
    }
    return undefined;
  }

  private resolveConfigOptionId(
    category: string,
    candidateIds: readonly string[],
  ): string | undefined {
    const option = this.findConfigOption(category, candidateIds);
    return option && typeof option["id"] === "string" ? option["id"] : undefined;
  }

  private async applyEffortRuntime(
    effort: string,
    options: {
      readonly sessionId?: string;
      readonly timeoutMs?: number;
    },
  ): Promise<RuntimeConfigSwitchResult> {
    const targetSessionId = options.sessionId ?? this.sessionId;
    if (!targetSessionId) {
      throw new UnknownEngineError({
        engine: this.engine,
        message: "Cannot switch effort before creating or loading a session",
        stderr: this.getStderr(),
      });
    }

    const advertisedId = this.resolveConfigOptionId("thought_level", EFFORT_CONFIG_CANDIDATE_IDS);
    const candidates = advertisedId ? [advertisedId] : EFFORT_CONFIG_CANDIDATE_IDS;
    const timeoutMs = options.timeoutMs ?? this.defaultRequestTimeoutMs;

    let lastUnsupportedReason: string | undefined;
    for (const configId of candidates) {
      const requestedAt = this.settingsSequence;
      try {
        const raw = await this.sendRequest(
          "session/set_config_option",
          {
            sessionId: targetSessionId,
            configId,
            value: effort,
          },
          { timeoutMs },
        );
        this.captureSettingResponse(targetSessionId, raw, requestedAt);
        return {
          applied: true,
          requiresRespawn: false,
          methodUsed: "session/set_config_option",
        };
      } catch (err) {
        if (err instanceof AcpEngineError && err.rpcCode === JSON_RPC_METHOD_NOT_FOUND) {
          return {
            applied: false,
            requiresRespawn: true,
            unsupportedReason: err.message,
          };
        }
        if (err instanceof AcpEngineError && err.rpcCode === JSON_RPC_INVALID_PARAMS) {
          lastUnsupportedReason = err.message;
          continue;
        }
        throw err;
      }
    }

    return {
      applied: false,
      requiresRespawn: true,
      unsupportedReason: lastUnsupportedReason ?? "Adapter does not expose an effort config option",
    };
  }

  private handleOversizedStdoutLine(observedLength: number): void {
    const message = `ACP subprocess emitted an oversized stdout line (${String(observedLength)} > ${String(this.maxStdoutLineLength)} bytes/chars); failing session to avoid stranding pending RPCs`;
    this.diagnostics.push(`[oversized stdout line: ${String(observedLength)}]`);
    const child = this.child;
    // Fail pending RPCs and detach stdout immediately so oversized responses or permission
    // requests whose JSON-RPC id cannot be parsed never strand callers indefinitely.
    // Construct ProcessCrashedError directly so numeric lengths (e.g. 429/401/403) cannot be
    // misclassified as quota/auth errors by regex-based classifyAcpError().
    const error = new ProcessCrashedError({
      engine: this.engine,
      message,
      stderr: this.getStderr(),
      exitCode: this.exitCode,
      signal: this.exitSignal,
    });
    this.handleProcessFailure(error);
    const isChildAlive = (): boolean =>
      child !== undefined &&
      !this.processExited &&
      (child.exitCode === null || child.exitCode === undefined) &&
      (child.signalCode === null || child.signalCode === undefined);
    if (child && isChildAlive()) {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // Ignore stdin teardown errors on failing subprocess.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already gone.
      }
      if (isChildAlive()) {
        const killTimer = setTimeout(() => {
          if (isChildAlive()) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already gone.
            }
          }
        }, DEFAULT_SHUTDOWN_TIMEOUT_MS);
        killTimer.unref();
        child.once("exit", () => {
          clearTimeout(killTimer);
        });
      }
    }
  }

  private handleProcessFailure(error: AcpEngineError): void {
    if (this.processClosed) {
      return;
    }
    this.processClosed = true;
    this.detachStdout?.();
    this.detachStdout = undefined;
    for (const entry of this.pendingPermissions.values()) this.deletePendingPermissionEntry(entry);
    this.pendingElicitations.clear();
    this.pendingElicitationByRpcKey.clear();

    this.rejectAllPendingRequests(error);
    if (!this.closing) {
      this.emitError(error);
    }
    this.emitExit({
      code: this.exitCode,
      signal: this.exitSignal,
      ...(!this.closing ? { error } : {}),
    });
  }

  private unexpectedExitError(): AcpEngineError {
    const details = { engine: this.engine, exitCode: this.exitCode, signal: this.exitSignal };
    const message = `ACP subprocess exited unexpectedly (code=${String(this.exitCode)}, signal=${String(this.exitSignal)})`;
    const stderr = this.getStderr();
    if (this.caps) return classifyAcpError({ ...details, message, stderr, crashed: true });

    // initialize 応答前の終了を stderr 中の API キー名や HTTP ステータスで誤分類しない。
    const { message: diagnostic, limitKind } = startupDiagnostic(stripVTControlCharacters(stderr));
    const failure = {
      ...details,
      message: `${message} before initialize completed (${this.engine})${diagnostic ? `: ${diagnostic}` : ""}`,
      stderr: diagnostic,
    };
    if (diagnostic === "Authentication required") return new AuthExpiredError(failure);
    if (limitKind) return new QuotaExceededError({ ...failure, limitKind });
    return new ProcessCrashedError(failure);
  }

  private handleProcessClosed(): void {
    if (this.processClosed) {
      return;
    }
    this.processClosed = true;
    this.detachStdout?.();
    this.detachStdout = undefined;
    for (const entry of this.pendingPermissions.values()) this.deletePendingPermissionEntry(entry);
    this.pendingElicitations.clear();
    this.pendingElicitationByRpcKey.clear();

    const unexpected = !this.closing;
    const error = unexpected
      ? this.unexpectedExitError()
      : new ProcessCrashedError({
          engine: this.engine,
          message: "ACP session client closed",
          stderr: this.getStderr(),
          exitCode: this.exitCode,
          signal: this.exitSignal,
        });

    const hadPending = this.pendingRequests.size > 0;
    this.rejectAllPendingRequests(error);

    if (unexpected && (hadPending || this.exitCode !== 0 || this.exitSignal !== null)) {
      this.emitError(error);
    }

    this.emitExit({
      code: this.exitCode,
      signal: this.exitSignal,
      ...(unexpected ? { error } : {}),
    });
  }

  private rejectAllPendingRequests(error: AcpEngineError): void {
    for (const [id, pending] of [...this.pendingRequests.entries()]) {
      this.rejectPendingRequest(id, pending, error);
    }
  }

  private rejectPendingRequest(
    id: number,
    pending: PendingRpcRequest,
    error: AcpEngineError,
  ): void {
    this.pendingRequests.delete(id);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    pending.onSettled?.();
    pending.reject(error);
  }

  private emitEvent(event: AcpSessionEvent): void {
    if (this.singleEventListener !== null) {
      this.singleEventListener(event);
      return;
    }
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }

  private emitError(error: AcpEngineError): void {
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }

  private emitExit(info: AcpExitInfo): void {
    for (const listener of this.exitListeners) {
      listener(info);
    }
  }
}
