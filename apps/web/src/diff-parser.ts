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

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

const EXTENSION_TO_LANG: Readonly<Record<string, SupportedShikiLang>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  css: "css",
  html: "html",
  htm: "html",
  md: "markdown",
  mdx: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  py: "python",
  rs: "rust",
  go: "go",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
};

export function detectShikiLang(filePath: string): SupportedShikiLang {
  const normalized = filePath.trim().toLowerCase();
  const baseName = normalized.split("/").pop() ?? normalized;
  if (baseName === "dockerfile") {
    return "bash";
  }
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx < 0 || dotIdx === baseName.length - 1) {
    return "text";
  }
  const ext = baseName.slice(dotIdx + 1);
  return EXTENSION_TO_LANG[ext] ?? "text";
}

export function createPlainTokens(lines: readonly string[]): HighlightedLines {
  return lines.map((line) => (line.length > 0 ? [{ content: line }] : []));
}

/**
 * Parses a git unified diff patch into structured lines with old/new line numbers
 * and stripped code content ready for Shiki highlighting.
 */
export function parseUnifiedPatch(patch: string): readonly ParsedDiffLine[] {
  if (patch.length === 0) {
    return [];
  }

  const normalized = patch.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  // Drop trailing empty string introduced by a trailing newline in git diff output
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const parsed: ParsedDiffLine[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    if (line.startsWith("@@ ")) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        oldLine = Number.parseInt(match[1] ?? "1", 10);
        newLine = Number.parseInt(match[2] ?? "1", 10);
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

    if (
      !inHunk ||
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("Binary files ") ||
      line.startsWith("\\ No newline")
    ) {
      if (line.startsWith("diff --git ")) {
        inHunk = false;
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

    if (line.startsWith("+")) {
      parsed.push({
        kind: "add",
        raw: line,
        code: line.slice(1),
        oldLineNumber: null,
        newLineNumber: newLine,
      });
      newLine += 1;
      continue;
    }

    if (line.startsWith("-")) {
      parsed.push({
        kind: "del",
        raw: line,
        code: line.slice(1),
        oldLineNumber: oldLine,
        newLineNumber: null,
      });
      oldLine += 1;
      continue;
    }

    const code = line.startsWith(" ") ? line.slice(1) : line;
    parsed.push({
      kind: "context",
      raw: line,
      code,
      oldLineNumber: oldLine,
      newLineNumber: newLine,
    });
    oldLine += 1;
    newLine += 1;
  }

  return parsed;
}
