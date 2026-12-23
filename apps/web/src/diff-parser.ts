export type DiffLineKind = "context" | "add" | "del" | "hunk" | "meta";

export interface ParsedDiffLine {
  readonly kind: DiffLineKind;
  readonly raw: string;
  readonly code: string;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
}

export interface HighlightedToken {
  readonly content: string;
  readonly color?: string;
}

export type HighlightedLines = readonly (readonly HighlightedToken[])[];

export type SupportedShikiLang =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "json"
  | "css"
  | "html"
  | "markdown"
  | "bash"
  | "python"
  | "rust"
  | "go"
  | "yaml"
  | "toml"
  | "sql"
  | "text";

export interface ShikiWorkerRequest {
  readonly id: number;
  readonly lang: SupportedShikiLang;
  readonly lines: readonly string[];
}

export interface ShikiWorkerResponse {
  readonly id: number;
  readonly tokens: HighlightedLines;
  readonly error?: string;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

const EXTENSION_TO_LANG: Readonly<Record<string, SupportedShikiLang>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  css: "css",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  shellscript: "bash",
  console: "bash",
  dockerfile: "bash",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  sqlite: "sql",
  postgres: "sql",
  postgresql: "sql",
};

export function resolveShikiLang(lang: string): SupportedShikiLang {
  const normalized = lang.trim().toLowerCase();
  if (!normalized) {
    return "text";
  }
  return Object.hasOwn(EXTENSION_TO_LANG, normalized)
    ? (EXTENSION_TO_LANG[normalized] ?? "text")
    : "text";
}

export function detectShikiLang(filePath: string): SupportedShikiLang {
  const normalized = filePath.trim().toLowerCase();
  const slashIdx = normalized.lastIndexOf("/");
  const baseName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  if (baseName === "dockerfile") {
    return "bash";
  }
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx < 0 || dotIdx === baseName.length - 1) {
    return "text";
  }
  return resolveShikiLang(baseName.slice(dotIdx + 1));
}

export function createPlainTokens(lines: readonly string[]): HighlightedLines {
  const len = lines.length;
  const out = new Array<readonly HighlightedToken[]>(len);
  for (let i = 0; i < len; i += 1) {
    const line = lines[i] ?? "";
    out[i] = line.length > 0 ? [{ content: line }] : [];
  }
  return out;
}

/**
 * Parses a git unified diff patch into structured lines with old/new line numbers
 * and stripped code content ready for Shiki highlighting.
 */
export function parseUnifiedPatch(patch: string): readonly ParsedDiffLine[] {
  const len = patch.length;
  if (len === 0) {
    return [];
  }

  const parsed: ParsedDiffLine[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let pos = 0;

  while (pos < len) {
    const nl = patch.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const trimmedEnd =
      lineEnd > pos && patch.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = patch.slice(pos, trimmedEnd);
    pos = nl === -1 ? len : nl + 1;

    const firstCode = line.length > 0 ? line.charCodeAt(0) : -1;

    if (firstCode === 64 /* '@' */ && line.startsWith("@@ ")) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        oldLine = Number.parseInt(match[1] ?? "1", 10);
        oldRemaining = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
        newLine = Number.parseInt(match[3] ?? "1", 10);
        newRemaining = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      } else {
        oldRemaining = 0;
        newRemaining = 0;
      }
      inHunk = Boolean(match);
      parsed.push({
        kind: match ? "hunk" : "meta",
        raw: line,
        code: line,
        oldLineNumber: null,
        newLineNumber: null,
      });
      continue;
    }

    if (inHunk) {
      // diff.suppressBlankEmpty では空の context 行に先頭の空白が付かない。
      // 末尾改行の後はループに入らず、切り詰めマーカー直前の空行も数えない。
      const blankContext = line.length === 0 && !patch.startsWith("... (diff truncated)", pos);
      if ((firstCode === 32 /* ' ' */ || blankContext) && oldRemaining > 0 && newRemaining > 0) {
        parsed.push({
          kind: "context",
          raw: line,
          code: line.slice(1),
          oldLineNumber: oldLine,
          newLineNumber: newLine,
        });
        oldLine += 1;
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
        continue;
      }

      if (firstCode === 43 /* '+' */ && newRemaining > 0) {
        parsed.push({
          kind: "add",
          raw: line,
          code: line.slice(1),
          oldLineNumber: null,
          newLineNumber: newLine,
        });
        newLine += 1;
        newRemaining -= 1;
        continue;
      }

      if (firstCode === 45 /* '-' */ && oldRemaining > 0) {
        parsed.push({
          kind: "del",
          raw: line,
          code: line.slice(1),
          oldLineNumber: oldLine,
          newLineNumber: null,
        });
        oldLine += 1;
        oldRemaining -= 1;
        continue;
      }
    }

    // 省略記号やヘッダーはソース行を消費しない。改行なしの注記後には追加行が続き得る。
    if (!line.startsWith("\\ No newline")) inHunk = false;
    parsed.push({
      kind: "meta",
      raw: line,
      code: line,
      oldLineNumber: null,
      newLineNumber: null,
    });
  }

  return parsed;
}

export interface PatchTarget {
  readonly hunk?: number;
  readonly side?: "old" | "new";
  readonly line?: number;
}

// サーバーのハンク番号は 1 始まり。範囲外の行を別ハンクで探さない。
export function resolvePatchTarget(lines: readonly ParsedDiffLine[], target: PatchTarget) {
  if (target.hunk === undefined && target.line === undefined) return null;
  let hunk = 0;
  let header = -1;
  for (const [index, row] of lines.entries()) {
    if (row.kind === "hunk") {
      if (header >= 0) break;
      hunk++;
      if (hunk === target.hunk) header = index;
    }
    if (target.hunk !== undefined && header < 0) continue;
    if (
      target.side &&
      target.line &&
      target.line > 0 &&
      (target.side === "old" ? row.oldLineNumber : row.newLineNumber) === target.line
    ) {
      return { index, kind: target.side };
    }
  }
  return header >= 0 ? { index: header, kind: "hunk" as const } : null;
}
