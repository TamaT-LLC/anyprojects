export const MAX_INHERITED_MCP_SERVERS = 512;
export type AntigravityMcpProfileMode = "default_user" | "managed_profile";
export type AntigravityMcpConfigState =
  | "missing"
  | "empty_zero_bytes"
  | "managed"
  | "custom"
  | "invalid";
export interface AntigravityMcpSourceServer {
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse" | "unknown";
  readonly disabled?: boolean;
  readonly reserved?: boolean;
}
export interface AntigravityMcpProfileStatus {
  readonly mode: AntigravityMcpProfileMode;
  readonly sourceState: "available" | "missing" | "empty_zero_bytes" | "invalid";
  readonly profileState: AntigravityMcpConfigState;
  readonly sourceServers: readonly AntigravityMcpSourceServer[];
  readonly inheritedServerNames: readonly string[];
  readonly customConfigProtected: boolean;
  readonly canUnlink: boolean;
}
export interface AntigravityMcpUpdate {
  readonly mode: AntigravityMcpProfileMode;
  readonly inheritedServerNames: readonly string[];
  readonly action?: "save" | "unlink";
}
export type AntigravityMcpRequest =
  | { readonly t: "requestAntigravityMcpStatus"; readonly requestId: string }
  | ({
      readonly t: "updateAntigravityMcpInheritance";
      readonly requestId: string;
    } & AntigravityMcpUpdate);
export interface AntigravityMcpResponse {
  readonly t: "antigravityMcpStatus";
  readonly requestId?: string;
  readonly status: AntigravityMcpProfileStatus;
  readonly error?: string;
}
export function isMcpProfileName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,127}$/u.test(name) &&
    name.trim() === name &&
    name !== "__proto__" &&
    name !== "constructor" &&
    name !== "prototype" &&
    !Object.hasOwn(Object.prototype, name)
  );
}

export interface McpServerReadiness {
  readonly name: string;
  readonly transport: AntigravityMcpSourceServer["transport"];
  readonly state: "preparing" | "ready" | "startup_error" | "admin_disabled" | "unknown";
  readonly detailCode?: "invalid_endpoint" | "unreachable" | "executable_unavailable" | "timeout";
}
export interface McpReadiness {
  readonly t: "mcpReadiness";
  readonly attempt: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly phase: "preparing" | "timed_out" | "ready" | "cleared";
  readonly servers: readonly McpServerReadiness[];
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly canContinue: boolean;
  readonly canRetry: boolean;
}
export interface ResolveMcpReadiness {
  readonly t: "resolveMcpReadiness";
  readonly attempt?: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly action: "retry" | "continue";
}
