import type { ThreadRole } from "./domain.js";
import { ALL_ENGINE_IDS, type EngineId } from "./engines.js";

const causes = [
  "user_denied",
  "auto_denied",
  "startup_failed",
  "execution_error",
  "unconfirmed",
] as const;
const reasons = [
  "deny_coordinator",
  "deny_secret",
  "deny_attachment_boundary",
  "read_only",
  "policy_denied",
] as const;
const kinds = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
];
export type ToolFailureCause = (typeof causes)[number];
export type ToolAutoDenyReason = (typeof reasons)[number];
export interface ToolFailureAttribution {
  readonly cause: ToolFailureCause;
  readonly policyReason?: ToolAutoDenyReason;
  readonly engine?: EngineId;
  readonly role?: ThreadRole;
  /** ACP の明示名のみ。表示タイトルからの補完は禁止。 */
  readonly toolName?: string;
  readonly toolKind?: string;
  readonly mcpServer?: string;
}

// 部分抽出すると引数や認証情報の断片が残るため、不正な値はフィールドごと除外する。
function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value) &&
    !/(?:ap[dl]_|sk[-_]|pk_|gh[pousr]_|github_pat_|glpat-|xox|npm_|aiza|ya29\.|akia|eyj|bearer|authorization|cookie|token|password|secret|api[_-]?key|[A-Za-z0-9]{32})/i.test(
      value,
    ) &&
    !/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(value)
  );
}

export function sanitizeToolAttribution(a: ToolFailureAttribution): ToolFailureAttribution {
  return {
    toolName: identifier(a.toolName) ? a.toolName : "unknown",
    cause: causes.includes(a.cause) ? a.cause : "unconfirmed",
    ...(a.cause === "auto_denied" && a.policyReason && reasons.includes(a.policyReason)
      ? { policyReason: a.policyReason }
      : {}),
    ...(a.engine && ALL_ENGINE_IDS.includes(a.engine) ? { engine: a.engine } : {}),
    ...(a.role && ["worker", "coordinator", "chat"].includes(a.role) ? { role: a.role } : {}),
    ...(a.toolKind && kinds.includes(a.toolKind) ? { toolKind: a.toolKind } : {}),
    ...(identifier(a.mcpServer) ? { mcpServer: a.mcpServer } : {}),
  };
}

export function formatSanitizedToolDiagnostic(input: {
  readonly attribution?: ToolFailureAttribution | null;
}): string {
  const a = sanitizeToolAttribution(input.attribution ?? { cause: "unconfirmed" });
  return [
    `cause: ${a.cause}`,
    a.policyReason && `reason: ${a.policyReason}`,
    a.engine && `engine: ${a.engine}`,
    a.role && `role: ${a.role}`,
    `toolName: ${a.toolName ?? "unknown"}`,
    a.toolKind && `classification: ${a.toolKind}`,
    a.mcpServer && `mcpServer: ${a.mcpServer}`,
  ]
    .filter(Boolean)
    .join("\n");
}
