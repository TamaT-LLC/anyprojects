import type { ArenaPreviewResult, TimelineItem, ToolCallItem } from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";
import { isLoopbackHostname } from "./remote-auth.js";

export type PreviewSource = Exclude<ArenaPreviewResult, { kind: "unavailable" }>;
export type PreviewMode = "fit" | "desktop" | "mobile";
export type ObservePreviews = (
  arenaId: string,
  receive: (results: readonly ArenaPreviewResult[]) => void,
) => () => void;

export function isLocalPreviewConnection(
  wsUrl: string,
  page?: { hostname: string; protocol: string },
): boolean {
  try {
    const url = new URL(wsUrl);
    return (
      (url.protocol === "ws:" || url.protocol === "wss:") &&
      isLoopbackHostname(url.hostname) &&
      // Match the preview document's frame-ancestors allowlist. Browsers do
      // not accept IPv6 literals in this CSP directive.
      (!page ||
        page.protocol === "file:" ||
        ((page.protocol === "http:" || page.protocol === "https:") &&
          (page.hostname === "127.0.0.1" || page.hostname === "localhost")))
    );
  } catch {
    return false;
  }
}

const PREVIEW_URL_RE = /^http:\/\/[0-9a-f]{32}\.localhost:[1-9]\d{0,4}\/$/;
// 親 CSP の frame-src では IPv6 リテラルを表現できないため、手入力でも許可しない。
const LOCAL_APP_URL_RE = /^https?:\/\/(?:(?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1):\d+(?:\/|$)/i;
const EXEC_TOOL_KIND_RE = /^(exec|execute|shell|bash|terminal|run_command)$/i;
const EXEC_PREFIX_RE = /^(?:exec|execute|run|shell|bash|terminal):\s*/i;
const SHELL_WRAP_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-[lc]*c\s+["']?/;
const CD_PREFIX_RE = /^cd\s+[^\s;&|]+\s*&&\s*/;
const ENV_PREFIX_RE = /^(?:\w+=[^\s]+\s+)*/;
const TEST_CMD_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:(?:--filter|-F|--workspace|-w)\s+\S+\s+)?(?:run\s+)?(?:test|check|typecheck|lint)|(?:(?:npx|pnpm(?: exec)?|yarn|bunx)\s+)?(?:vitest|jest|playwright test|tsc --noEmit)|(?:python3? -m )?pytest|go test|cargo test|node --test)(?=$|[\s"';&:])/i;

const IMAGE_DATA_RE = /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i;
function validSource(entry: Record<string, unknown>) {
  if (entry.url !== undefined)
    return (
      entry.srcdoc === undefined &&
      entry.dataUrl === undefined &&
      typeof entry.url === "string" &&
      PREVIEW_URL_RE.test(entry.url) &&
      Number(entry.url.split(":")[2]?.slice(0, -1)) <= 65535
    );
  const site = entry.kind === "site";
  const value = site ? entry.srcdoc : entry.dataUrl;
  const limit = 4 * 1024 * 1024;
  return (
    (site ? entry.dataUrl : entry.srcdoc) === undefined &&
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= limit &&
    (site ? new TextEncoder().encode(value).length <= limit : IMAGE_DATA_RE.test(value))
  );
}

/** Keep untrusted WS values out of iframe src, even on a local connection. */
export function isPreviewResult(value: unknown): value is ArenaPreviewResult {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.threadId !== "string") return false;
  if (entry.kind === "unavailable") {
    return (
      entry.reason === "too-large" ||
      entry.reason === "build" ||
      entry.reason === "missing" ||
      entry.reason === "unreadable" ||
      entry.reason === "no-worktree"
    );
  }
  return (
    (entry.kind === "site" || entry.kind === "image") &&
    validSource(entry) &&
    typeof entry.modifiedAt === "number" &&
    Number.isFinite(entry.modifiedAt) &&
    typeof entry.entry === "string" &&
    entry.entry.length <= 120
  );
}

/** Only a user can attach their own local development server, never worker text. */
export function localAppUrl(input: string, reserved: readonly string[]): string | null {
  try {
    const trimmed = input.trim();
    const url = new URL(trimmed);
    if (
      !LOCAL_APP_URL_RE.test(trimmed) ||
      !isLoopbackHostname(url.hostname) ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      reserved.some((address) => address && new URL(address).port === url.port)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export function previewGeometry(mode: PreviewMode, available: number, height: number) {
  const width = mode === "desktop" ? 1280 : mode === "mobile" ? 390 : available;
  const scale = width > 0 ? Math.min(1, available / width) : 1;
  return { width, height: Math.round(height / (scale || 1)), scale };
}

export function scrollRatio(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const event = data as Record<string, unknown>;
  return event.type === "anyprojects.preview.scroll" &&
    typeof event.ratio === "number" &&
    Number.isFinite(event.ratio) &&
    event.ratio >= 0 &&
    event.ratio <= 1
    ? event.ratio
    : null;
}

// ACP tools usually report a short title followed by a JSON object. Only look at
// the executable position of the command, never descriptions or arbitrary arguments.
function checkCommand(input: string): string | undefined {
  let command = input.trim();
  const start = command.indexOf("{");
  if (start >= 0) {
    try {
      const payload = JSON.parse(command.slice(start)) as Record<string, unknown>;
      const raw = payload.command ?? payload.cmd;
      if (typeof raw === "string") command = raw;
      else if (Array.isArray(raw) && raw.every((part) => typeof part === "string"))
        command = raw.join(" ");
      else return;
    } catch {
      return;
    }
  } else {
    command = command.replace(EXEC_PREFIX_RE, "");
  }
  const executable = command
    .trim()
    .replace(SHELL_WRAP_RE, "")
    .replace(CD_PREFIX_RE, "")
    .replace(ENV_PREFIX_RE, "");
  return TEST_CMD_RE.test(executable) ? command.trim() : undefined;
}

export function recordedChecks(
  items: readonly TimelineItem[],
  threadId: string,
  turnId: string | undefined,
): ToolCallItem[] {
  // A completed command is evidence of an attempt, not proof that its assertions passed.
  if (!turnId) return [];
  const checks: ToolCallItem[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (
      item?.kind !== "toolCall" ||
      item.threadId !== threadId ||
      item.turnId !== turnId ||
      !EXEC_TOOL_KIND_RE.test(item.toolKind)
    )
      continue;
    const command = checkCommand(item.inputSummary);
    if (command) checks.push({ ...item, inputSummary: command });
  }
  return checks;
}

export function previewUnavailableMessage(result: ArenaPreviewResult | undefined): string {
  if (result?.kind !== "unavailable") return tr("Couldn’t open this preview.");
  switch (result.reason) {
    case "build":
      return tr("This app needs a web build.");
    case "missing":
      return tr("No preview file found.");
    case "no-worktree":
      return tr("No separate workspace is available.");
    case "too-large":
      return tr("This preview is too large to stream over a remote connection.");
    case "unreadable":
      return tr("Couldn’t read the preview files.");
  }
}
