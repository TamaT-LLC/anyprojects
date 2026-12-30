import { ALL_ENGINE_IDS, type EngineId } from "./engines.js";

export const ENGINE_LOGIN = {
  antigravity: "input",
  claude: "input",
  codex: "browser",
  grok: "browser",
} as const satisfies Partial<Record<EngineId, "input" | "browser">>;

export function supportsEngineLogin(engine: unknown): engine is keyof typeof ENGINE_LOGIN {
  return typeof engine === "string" && Object.hasOwn(ENGINE_LOGIN, engine);
}

export const ENGINE_ACCOUNT_LIMIT = 8;

export function isEngineAccountLabel(label: unknown): label is string {
  return (
    typeof label === "string" &&
    label.length > 0 &&
    label.length <= 48 &&
    label === label.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label) &&
    !label.includes("@") &&
    !/(?:^|\s)(?:\/|[a-z]:[\\/])/i.test(label)
  );
}

export type EngineAccountAction =
  | { kind: "create_account"; engine: EngineId; label: string }
  | { kind: "select_account"; engine: EngineId; accountId: string }
  | { kind: "rename_account"; engine: EngineId; accountId: string; label: string }
  | { kind: "delete_account"; engine: EngineId; accountId: string };

export type EngineAuthAction =
  | EngineAccountAction
  | { kind: "start"; engine: keyof typeof ENGINE_LOGIN }
  | { kind: "submit"; sessionId: string; input: string }
  | { kind: "cancel"; sessionId: string }
  | { kind: "resume" }
  | { kind: "logout"; engine: EngineId };

export type EngineLoginState =
  | "starting"
  | "awaiting_input"
  | "awaiting_browser"
  | "submitting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out";

export type EngineAuthFailure =
  | "invalid_account_label"
  | "account_limit_reached"
  | "account_not_found"
  | "account_update_failed"
  | "forbidden"
  | "unsupported"
  | "in_progress"
  | "engine_busy"
  | "daemon_draining"
  | "binary_unresolved"
  | "profile_dir_missing"
  | "unexpected_output"
  | "process_exited"
  | "not_authenticated"
  | "input_unavailable"
  | "logout_failed";

export interface EngineLoginView {
  readonly sessionId: string;
  readonly engine: EngineId;
  readonly state: EngineLoginState;
  readonly purpose: "engine_login";
  readonly hostName: string;
  readonly requestedBy: string;
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly authorizationUrl?: string;
  readonly userCode?: string;
  readonly failure?: EngineAuthFailure;
  readonly committed?: boolean;
  readonly verified?: boolean;
}

export interface EngineAuthResult {
  readonly ok: boolean;
  readonly failure?: EngineAuthFailure;
  readonly session?: EngineLoginView | null;
}

export function isEngineAuthAction(action: unknown): action is EngineAuthAction {
  if (!action || typeof action !== "object" || !("kind" in action)) return false;
  const size = Object.keys(action).length;
  switch (action.kind) {
    case "create_account":
    case "select_account":
    case "rename_account":
    case "delete_account": {
      if (!("engine" in action) || !ALL_ENGINE_IDS.some((id) => id === action.engine)) return false;
      const create = action.kind === "create_account";
      const rename = action.kind === "rename_account";
      if ((create || rename) && (!("label" in action) || !isEngineAccountLabel(action.label)))
        return false;
      if (
        !create &&
        (!("accountId" in action) ||
          typeof action.accountId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,64}$/.test(action.accountId) ||
          (action.kind !== "select_account" && action.accountId === "default"))
      )
        return false;
      return size === (rename ? 4 : 3);
    }
    case "start":
      return size === 2 && "engine" in action && supportsEngineLogin(action.engine);
    case "logout":
      return size === 2 && "engine" in action && ALL_ENGINE_IDS.some((id) => id === action.engine);
    case "resume":
      return size === 1;
    case "cancel":
    case "submit":
      return (
        "sessionId" in action &&
        typeof action.sessionId === "string" &&
        action.sessionId.length > 0 &&
        action.sessionId.length <= 128 &&
        (action.kind === "cancel"
          ? size === 2
          : size === 3 && "input" in action && typeof action.input === "string")
      );
    default:
      return false;
  }
}

export function isValidEngineInput(value: string): boolean {
  return /^[!-~]{1,8192}$/.test(value.trim());
}

const keys = new Set([
  "access_type",
  "client_id",
  "code_challenge",
  "code_challenge_method",
  "prompt",
  "redirect_uri",
  "response_type",
  "scope",
  "state",
]);

export function isEngineUserCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{2,62})[A-Za-z0-9]$/.test(value);
}

export function isEngineAuthorizationUrl(engine: EngineId, value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096) return false;
  switch (engine) {
    case "codex":
      return value === "https://auth.openai.com/codex/device";
    case "grok":
      return /^https:\/\/cursor\.com\/loginDeepControl\?challenge=[A-Za-z0-9_-]{43}&uuid=[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}&mode=login&redirectTarget=cli&surface=grok-build&supportsSelectedTeamLogin=true$/.test(
        value,
      );
    case "claude":
      return /^https:\/\/claude\.ai\/oauth\/authorize\?z-[A-Za-z0-9_-]{43}$/.test(value);
    case "antigravity":
      break;
    default:
      return false;
  }
  // URL の正規化で明示ポートや相対パスが消える前に照合する。
  if (
    !value.startsWith("https://accounts.google.com/o/oauth2/auth?") ||
    /[^!-~]|#|\\|%(?![\da-f]{2})/i.test(value)
  )
    return false;
  const raw = value.slice(value.indexOf("?") + 1);
  if (raw.startsWith("?") || raw.split("&").length !== keys.size) return false;
  const query = new URLSearchParams(raw);
  const seen = new Set<string>();
  for (const [key] of query) {
    if (!keys.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return (
    seen.size === keys.size &&
    query.get("response_type") === "code" &&
    query.get("code_challenge_method") === "S256" &&
    !!query.get("state")?.trim() &&
    !!query.get("code_challenge")?.trim()
  );
}
