import { requestsPrivilegeEscalation } from "./permission-envelope.js";

const statusValues = [
  "awaiting_approval",
  "approved",
  "denied",
  "started",
  "finished",
  "cancelled",
  "expired",
  "interrupted",
] as const;
export type PrivilegedCommandStatus = (typeof statusValues)[number];
const phaseValues = ["starting", "awaiting_secret", "submitting", "running", "cancelling"] as const;
export type PrivilegedCommandPhase = (typeof phaseValues)[number];
const outcomeValues = ["not_started", "completed", "unknown"] as const;
export type PrivilegedCommandOutcome = (typeof outcomeValues)[number];
const failureValues = [
  "forbidden",
  "unsupported",
  "invalid_input",
  "thread_busy",
  "limit_reached",
  "daemon_draining",
  "expired",
  "cancelled",
  "authentication_failed",
  "input_unavailable",
  "mutable_input_changed",
  "spawn_failed",
  "interrupted",
  "askpass_protocol_error",
] as const;
export type PrivilegedCommandFailure = (typeof failureValues)[number];

export type MutableInput =
  | { readonly path: string; readonly unavailable: "EACCES" }
  | {
      readonly path: string;
      readonly dev: string;
      readonly ino: string;
      readonly size: string;
      readonly mtime: string;
    };
export interface PrivilegedCommandRequest {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: string;
  readonly mutableInputs: readonly MutableInput[];
}
export interface PrivilegedCommandSummary extends PrivilegedCommandRequest {
  readonly operationId: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly status: PrivilegedCommandStatus;
  readonly requestDigest: string;
  readonly createdAt: number;
  readonly approvalExpiresAt: number;
  readonly updatedAt: number;
  readonly outcome: PrivilegedCommandOutcome;
  readonly commandMayHaveRun: boolean;
  readonly failure?: PrivilegedCommandFailure;
  readonly exitCode?: number | null;
}
export interface PrivilegedSessionView extends PrivilegedCommandSummary {
  readonly phase?: PrivilegedCommandPhase;
  readonly expiresAt?: number;
  readonly stdoutSummary?: string;
  readonly stderrSummary?: string;
}

export type PrivilegedRequestAction = { readonly hostId: string } & (
  | { kind: "approve" | "deny"; operationId: string; requestDigest: string }
  | { kind: "submit"; operationId: string; expiresAt: number; input: string }
  | { kind: "cancel"; operationId: string }
  | { kind: "resume"; operationId?: string }
);
export interface PrivilegedResult {
  readonly ok: boolean;
  readonly failure?: PrivilegedCommandFailure;
  readonly session?: PrivilegedSessionView;
}
export interface PrivilegedRequestFrame {
  readonly t: "privileged.request";
  readonly requestId: string;
  readonly action: PrivilegedRequestAction;
}

const blocked = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "ash",
  "mksh",
  "rbash",
  "pwsh",
  "nu",
  "xonsh",
  "env",
  "nohup",
  "nice",
  "ionice",
  "time",
  "timeout",
  "stdbuf",
  "setsid",
  "caffeinate",
  "xargs",
  "watch",
  "unbuffer",
  "script",
  "exec",
  "command",
  "sudo",
  "sudoedit",
  "doas",
  "su",
  "pkexec",
  "builtin",
  "eval",
  "find",
  "chroot",
  "login",
  "osascript",
  "open",
  "busybox",
  "parallel",
  "arch",
  "xcrun",
  "sandbox-exec",
  "taskpolicy",
  "expect",
]);
const encoder = new TextEncoder();
function validText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}
export function isValidPrivilegedArgv(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) return false;
  let size = 0,
    bytes = 0;
  for (const arg of value) {
    if (!validText(arg, 4000)) return false;
    size += arg.length;
    bytes += encoder.encode(arg).byteLength;
    if (size > 4000 || bytes > 16384) return false;
  }
  const executable = value[0].split("/").at(-1).toLowerCase();
  return (
    value[0].startsWith("/") &&
    !blocked.has(executable) &&
    !(
      executable === "launchctl" && ["asuser", "bsexec", "submit"].includes(value[1]?.toLowerCase())
    ) &&
    !requestsPrivilegeEscalation(value)
  );
}
export function isValidPrivilegedReason(value: unknown): value is string {
  return validText(value, 500) && value.trim().length > 0;
}
export function isValidPrivilegedInput(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 1023 ||
    /[\0\r\n\p{Cs}]/u.test(value)
  )
    return false;
  // 秘密のコピーを作らずに UTF-8 長を数える。
  let bytes = 0;
  for (const c of value) {
    const n = c.codePointAt(0) ?? 0;
    bytes += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
  }
  return bytes <= 1023;
}
export async function privilegedRequestDigest({
  argv,
  cwd,
  reason,
  mutableInputs,
}: PrivilegedCommandRequest): Promise<string> {
  const data = JSON.stringify([
    argv,
    cwd,
    reason,
    mutableInputs.map((item) =>
      "unavailable" in item
        ? [item.path, item.unavailable]
        : [item.path, item.dev, item.ino, item.size, item.mtime],
    ),
  ]);
  const hash = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(data));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
function record(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
export function isPrivilegedRequestAction(a: unknown): a is PrivilegedRequestAction {
  if (!record(a) || !validText(a.hostId, 128)) return false;
  const size = Object.keys(a).length;
  if (a.kind === "resume" && size === 2) return true;
  if (!validText(a.operationId, 128)) return false;
  switch (a.kind) {
    case "approve":
    case "deny":
      return (
        size === 4 && typeof a.requestDigest === "string" && /^[0-9a-f]{64}$/.test(a.requestDigest)
      );
    case "submit":
      return (
        size === 5 &&
        typeof a.expiresAt === "number" &&
        Number.isSafeInteger(a.expiresAt) &&
        a.expiresAt > 0 &&
        isValidPrivilegedInput(a.input)
      );
    case "cancel":
    case "resume":
      return size === 3;
    default:
      return false;
  }
}
export function isPrivilegedRequestFrame(f: unknown): f is PrivilegedRequestFrame {
  return (
    record(f) &&
    Object.keys(f).length === 3 &&
    f.t === "privileged.request" &&
    validText(f.requestId, 128) &&
    isPrivilegedRequestAction(f.action)
  );
}

function isMutableInput(value: unknown): value is MutableInput {
  if (!record(value) || !validText(value.path, 4096)) return false;
  if ("unavailable" in value)
    return Object.keys(value).length === 2 && value.unavailable === "EACCES";
  return (
    Object.keys(value).length === 5 &&
    [value.dev, value.ino, value.size, value.mtime].every(
      (n) => typeof n === "string" && /^-?[0-9]+$/.test(n),
    )
  );
}
const sessionKeys = new Set([
  "operationId",
  "hostId",
  "projectId",
  "threadId",
  "status",
  "requestDigest",
  "createdAt",
  "updatedAt",
  "approvalExpiresAt",
  "outcome",
  "commandMayHaveRun",
  "failure",
  "exitCode",
  "argv",
  "cwd",
  "reason",
  "mutableInputs",
  "phase",
  "expiresAt",
  "stdoutSummary",
  "stderrSummary",
]);
export function isPrivilegedSessionView(value: unknown): value is PrivilegedSessionView {
  if (!record(value) || !Object.keys(value).every((k) => sessionKeys.has(k))) return false;
  return (
    [value.operationId, value.hostId, value.projectId, value.threadId].every((id) =>
      validText(id, 128),
    ) &&
    isValidPrivilegedArgv(value.argv) &&
    validText(value.cwd, 4096) &&
    isValidPrivilegedReason(value.reason) &&
    Array.isArray(value.mutableInputs) &&
    value.mutableInputs.length <= 2 * (value.argv.length - 1) &&
    value.mutableInputs.every(isMutableInput) &&
    typeof value.requestDigest === "string" &&
    /^[0-9a-f]{64}$/.test(value.requestDigest) &&
    [value.createdAt, value.updatedAt, value.approvalExpiresAt].every(Number.isSafeInteger) &&
    statusValues.some((status) => status === value.status) &&
    outcomeValues.some((outcome) => outcome === value.outcome) &&
    typeof value.commandMayHaveRun === "boolean" &&
    (!("phase" in value) || phaseValues.some((phase) => phase === value.phase)) &&
    (!("expiresAt" in value) || Number.isSafeInteger(value.expiresAt)) &&
    (!("failure" in value) || failureValues.some((code) => code === value.failure)) &&
    (!("exitCode" in value) || value.exitCode === null || Number.isSafeInteger(value.exitCode)) &&
    (!("stdoutSummary" in value) || typeof value.stdoutSummary === "string") &&
    (!("stderrSummary" in value) || typeof value.stderrSummary === "string")
  );
}
export type PrivilegedResultFrame = PrivilegedResult & {
  readonly t: "privileged.result";
  readonly requestId: string;
};
export interface PrivilegedSessionFrame {
  readonly t: "privileged.session";
  readonly session: PrivilegedSessionView;
}
export function isPrivilegedResultFrame(f: unknown): f is PrivilegedResultFrame {
  if (!record(f) || f.t !== "privileged.result" || !validText(f.requestId, 128)) return false;
  const size = Object.keys(f).length;
  return f.ok === true
    ? size === 3 || (size === 4 && isPrivilegedSessionView(f.session))
    : f.ok === false && size === 4 && failureValues.some((code) => code === f.failure);
}
export function isPrivilegedSessionFrame(f: unknown): f is PrivilegedSessionFrame {
  return (
    record(f) &&
    f.t === "privileged.session" &&
    Object.keys(f).length === 2 &&
    isPrivilegedSessionView(f.session) &&
    !("stdoutSummary" in f.session) &&
    !("stderrSummary" in f.session)
  );
}
