export type PermissionCommandCategory = "read_only" | "edit" | "network" | "execute" | "mcp";

const GENERIC_TOOL_NAMES = new Set([
  "terminal",
  "bash",
  "sh",
  "zsh",
  "shell",
  "exec_command",
  "run_command",
  "command",
  "tool",
  "unknown",
]);

const MAX_TOOL_NAME_LEN = 40;
const MAX_SUMMARY_LEN = 500;

/**
 * Regex matching a leading `cd "<worktree>" && ` or `cd '<worktree>' && ` or `cd <worktree> && `
 * targeting an AnyProjects worktree path (`.../anyprojects/worktrees/<proj>/<thread>`).
 */
const GENERIC_WORKTREE_CD_PREFIX_RE =
  /^cd\s+(?:"[^"\n]*\/anyprojects\/worktrees\/[^/"\n]+\/[^/"\n]+\/?"|'[^'\n]*\/anyprojects\/worktrees\/[^/'\n]+\/[^/'\n]+\/?'|[^\s;&|]*\/anyprojects\/worktrees\/[^\s;&|/]+\/[^\s;&|/]+\/?)\s*(?:&&|;)\s*/i;

/**
 * Regex matching repetitive leading `export PATH=$HOME/.local/share/mise/...:$PATH; ` setup noise.
 */
const MISE_PATH_EXPORT_PREFIX_RE =
  /^(?:export\s+PATH=["']?(?:\$HOME|~)[^;&\n]*?(?:mise|nvm|fnm|volta|asdf)[^;&\n]*?["']?\s*(?:&&|;)\s*)+/i;

/**
 * Detects empty placeholder summaries produced by ACP adapters before `tool_call_update` arrives
 * (e.g. `Terminal: {}`, `Task: {}`, `{}`).
 */
export function isPlaceholderToolSummary(toolName: string, inputSummary: string): boolean {
  const trimmed = inputSummary.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (trimmed === "{}" || trimmed === "null" || trimmed === "undefined") {
    return true;
  }
  if (trimmed.toLowerCase() === toolName.trim().toLowerCase()) {
    return true;
  }
  if (/^[A-Za-z0-9_.\-/ ]+:\s*\{\s*\}$/.test(trimmed)) {
    return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips redundant `cd "<worktree>" && ` and repeated Node version manager PATH export prefixes
 * so the real command starts at character 0 in timelines and permission approval cards.
 */
export function stripRedundantWorktreePrefix(
  commandText: string,
  worktreePath?: string | null,
): { readonly command: string; readonly strippedPrefix: boolean } {
  let current = commandText;
  let strippedPrefix = false;

  const trimmedWt = worktreePath?.trim().replace(/\/+$/, "");
  if (trimmedWt) {
    const escapedWt = escapeRegExp(trimmedWt);
    const exactPrefixRe = new RegExp(
      `^cd\\s+(?:"${escapedWt}\\/?"|'${escapedWt}\\/?'|${escapedWt}\\/?)\\s*(?:&&|;)\\s*`,
    );
    const next = current.replace(exactPrefixRe, "");
    if (next !== current) {
      current = next;
      strippedPrefix = true;
    }
  }

  if (!strippedPrefix) {
    const next = current.replace(GENERIC_WORKTREE_CD_PREFIX_RE, "");
    if (next !== current) {
      current = next;
      strippedPrefix = true;
    }
  }

  const withoutPathExport = current.replace(MISE_PATH_EXPORT_PREFIX_RE, "");
  if (withoutPathExport !== current && withoutPathExport.trim().length > 0) {
    current = withoutPathExport;
    strippedPrefix = true;
  }

  return { command: current, strippedPrefix };
}

/**
 * Compacts long sequences of leading `../` segments (common when Antigravity prints paths relative
 * to a deeply nested worktree) into readable `…/` prefixes.
 */
export function normalizeRelativeDotDotNoise(text: string): string {
  return text.replace(/(?:\.\.\/){3,}/g, "…/");
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen)}…`;
}

function extractCommandStringFromRawInput(rawInput: unknown): string | null {
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return null;
  }
  const rec = rawInput as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function isRawCommandUsedAsToolName(toolName: string): boolean {
  if (toolName.length > MAX_TOOL_NAME_LEN) {
    return true;
  }
  return /[\r\n;|&`$]/.test(toolName) || (toolName.includes(" ") && !toolName.startsWith("MCP "));
}

function summarizeRawInputForDisplay(
  title: string,
  rawInput: unknown,
  worktreePath?: string | null,
): string {
  const extractedCmd = extractCommandStringFromRawInput(rawInput);
  const titleTrimmed = title.trim();
  const titleIsGeneric =
    titleTrimmed.length === 0 || GENERIC_TOOL_NAMES.has(titleTrimmed.toLowerCase());

  if (extractedCmd) {
    const cleaned = normalizeRelativeDotDotNoise(
      stripRedundantWorktreePrefix(extractedCmd, worktreePath).command,
    );
    if (titleIsGeneric || titleTrimmed === extractedCmd) {
      return truncateText(cleaned, MAX_SUMMARY_LEN);
    }
    const cleanedTitle = normalizeRelativeDotDotNoise(
      stripRedundantWorktreePrefix(titleTrimmed, worktreePath).command,
    );
    return truncateText(cleanedTitle || cleaned, MAX_SUMMARY_LEN);
  }

  if (rawInput === undefined || rawInput === null) {
    return truncateText(
      normalizeRelativeDotDotNoise(
        stripRedundantWorktreePrefix(titleTrimmed, worktreePath).command,
      ),
      MAX_SUMMARY_LEN,
    );
  }

  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const keys = Object.keys(rawInput as Record<string, unknown>);
    if (keys.length === 0) {
      return truncateText(
        normalizeRelativeDotDotNoise(
          stripRedundantWorktreePrefix(titleTrimmed, worktreePath).command,
        ),
        MAX_SUMMARY_LEN,
      );
    }
  }

  try {
    const json = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
    const trimmedJson = truncateText(normalizeRelativeDotDotNoise(json), MAX_SUMMARY_LEN);
    if (!titleTrimmed) {
      return trimmedJson;
    }
    const cleanedTitle = normalizeRelativeDotDotNoise(
      stripRedundantWorktreePrefix(titleTrimmed, worktreePath).command,
    );
    return truncateText(`${cleanedTitle}: ${trimmedJson}`, MAX_SUMMARY_LEN);
  } catch {
    return truncateText(normalizeRelativeDotDotNoise(titleTrimmed || "tool_call"), MAX_SUMMARY_LEN);
  }
}

/**
 * Normalizes tool names and input summaries so timelines never render raw multi-hundred-character
 * shell commands as tool headings, excessive `../../../../` prefixes, or `Terminal: {}` noise
 * when a command string is available.
 */
export function normalizeToolCallDisplay(params: {
  readonly toolName: string;
  readonly title?: string | null;
  readonly toolKind: string;
  readonly rawInput?: unknown;
  readonly worktreePath?: string | null;
}): { readonly toolName: string; readonly inputSummary: string } {
  const rawName = params.toolName.trim() || "tool";
  const rawTitle = (params.title ?? "").trim();

  if (isRawCommandUsedAsToolName(rawName)) {
    const normalizedName =
      params.toolKind === "execute"
        ? "exec_command"
        : rawName.split(/[\s;&|\r\n]+/)[0]?.slice(0, 32) || "tool";
    const preferredText =
      rawTitle.length > 0 && !GENERIC_TOOL_NAMES.has(rawTitle.toLowerCase()) ? rawTitle : rawName;
    const stripped = stripRedundantWorktreePrefix(preferredText, params.worktreePath).command;
    return {
      toolName: normalizedName,
      inputSummary: truncateText(normalizeRelativeDotDotNoise(stripped), MAX_SUMMARY_LEN),
    };
  }

  const inputSummary = summarizeRawInputForDisplay(rawTitle, params.rawInput, params.worktreePath);
  return {
    toolName: rawName,
    inputSummary: inputSummary || rawName,
  };
}

/**
 * Heuristic read-only command detector strictly for visual badge display in permission cards.
 * NEVER use this for security policy or auto-approval decisions.
 */
function isDisplayReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }
  // Any redirection, subshell, or known mutating/exec command disqualifies the read-only badge.
  if (
    /[>]|<<|\$\(|`|\b(?:rm|mv|cp|chmod|chown|touch|mkdir|tee|dd|kill|pkill|curl|wget|npm|pnpm|npx|node|python|python3|ruby|perl|sh|bash|zsh)\b/.test(
      trimmed,
    )
  ) {
    return false;
  }
  const segments = trimmed.split(/\s*(?:\|\||&&|\||;)\s*/).filter(Boolean);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((rawSeg) => {
    const seg = rawSeg.trim();
    if (/^find\b/.test(seg)) {
      return !/\s(?:-(?:delete|exec|execdir|ok|okdir|fls)|-fprint[0f]?)\b/.test(seg);
    }
    if (/^sed\s+-n\b/.test(seg)) {
      return !/(?:^|\s)(?:-i|--in-place)\b/.test(seg);
    }
    if (/^awk\b/.test(seg)) {
      return !/\b(?:system|getline)\b/.test(seg);
    }
    if (/^git\s+branch\b/.test(seg)) {
      return /^git\s+branch(?:\s+(?:--show-current|--list|-a|--all|-r|--remotes|-v|-vv))*$/.test(
        seg,
      );
    }
    if (/^git\s+tag\b/.test(seg)) {
      return /^git\s+tag(?:\s+(?:-l|--list))?$/.test(seg);
    }
    return /^(?:ls|cat|head|tail|wc|pwd|echo|printf|which|type|stat|file|diff|rg|grep|egrep|fgrep|git\s+(?:status|diff|log|show|rev-parse|ls-files|ls-remote|for-each-ref|range-diff|grep))\b/.test(
      seg,
    );
  });
}

/**
 * Formats a permission `inputSummary` for compact, scan-friendly display in approval cards:
 * strips redundant worktree `cd` prefixes, collapses `../../../` noise, and returns a
 * display-only category label.
 */
export function formatCompactPermissionCommand(
  inputSummary: string,
  worktreePath?: string | null,
): {
  readonly primaryCommand: string;
  readonly fullSummary: string;
  readonly category: PermissionCommandCategory;
  readonly hadPrefixStripped: boolean;
} {
  const fullSummary = inputSummary;
  const trimmed = inputSummary.trim();

  if (trimmed.startsWith("[MCP:") || /^MCP Tool\b/i.test(trimmed)) {
    return {
      primaryCommand: normalizeRelativeDotDotNoise(trimmed),
      fullSummary,
      category: "mcp",
      hadPrefixStripped: false,
    };
  }

  // Prefer the actual JSON `command` field when `summarizeInput` appends `: {"command":"..."}`.
  let candidate = trimmed;
  let hadPrefixStripped = false;
  const jsonTailIdx = candidate.indexOf(': {"command":');
  if (jsonTailIdx > 0) {
    const titlePart = candidate.slice(0, jsonTailIdx).trim();
    const jsonPart = candidate.slice(jsonTailIdx + 2).trim();
    let parsedCmd: string | null = null;
    try {
      const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
      if (typeof parsed["command"] === "string" && parsed["command"].trim().length > 0) {
        parsedCmd = parsed["command"].trim();
      }
    } catch {
      // Keep original summary intact when JSON cannot be parsed.
    }
    if (parsedCmd !== null) {
      candidate = parsedCmd;
      hadPrefixStripped = titlePart !== parsedCmd;
    }
  }

  const stripped = stripRedundantWorktreePrefix(candidate, worktreePath);
  if (stripped.strippedPrefix) {
    hadPrefixStripped = true;
  }
  const primaryCommand = normalizeRelativeDotDotNoise(stripped.command.trim() || trimmed);

  let category: PermissionCommandCategory = "execute";
  if (/^(?:Write|Edit|MultiEdit|Patch|NotebookEdit)\b/i.test(primaryCommand)) {
    category = "edit";
  } else if (
    /^https?:\/\//i.test(primaryCommand) ||
    /\b(?:curl|wget|fetch|github\.com|git\s+(?:fetch|pull|push|clone))\b/i.test(primaryCommand)
  ) {
    category = "network";
  } else if (isDisplayReadOnlyShellCommand(primaryCommand)) {
    category = "read_only";
  }

  return {
    primaryCommand,
    fullSummary,
    category,
    hadPrefixStripped,
  };
}
