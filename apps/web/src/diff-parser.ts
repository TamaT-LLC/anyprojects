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

function isDiffMetaLine(line: string, firstCode: number): boolean {
  switch (firstCode) {
    case 100 /* d */:
      return line.startsWith("diff --git ") || line.startsWith("deleted file mode ");
    case 105 /* i */:
      return line.startsWith("index ");
    case 45 /* - */:
      return line.startsWith("--- ");
    case 43 /* + */:
      return line.startsWith("+++ ");
    case 110 /* n */:
      return line.startsWith("new file mode ") || line.startsWith("new mode ");
    case 111 /* o */:
      return line.startsWith("old mode ");
    case 114 /* r */:
      return line.startsWith("rename from ") || line.startsWith("rename to ");
    case 115 /* s */:
      return line.startsWith("similarity index ");
    case 66 /* B */:
      return line.startsWith("Binary files ");
    case 92 /* \ */:
      return line.startsWith("\\ No newline");
    default:
      return false;
  }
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
      inHunk = true;
      parsed.push({
        kind: "hunk",
        raw: line,
        code: line,
        oldLineNumber: null,
        newLineNumber: null,
      });
      continue;
    }

    if (inHunk) {
      if (firstCode === 32 /* ' ' */) {
        parsed.push({
          kind: "context",
          raw: line,
          code: line.slice(1),
          oldLineNumber: oldLine,
          newLineNumber: newLine,
        });
        oldLine += 1;
        newLine += 1;
        if (oldRemaining > 0) oldRemaining -= 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      }

      if (firstCode === 43 /* '+' */ && (newRemaining > 0 || !line.startsWith("+++ "))) {
        parsed.push({
          kind: "add",
          raw: line,
          code: line.slice(1),
          oldLineNumber: null,
          newLineNumber: newLine,
        });
        newLine += 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      }

      if (firstCode === 45 /* '-' */ && (oldRemaining > 0 || !line.startsWith("--- "))) {
        parsed.push({
          kind: "del",
          raw: line,
          code: line.slice(1),
          oldLineNumber: oldLine,
          newLineNumber: null,
        });
        oldLine += 1;
        if (oldRemaining > 0) oldRemaining -= 1;
        continue;
      }
    }

    if (!inHunk || isDiffMetaLine(line, firstCode)) {
      if (firstCode === 100 /* 'd' */ && line.startsWith("diff --git ")) {
        inHunk = false;
        oldRemaining = 0;
        newRemaining = 0;
      }
      parsed.push({
        kind: "meta",
        raw: line,
        code: line,
        oldLineNumber: null,
        newLineNumber: null,
      });
      continue;
    }

    parsed.push({
      kind: "context",
      raw: line,
      code: line,
      oldLineNumber: oldLine,
      newLineNumber: newLine,
    });
    oldLine += 1;
    newLine += 1;
  }

  return parsed;
}
