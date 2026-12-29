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
const PREVIEW_ORIGIN_URL_RE = /^http:\/\/[0-9a-f]{32}\.localhost:([1-9]\d{0,4})(?:\/|$)/i;
const SAFE_MODEL3D_DATA_RE =
  /^data:(?:application\/(?:octet-stream|gltf-buffer)|image\/(?:png|jpeg|jpg|webp|gif|avif))(?:;[^,]*)?,/i;
const MODEL3D_ENTRY_DATA_RE = /^data:model\/gltf(?:-binary|\+json);base64,[a-z0-9+/=]+$/i;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;

function validPreviewOriginUrl(url: string): URL | null {
  const match = PREVIEW_ORIGIN_URL_RE.exec(url);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? null : parsed;
  } catch {
    return null;
  }
}

/**
 * Restricts Three.js GLTFLoader sub-resource requests so untrusted .gltf/.glb
 * models cannot trigger external, LAN, loopback-daemon, file:, or SVG/HTML fetches.
 */
export function resolveSafeModel3DResourceUrl(
  resourceUrl: string,
  entrySourceUrl: string,
): string | null {
  const trimmed = resourceUrl.trim();
  if (!trimmed) return null;
  if (/^blob:/i.test(trimmed)) return trimmed;
  if (trimmed === entrySourceUrl && MODEL3D_ENTRY_DATA_RE.test(trimmed)) return trimmed;
  if (SAFE_MODEL3D_DATA_RE.test(trimmed)) return trimmed;
  if (/^data:/i.test(trimmed)) return null;
  if (/^data:/i.test(entrySourceUrl.trim())) return null;

  const entryUrl = validPreviewOriginUrl(entrySourceUrl.trim());
  if (!entryUrl) return null;
  if (trimmed.startsWith("//")) return null;
  if (SCHEME_PREFIX_RE.test(trimmed)) {
    const candidate = validPreviewOriginUrl(trimmed);
    return candidate && candidate.origin === entryUrl.origin ? candidate.href : null;
  }
  try {
    const resolved = new URL(trimmed, entryUrl);
    if (resolved.origin !== entryUrl.origin || resolved.username || resolved.password) {
      return null;
    }
    return resolved.href;
  } catch {
    return null;
  }
}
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
const VIDEO_DATA_RE = /^data:video\/(?:mp4|webm|quicktime);base64,[a-z0-9+/=]+$/i;
const AUDIO_DATA_RE =
  /^data:audio\/(?:mpeg|wav|flac|ogg|mp4|x-m4a|aac|aiff|webm);base64,[a-z0-9+/=]+$/i;
const GLB_DATA_RE = /^data:model\/gltf-binary;base64,[a-z0-9+/=]+$/i;
const GLTF_DATA_RE = /^data:model\/gltf\+json;base64,[a-z0-9+/=]+$/i;
const INLINE_PAYLOAD_LIMIT = 4 * 1024 * 1024;
const TEXT_PREVIEW_LIMIT = 512 * 1024;
const DIAGRAM_PREVIEW_LIMIT = 256 * 1024;
const DATA_LANGUAGES = new Set(["json", "yaml", "toml", "xml", "sql", "text"]);

function validPreviewUrl(url: unknown): boolean {
  return (
    typeof url === "string" &&
    PREVIEW_URL_RE.test(url) &&
    Number(url.split(":")[2]?.slice(0, -1)) <= 65535
  );
}

function validUtf8Text(value: unknown, maxBytes: number): boolean {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxBytes &&
    !value.includes("\0") &&
    new TextEncoder().encode(value).length <= maxBytes
  );
}

function validUrlOrDataUrl(entry: Record<string, unknown>, dataRe: RegExp): boolean {
  if (entry.srcdoc !== undefined || entry.text !== undefined) return false;
  if (entry.url !== undefined) {
    return entry.dataUrl === undefined && validPreviewUrl(entry.url);
  }
  return (
    typeof entry.dataUrl === "string" &&
    entry.dataUrl.length > 0 &&
    entry.dataUrl.length <= INLINE_PAYLOAD_LIMIT &&
    dataRe.test(entry.dataUrl)
  );
}

function validSource(entry: Record<string, unknown>): boolean {
  switch (entry.kind) {
    case "site": {
      if (entry.dataUrl !== undefined || entry.text !== undefined) return false;
      if (entry.url !== undefined) {
        return entry.srcdoc === undefined && validPreviewUrl(entry.url);
      }
      return (
        typeof entry.srcdoc === "string" &&
        entry.srcdoc.length > 0 &&
        entry.srcdoc.length <= INLINE_PAYLOAD_LIMIT &&
        new TextEncoder().encode(entry.srcdoc).length <= INLINE_PAYLOAD_LIMIT
      );
    }
    case "image":
      return validUrlOrDataUrl(entry, IMAGE_DATA_RE);
    case "video":
      return validUrlOrDataUrl(entry, VIDEO_DATA_RE);
    case "audio":
      return validUrlOrDataUrl(entry, AUDIO_DATA_RE);
    case "model3d":
      if (entry.format !== "glb" && entry.format !== "gltf") return false;
      return validUrlOrDataUrl(entry, entry.format === "glb" ? GLB_DATA_RE : GLTF_DATA_RE);
    case "markdown":
      return (
        entry.url === undefined &&
        entry.srcdoc === undefined &&
        entry.dataUrl === undefined &&
        validUtf8Text(entry.text, TEXT_PREVIEW_LIMIT)
      );
    case "diagram":
      return (
        entry.url === undefined &&
        entry.srcdoc === undefined &&
        entry.dataUrl === undefined &&
        validUtf8Text(entry.text, DIAGRAM_PREVIEW_LIMIT)
      );
    case "table":
      return (
        (entry.format === "csv" || entry.format === "tsv") &&
        entry.url === undefined &&
        entry.srcdoc === undefined &&
        entry.dataUrl === undefined &&
        validUtf8Text(entry.text, TEXT_PREVIEW_LIMIT)
      );
    case "data":
      return (
        typeof entry.language === "string" &&
        DATA_LANGUAGES.has(entry.language) &&
        entry.url === undefined &&
        entry.srcdoc === undefined &&
        entry.dataUrl === undefined &&
        validUtf8Text(entry.text, TEXT_PREVIEW_LIMIT)
      );
    default:
      return false;
  }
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
