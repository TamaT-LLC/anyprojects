import { normalizeHtmlArtifactTitle } from "./html-artifact.js";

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

function toolInputRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      // 分割通知中の JSON も引数として扱い、内蔵ツールの未完成の本文を表示しない。
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface ToolDisplaySource {
  readonly hasExplicitToolName?: boolean;
  readonly mcpServer?: string | undefined;
}

const HTML_TOOL = /^(?:mcp__anyprojects__|anyprojects[./:])?present_(?:html|interactive)$/;
const HTML_TITLE =
  /^(?:mcp__anyprojects__|anyprojects[./:]\s*)?present_(?:html|interactive)(?:$|[\s(:{])/;
const MCP_TOOL_KEYS = ["tool", "name", "ToolName", "toolName"];
const MCP_SERVER_KEYS = ["ServerName", "serverName", "server_name", "server", "mcpServer"];
const MCP_ARGUMENT_KEYS = ["arguments", "Arguments", "args", "input"];

type InputField = [string, unknown];
const DESTINATION_KEY = /^(?:to|cc|bcc|recipients?|destination|url|path|file_path|command|cmd)$/i;

function isHtmlWrapperField([key, value]: InputField): boolean {
  if (MCP_SERVER_KEYS.includes(key)) return value === "anyprojects";
  return MCP_TOOL_KEYS.includes(key) && typeof value === "string" && HTML_TOOL.test(value);
}

// 通常のツールの name や tool は利用者の引数。呼び出し先として読むのは既知のラッパーだけ。
function isHtmlPresentation(
  name: string,
  title: string,
  source: ToolDisplaySource,
  wrapper: InputField[],
): boolean {
  const server = source.mcpServer?.trim();
  if (server && server !== "anyprojects") return false;
  const placeholder = !name || name === "unknown" || name === "tool";
  const explicit = source.hasExplicitToolName ?? !placeholder;
  if (!explicit) return HTML_TITLE.test(placeholder ? title : name);
  if (name === "call_mcp_tool") {
    return (
      wrapper.some(([key]) => MCP_TOOL_KEYS.includes(key)) && wrapper.every(isHtmlWrapperField)
    );
  }
  return HTML_TOOL.test(name);
}

// HTML 本文がツール名やラッパーの表示用属性にも転記される場合がある。
// ツール名は前後の空白を除去済みの場合があるが、サイズは元の本文で計算する。
function htmlBodyRedactor(html: string) {
  const body = html.trim();
  let escaped: string | undefined;
  return (value: string) => {
    if (!body || value.length < body.length) return value;
    escaped ??= JSON.stringify(body).slice(1, -1);
    const redacted = value.replaceAll(body, "…");
    return escaped === body ? redacted : redacted.replaceAll(escaped, "…");
  };
}

// ツール名の同定と本文の非表示は別々に判定する。権限や信頼度の判断には使わない。
export function htmlToolDisplay(
  rawName: string,
  rawTitle: string,
  rawInput: unknown,
  source: ToolDisplaySource = {},
): { toolName: string; inputSummary: string } | null {
  const raw = toolInputRecord(rawInput);
  const argumentKey =
    raw && typeof raw["html"] !== "string"
      ? MCP_ARGUMENT_KEYS.find((key) => raw[key] != null)
      : undefined;
  const nested = raw && argumentKey ? toolInputRecord(raw[argumentKey]) : undefined;
  const args = nested ?? raw ?? {};
  const wrapper = nested && raw ? Object.entries(raw).filter(([key]) => key !== argumentKey) : [];
  const html = args["html"];
  const server = source.mcpServer?.trim();
  const named =
    (raw !== undefined ||
      rawInput == null ||
      (source.hasExplicitToolName !== false && HTML_TOOL.test(rawName))) &&
    isHtmlPresentation(rawName, rawTitle, source, wrapper);
  const conflictingTitle = HTML_TITLE.test(rawTitle.trim());
  if (typeof html !== "string" && !named && !conflictingTitle && !HTML_TOOL.test(rawName))
    return null;

  const internalSummary = !rawName && server === "anyprojects" && wrapper.every(isHtmlWrapperField);
  const interactive =
    (internalSummary && typeof args["fieldsJson"] === "string") ||
    (named &&
      (rawName === "call_mcp_tool"
        ? wrapper.some(
            ([key, value]) =>
              MCP_TOOL_KEYS.includes(key) && String(value).endsWith("present_interactive"),
          )
        : /present_interactive(?:$|[\s(:{])/.test(
            rawName && rawName !== "unknown" && rawName !== "tool" ? rawName : rawTitle,
          )));
  const fields = Object.entries(args).filter(
    ([key]) => key !== "html" && key !== "title" && !(interactive && key === "fieldsJson"),
  );
  const title = normalizeHtmlArtifactTitle(args["title"]) || "HTML";
  const summary =
    typeof html === "string" ? `${title} (${new TextEncoder().encode(html).length} B)` : title;
  // 名前なしで内蔵サーバーの要約だけを作る場合も、重複するラッパー表記を除く。
  // 追加の引数があれば、タイトルとサイズだけに短縮してはいけない。
  if (
    (named || internalSummary) &&
    fields.every(([key]) => interactive && key === "surfaceId") &&
    wrapper.every(isHtmlWrapperField)
  ) {
    return {
      toolName: named ? (interactive ? "present_interactive" : "present_html") : "unknown",
      inputSummary: summary,
    };
  }

  const redactBody = htmlBodyRedactor(typeof html === "string" ? html : "");
  let toolName = rawName;
  if (
    !/^[\w./:-]+$/.test(rawName) &&
    (/\{[^{}]*:/.test(rawName) || redactBody(rawName) !== rawName)
  ) {
    toolName = "unknown";
  } else if (server && server !== "anyprojects" && HTML_TOOL.test(rawName)) {
    toolName = `${server}/${rawName}`;
  } else if (source.hasExplicitToolName === false && HTML_TITLE.test(rawName)) {
    toolName = "unknown";
  }

  // 例: Edit の表示タイトルだけが present_html でも、実際の操作とパスを先頭に出す。
  if (typeof html !== "string" && !interactive) {
    const input = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
    return {
      toolName,
      inputSummary: truncateText([toolName, input].filter(Boolean).join(" · "), MAX_SUMMARY_LEN),
    };
  }

  // 内側の同名フィールドで呼び出し先を上書きせず、説明文より先に操作と宛先を示す。
  const details: string[] = [];
  if (
    server &&
    server !== "anyprojects" &&
    !wrapper.some(([key, value]) => MCP_SERVER_KEYS.includes(key) && value === server)
  ) {
    details.push(`[MCP: ${server}]`);
  }
  if ((conflictingTitle || fields.length > 0) && toolName && toolName !== "unknown")
    details.push(toolName);
  fields.sort(([a], [b]) => Number(DESTINATION_KEY.test(b)) - Number(DESTINATION_KEY.test(a)));
  const target = ([key]: InputField) =>
    MCP_SERVER_KEYS.includes(key) || MCP_TOOL_KEYS.includes(key);
  for (const entries of [
    wrapper.filter(target),
    fields,
    wrapper.filter((entry) => !target(entry)),
  ]) {
    if (!entries.length) continue;
    details.push(
      JSON.stringify(Object.fromEntries(entries), (key, value) => {
        if (key === "html") return undefined;
        if (typeof value === "string" && value.includes("<")) return redactBody(value);
        return value;
      }),
    );
  }
  return {
    toolName,
    inputSummary: truncateText([...details, summary].join(" · "), MAX_SUMMARY_LEN),
  };
}

/**
 * Normalizes tool names and input summaries so timelines never render raw multi-hundred-character
 * shell commands as tool headings, excessive `../../../../` prefixes, or `Terminal: {}` noise
 * when a command string is available.
 */
export function normalizeToolCallDisplay(
  params: ToolDisplaySource & {
    readonly toolName: string;
    readonly title?: string | null;
    readonly toolKind: string;
    readonly rawInput?: unknown;
    readonly worktreePath?: string | null;
  },
): { readonly toolName: string; readonly inputSummary: string } {
  const rawName = params.toolName.trim() || "tool";
  const rawTitle = (params.title ?? "").trim();

  const html = htmlToolDisplay(rawName, rawTitle, params.rawInput, params);
  if (html) return html;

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

const ESC = "\x1b";
const BEL = "\x07";
const ANSI_OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const ANSI_CSI = new RegExp(`(?:${ESC}\\[|\x9b)[0-?]*[ -/]*[@-~]`, "g");
const SECRET_FIELD =
  /(?:^|[^a-z0-9])(?:(?:auth|api|access|refresh)?tokens?|secrets?|(?:pg)?passwords?|passwd|(?:mysql|db)[_-]?(?:pwd|pass)|(?:api|private|access|encryption|signing|master|auth)[_-]?keys?|authorization|cookie|credentials?|database[_-]?url)(?:$|[^a-z0-9])/i;

function isSecretField(key: string): boolean {
  const words = key.replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, "_");
  return SECRET_FIELD.test(words) && !/^(?:token[_-](?:count|usage)|max[_-]tokens)$/i.test(words);
}

const MASK = "[REDACTED]";
const MAX_OUTPUT_LEN = 1800;
const OUTPUT_FIELDS = [
  "error",
  "stderr",
  "reason",
  "message",
  "text",
  "content",
  "stdout",
  "output",
];

function toolOutputText(value: unknown, depth = 0): string {
  if (value == null || depth > 12) return "";
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("{") && text.endsWith("}")) {
      try {
        return toolOutputText(JSON.parse(text), depth + 1);
      } catch {
        return text;
      }
    }
    return text;
  }
  if (value instanceof Error) return value.message;
  if (Array.isArray(value)) {
    return value
      .map((item) => toolOutputText(item, depth + 1))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof value !== "object") return String(value);

  const record = value as Record<string, unknown>;
  if (record["type"] === "image" || record["type"] === "audio") return "";
  if (record["type"] === "diff") {
    const path = record["path"];
    return typeof path === "string" && path.trim() ? `diff: ${path.trim()}` : "";
  }
  if (record["type"] === "terminal") {
    return toolOutputText(record["output"], depth + 1) || toolOutputText(record["text"], depth + 1);
  }
  const fields = OUTPUT_FIELDS.filter((key) => Object.hasOwn(record, key));
  if (fields.length) {
    const parts = new Set<string>();
    for (const key of fields) {
      const text = toolOutputText(record[key], depth + 1);
      if (!text) continue;
      // 長い標準出力で標準エラー末尾の診断が押し出されないようにする。
      if ((key === "stdout" || key === "output") && parts.size) {
        const diagnostic = [...parts].join("\n");
        if (diagnostic.length + 1 + text.length > MAX_OUTPUT_LEN) return diagnostic;
      }
      parts.add(text);
    }
    if (!parts.size && typeof record["exitCode"] === "number" && record["exitCode"] !== 0) {
      return `exit ${record["exitCode"]}`;
    }
    return [...parts].join("\n");
  }
  if (!Object.keys(record).length) return "";
  try {
    return JSON.stringify(record, (key, item) => {
      if (isSecretField(key)) return MASK;
      // JSON のエスケープで引用符の境界が失われる前に、引数などの文字列もマスクする。
      return typeof item === "string" ? cleanToolOutput(item) : item;
    });
  } catch {
    return "";
  }
}

const assignmentPrefix =
  /(?<![\w.-])(?:--([\w-]+)(?:[ \t]*=[ \t]*|[ \t]+)|([\w.-]+)["']?[ \t]*[:=][ \t]*)/g;

// 破棄行では引用符の対応を仮定せず、値の内側に見える候補も検査する。
export function hasQuotedSecret(text: string): boolean {
  for (const match of text.matchAll(assignmentPrefix)) {
    const quote = text[match.index + match[0].length];
    if ((quote === '"' || quote === "'") && isSecretField(match[1] ?? match[2] ?? "")) return true;
  }
  return false;
}

// 行単位の出力でも maskAssignments と同じ秘密フィールドを追跡する。
export function unclosedSecretQuote(text: string, open?: "'" | '"'): "'" | '"' | undefined {
  let cursor = 0;
  function consume(quote: string) {
    while (cursor < text.length) {
      const char = text[cursor++];
      if (char === "\\") cursor++;
      else if (char === quote) return true;
    }
    return false;
  }
  if (open && !consume(open)) return open;
  for (const match of text.matchAll(assignmentPrefix)) {
    if (match.index < cursor) continue;
    const start = match.index + match[0].length;
    const quote = text[start];
    if ((quote !== '"' && quote !== "'") || !isSecretField(match[1] ?? match[2] ?? "")) continue;
    cursor = start + 1;
    if (!consume(quote)) return quote;
  }
}

// 値を先に読み飛ばすと、非機密の引数やログの中にある --token 等を見落とす。
function maskAssignments(text: string): string {
  const value = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s"',;&}]+/y;
  let result = "";
  let cursor = 0;
  for (const match of text.matchAll(assignmentPrefix)) {
    if (match.index < cursor || !isSecretField(match[1] ?? match[2] ?? "")) continue;
    const start = match.index + match[0].length;
    value.lastIndex = start;
    const found = value.exec(text);
    if (!found) continue;
    const quote = match[0].includes('"') ? '"' : "";
    result += text.slice(cursor, start) + quote + MASK + quote;
    cursor = value.lastIndex;
  }
  return result + text.slice(cursor);
}

// 途中で切った資格情報が末尾に残らないよう、必ず省略前に処理する。
export function cleanToolOutput(text: string): string {
  const cleaned = text
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\p{Cc}/gu, (char) => (char === "\n" || char === "\t" ? char : ""))
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      MASK,
    )
    .replace(
      /(\b(?:(?:proxy-)?authorization|(?:set-)?cookie)[ \t]*[:=][ \t]*)(?![ \t"])(?:[^"\n]|(?<==)"[^"\n]*")+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(^|[ \t])((?:-u|--user)(?:[ \t]+|=))(?:"[^":\n]*:[^"\n]*"|'[^':\n]*:[^'\n]*'|[^\s'":]*:[^\s"']+)/gm,
      "$1$2[REDACTED]",
    )
    .replace(/\bBearer[ \t]+[^\s"',;]+/gi, "Bearer [REDACTED]")
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@");
  // npm_config_token のようなキーを既知プレフィックスと誤認する前に値を伏せる。
  return maskAssignments(cleaned)
    .replace(
      /\b(?:(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|apd_|glpat-|npm_(?!config_|package_))[\w-]{8,}|[sr]k_(?:live|test)_[\w-]+)/g,
      MASK,
    )
    .replace(/\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{20,})/g, MASK)
    .trim();
}

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 3) / 2);
  return (
    text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "") +
    "\n…\n" +
    text.slice(-half).replace(/^[\uDC00-\uDFFF]/, "")
  );
}

export function summarizeToolOutput(
  rawOutput: unknown,
  content?: readonly unknown[],
  status: "completed" | "failed" | "cancelled" = "failed",
): string | null {
  const limit = status === "completed" ? 500 : MAX_OUTPUT_LEN;
  const raw = cleanToolOutput(toolOutputText(rawOutput));
  if (raw && status === "completed") return excerpt(raw, limit);
  const detail = cleanToolOutput(toolOutputText(content));
  if (raw && detail && raw !== detail) {
    // ACP は失敗理由だけを content に入れることがある。
    const detailExcerpt = excerpt(detail, limit / 2);
    return [excerpt(raw, limit - detailExcerpt.length - 1), detailExcerpt].join("\n");
  }
  return excerpt(raw || detail, limit) || null;
}
