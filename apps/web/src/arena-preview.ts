import type { ArenaPreviewResult, TimelineItem, ToolCallItem } from "@anyprojects/contracts";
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

/** Keep untrusted WS values out of iframe src, even on a local connection. */
export function isPreviewResult(value: unknown): value is ArenaPreviewResult {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.threadId !== "string") return false;
  if (entry.kind === "unavailable") {
    return (
      entry.reason === "build" ||
      entry.reason === "missing" ||
      entry.reason === "unreadable" ||
      entry.reason === "no-worktree"
    );
  }
  return (
    (entry.kind === "site" || entry.kind === "image") &&
    typeof entry.url === "string" &&
    /^http:\/\/[0-9a-f]{32}\.localhost:[1-9]\d{0,4}\/$/.test(entry.url) &&
    Number(entry.url.split(":")[2]?.slice(0, -1)) <= 65535 &&
    typeof entry.modifiedAt === "number" &&
    Number.isFinite(entry.modifiedAt) &&
    typeof entry.entry === "string" &&
    entry.entry.length <= 120
  );
}

/** Only a user can attach their own local development server, never worker text. */
export function localAppUrl(input: string, reserved: readonly string[]): string | null {
  try {
    const url = new URL(input.trim());
    if (
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:\/|$)/i.test(input.trim()) ||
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
    command = command.replace(/^(?:exec|execute|run|shell|bash|terminal):\s*/i, "");
  }
  const executable = command
    .trim()
    .replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-[lc]*c\s+["']?/, "")
    .replace(/^cd\s+[^\s;&|]+\s*&&\s*/, "")
    .replace(/^(?:\w+=[^\s]+\s+)*/, "");
  return /^(?:(?:npm|pnpm|yarn|bun)\s+(?:(?:--filter|-F|--workspace|-w)\s+\S+\s+)?(?:run\s+)?(?:test|check|typecheck|lint)|(?:(?:npx|pnpm(?: exec)?|yarn|bunx)\s+)?(?:vitest|jest|playwright test|tsc --noEmit)|(?:python3? -m )?pytest|go test|cargo test|node --test)(?=$|[\s"';&:])/i.test(
    executable,
  )
    ? command.trim()
    : undefined;
}

export function recordedChecks(
  items: readonly TimelineItem[],
  threadId: string,
  turnId: string | undefined,
): ToolCallItem[] {
  // A completed command is evidence of an attempt, not proof that its assertions passed.
  if (!turnId) return [];
  const checks: ToolCallItem[] = [];
  for (const item of items) {
    if (
      item.kind !== "toolCall" ||
      item.threadId !== threadId ||
      item.turnId !== turnId ||
      !/^(exec|execute|shell|bash|terminal|run_command)$/i.test(item.toolKind)
    )
      continue;
    const command = checkCommand(item.inputSummary);
    if (command) checks.push({ ...item, inputSummary: command });
  }
  return checks;
}

export function previewUnavailableMessage(result: ArenaPreviewResult | undefined): string {
  if (result?.kind !== "unavailable") return "Couldn’t open this preview.";
  switch (result.reason) {
    case "build":
      return "This app needs a web build.";
    case "missing":
      return "No preview file found.";
    case "no-worktree":
      return "No separate workspace is available.";
    case "unreadable":
      return "Couldn’t read the preview files.";
  }
}
