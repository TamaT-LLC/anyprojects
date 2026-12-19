import type { MediaArtifact } from "@anyprojects/contracts";
import { type LocalFileReference, parseLocalFileReference } from "./file-references.js";

export type TableAlignment = "left" | "center" | "right" | null;

export interface TaskListItem {
  readonly checked: boolean;
  readonly text: string;
}

export type MarkdownBlock =
  | {
      readonly key: string;
      readonly type: "heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly text: string;
      readonly closed: boolean;
    }
  | {
      readonly key: string;
      readonly type: "code";
      readonly lang: string;
      readonly code: string;
      readonly closed: boolean;
    }
  | {
      readonly key: string;
      readonly type: "table";
      readonly headers: readonly string[];
      readonly alignments: readonly TableAlignment[];
      readonly rows: readonly (readonly string[])[];
      readonly closed: boolean;
    }
  | {
      readonly key: string;
      readonly type: "list";
      readonly ordered: boolean;
      readonly start?: number;
      readonly items: readonly string[];
      readonly children?: readonly (readonly MarkdownBlock[] | undefined)[];
      readonly closed: boolean;
    }
  | {
      readonly key: string;
      readonly type: "blockquote";
      readonly text: string;
      readonly closed: boolean;
    }
  | {
      readonly key: string;
      readonly type: "hr";
      readonly closed: boolean;
    }
  | {
      readonly key: string;
      readonly type: "paragraph";
      readonly text: string;
      readonly closed: boolean;
    };

export type InlineToken =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "strong"; readonly value: string }
  | { readonly type: "em"; readonly value: string }
  | { readonly type: "del"; readonly value: string }
  | {
      readonly type: "file-reference";
      readonly label: string;
      readonly reference: LocalFileReference;
    }
  | { readonly type: "image"; readonly alt: string; readonly src: string }
  | { readonly type: "link"; readonly label: string; readonly href: string };

export interface IncrementalParseState {
  readonly source: string;
  readonly sealedEndOffset: number;
  readonly sealedPrefix?: string;
  readonly sealedBlocks: readonly MarkdownBlock[];
  readonly tailBlocks: readonly MarkdownBlock[];
}

const EMPTY_STATE: IncrementalParseState = {
  source: "",
  sealedEndOffset: 0,
  sealedPrefix: "",
  sealedBlocks: [],
  tailBlocks: [],
};

const MAX_NESTED_BLOCK_DEPTH = 4;

// Backtick fences cannot contain backticks in their info string (CommonMark §4.5); tilde fences allow any info string.
const FENCE_OPEN_RE = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})[ \t]*(\S*).*$/;
const PARTIAL_FENCE_PREFIX_RE = /^[ \t]*(?:`{1,2}|~{1,2})$/;
const HR_RE = /^(\*{3,}|-{3,}|_{3,})\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const TRAILING_HASHES_RE = /\s+#+\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*(\d+)\.\s+(.*)$/;
const LIST_CONT_RE = /^\s{2,}\S/;
const TASK_LIST_ITEM_RE = /^\[([ xX])\](?:\s+(.*)|)$/;
const TABLE_DELIM_CELL_RE = /^:?-{1,}:?$/;
const PARA_BREAK_RE =
  /^(?:[ \t]*(?:`{3,}(?=[^`]*$)|~{3,})|#{1,6}\s+|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const ESCAPABLE_PUNCTUATION = new Set([
  "\\",
  "`",
  "*",
  "_",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "#",
  "+",
  "-",
  ".",
  "!",
  "~",
  "|",
  ">",
]);

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isWhitespaceChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 32) {
    return isAsciiWhitespace(code);
  }
  if (code < 160) {
    return false;
  }
  return /\s/.test(text[index] ?? "");
}

function firstNonWhitespaceInRange(text: string, from: number, to: number): number {
  let i = from;
  while (i < to) {
    const c = text.charCodeAt(i);
    if (c > 32 && (c < 160 || !/\s/.test(text[i] ?? ""))) {
      return i;
    }
    if (c <= 32 && !isAsciiWhitespace(c)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function firstNonWhitespaceIndex(line: string): number {
  return firstNonWhitespaceInRange(line, 0, line.length);
}

function isClosingFenceInRange(
  text: string,
  from: number,
  to: number,
  fenceCharCode: number,
  fenceLen: number,
): boolean {
  let start = from;
  while (start < to && (text.charCodeAt(start) === 32 || text.charCodeAt(start) === 9)) {
    start += 1;
  }
  let end = to;
  while (end > start && (text.charCodeAt(end - 1) === 32 || text.charCodeAt(end - 1) === 9)) {
    end -= 1;
  }
  if (end - start < fenceLen) {
    return false;
  }
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) !== fenceCharCode) {
      return false;
    }
  }
  return true;
}

function extractLine(text: string, from: number, nl: number): string {
  if (nl === -1) {
    return text.slice(from);
  }
  const end = nl > from && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
  return text.slice(from, end);
}

function mightBreakParagraph(firstCharCode: number): boolean {
  return (
    firstCharCode === 96 /* ` */ ||
    firstCharCode === 126 /* ~ */ ||
    firstCharCode === 35 /* # */ ||
    firstCharCode === 62 /* > */ ||
    firstCharCode === 45 /* - */ ||
    firstCharCode === 42 /* * */ ||
    firstCharCode === 43 /* + */ ||
    (firstCharCode >= 48 && firstCharCode <= 57)
  );
}

function stripLeadingIndent(line: string, indentChars: number): string {
  let drop = 0;
  while (drop < indentChars && drop < line.length) {
    const ch = line.charCodeAt(drop);
    if (ch !== 32 && ch !== 9) {
      break;
    }
    drop += 1;
  }
  return drop > 0 ? line.slice(drop) : line;
}

function findClosingBackticks(text: string, from: number, tickLen: number, limit: number): number {
  let i = from;
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      return -1;
    }
    if (ch === 96) {
      let run = 1;
      while (i + run < limit && text.charCodeAt(i + run) === 96) {
        run += 1;
      }
      if (run === tickLen) {
        return i;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Splits a single GFM pipe-table row into trimmed cells.
 * Respects escaped pipes (`\|`) and pipes inside inline backtick code spans.
 * Returns `null` when the line contains no unescaped table pipe or yields zero cells.
 */
function splitTableRow(line: string): string[] | null {
  if (line.indexOf("|") === -1) {
    return null;
  }
  const len = line.length;
  const cells: string[] = [];
  let current = "";
  let hasPipe = false;
  let i = 0;

  while (i < len) {
    const ch = line.charCodeAt(i);
    if (ch === 92 /* \ */ && i + 1 < len && line.charCodeAt(i + 1) === 124 /* | */) {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === 96 /* ` */) {
      let tickLen = 1;
      while (i + tickLen < len && line.charCodeAt(i + tickLen) === 96) {
        tickLen += 1;
      }
      const closeIdx = findClosingBackticks(line, i + tickLen, tickLen, len);
      if (closeIdx !== -1) {
        const spanEnd = closeIdx + tickLen;
        // GFM §4.10: `\|` inside code spans in table cells renders as `|`.
        current += line.slice(i, spanEnd).replaceAll("\\|", "|");
        i = spanEnd;
        continue;
      }
      current += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    if (ch === 124 /* | */) {
      hasPipe = true;
      cells.push(current);
      current = "";
      i += 1;
      continue;
    }
    current += line[i] ?? "";
    i += 1;
  }

  if (!hasPipe) {
    return null;
  }
  cells.push(current);

  const firstNonWs = firstNonWhitespaceIndex(line);
  if (firstNonWs !== -1 && line.charCodeAt(firstNonWs) === 124 && cells.length > 0) {
    cells.shift();
  }

  let lastNonWs = len - 1;
  while (lastNonWs >= 0 && isWhitespaceChar(line, lastNonWs)) {
    lastNonWs -= 1;
  }
  if (lastNonWs >= 0 && line.charCodeAt(lastNonWs) === 124) {
    // Check whether the trailing `|` is escaped by an odd number of backslashes.
    let backslashes = 0;
    let k = lastNonWs - 1;
    while (k >= 0 && line.charCodeAt(k) === 92) {
      backslashes += 1;
      k -= 1;
    }
    if (backslashes % 2 === 0 && cells.length > 0) {
      cells.pop();
    }
  }

  if (cells.length === 0) {
    return null;
  }
  return cells.map((cell) => cell.trim());
}

function parseTableDelimiterRow(line: string, expectedCols: number): TableAlignment[] | null {
  if (line.indexOf("|") === -1 || line.indexOf("-") === -1) {
    return null;
  }
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) {
    return null;
  }
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIM_CELL_RE.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (left) {
      alignments.push("left");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function normalizeTableRow(cells: readonly string[], colCount: number): string[] {
  if (cells.length === colCount) {
    return [...cells];
  }
  const normalized = new Array<string>(colCount);
  for (let i = 0; i < colCount; i += 1) {
    normalized[i] = cells[i] ?? "";
  }
  return normalized;
}

function startsTableInterruptingBlock(line: string, nonWs: number): boolean {
  const c = line.charCodeAt(nonWs);
  if ((c === 96 || c === 126) && FENCE_OPEN_RE.test(line)) {
    return true;
  }
  if (c === 35 && nonWs <= 3 && HEADING_RE.test(line.slice(nonWs))) {
    return true;
  }
  if (c === 62) {
    return true;
  }
  if ((c === 42 || c === 45 || c === 95) && HR_RE.test(line.slice(nonWs))) {
    return true;
  }
  if ((c === 45 || c === 42 || c === 43) && UL_RE.test(line)) {
    return true;
  }
  if (c >= 48 && c <= 57 && OL_RE.test(line)) {
    return true;
  }
  return false;
}

function tryStartTable(
  text: string,
  headerLine: string,
  secondLineStart: number,
  len: number,
): {
  readonly headers: string[];
  readonly alignments: TableAlignment[];
  readonly bodyStart: number;
  readonly delimHasNewline: boolean;
} | null {
  if (secondLineStart >= len || headerLine.indexOf("|") === -1) {
    return null;
  }
  const headers = splitTableRow(headerLine);
  if (!headers) {
    return null;
  }
  const secondNl = text.indexOf("\n", secondLineStart);
  const secondHasNewline = secondNl !== -1;
  const secondLine = extractLine(text, secondLineStart, secondNl);
  const alignments = parseTableDelimiterRow(secondLine, headers.length);
  if (!alignments) {
    return null;
  }
  return {
    headers,
    alignments,
    bodyStart: secondHasNewline ? secondNl + 1 : len,
    delimHasNewline: secondHasNewline,
  };
}

function parseNestedListBlocks(
  rawLines: readonly string[],
  baseOffset: number,
  depth: number,
): readonly MarkdownBlock[] | undefined {
  if (rawLines.length === 0 || depth >= MAX_NESTED_BLOCK_DEPTH) {
    return undefined;
  }
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of rawLines) {
    const idx = firstNonWhitespaceIndex(line);
    if (idx !== -1 && idx < minIndent) {
      minIndent = idx;
    }
  }
  const indent = Number.isFinite(minIndent) ? minIndent : 0;
  const dedented = rawLines.map((line) => stripLeadingIndent(line, indent)).join("\n");
  const parsed = parseSlice(dedented, baseOffset, 0, depth + 1);
  if (parsed.tailBlocks.length === 0) {
    return parsed.sealedBlocks.length > 0 ? parsed.sealedBlocks : undefined;
  }
  if (parsed.sealedBlocks.length === 0) {
    return parsed.tailBlocks;
  }
  return [...parsed.sealedBlocks, ...parsed.tailBlocks];
}

/**
 * Splits a markdown string into blocks from a starting character offset.
 * Returns closed blocks (up to the last sealed boundary) and any trailing open block(s).
 */
function parseSlice(
  text: string,
  baseOffset: number,
  startingIndex: number,
  depth = 0,
): {
  sealedBlocks: MarkdownBlock[];
  sealedEndOffset: number;
  tailBlocks: MarkdownBlock[];
} {
  const blocks: MarkdownBlock[] = [];
  const blockEndOffsets: number[] = [];
  const len = text.length;
  let pos = 0;
  let blockIdx = startingIndex;

  while (pos < len) {
    const firstNl = text.indexOf("\n", pos);
    const firstHasNewline = firstNl !== -1;
    const firstNextPos = firstHasNewline ? firstNl + 1 : len;
    const firstHasCr = firstHasNewline && firstNl > pos && text.charCodeAt(firstNl - 1) === 13;
    const firstLineEnd = firstHasNewline ? (firstHasCr ? firstNl - 1 : firstNl) : len;

    // Skip leading blank lines without slicing
    const firstNonWsAbs = firstNonWhitespaceInRange(text, pos, firstLineEnd);
    if (firstNonWsAbs === -1) {
      pos = firstNextPos;
      continue;
    }

    const firstLine = text.slice(pos, firstLineEnd);
    const firstNonWs = firstNonWsAbs - pos;

    const startOff = baseOffset + pos;
    const key = `b-${depth}-${blockIdx}-${startOff}`;
    const cNonWs = firstLine.charCodeAt(firstNonWs);

    // 1. Fenced code block ``` or ~~~ (including indented fences inside lists and info-string attributes)
    if (cNonWs === 96 || cNonWs === 126) {
      const fenceMatch = FENCE_OPEN_RE.exec(firstLine);
      if (fenceMatch) {
        const fence = fenceMatch[1] ?? "```";
        const lang = fenceMatch[2] ?? "";
        const fenceCharCode = fence.charCodeAt(0);
        const fenceLen = fence.length;
        const fenceIndent = firstNonWs;
        const bodyStart = firstNextPos;
        let lastLineEnd = bodyStart;
        let hasCodeLine = false;
        let hasCr = false;
        const dedentedLines: string[] | null = fenceIndent > 0 ? [] : null;
        let cursor = firstNextPos;
        let closed = false;

        while (cursor < len) {
          const curNl = text.indexOf("\n", cursor);
          const curHasNewline = curNl !== -1;
          const curNextPos = curHasNewline ? curNl + 1 : len;
          const curHasCr = curHasNewline && curNl > cursor && text.charCodeAt(curNl - 1) === 13;
          const curLineEnd = curHasNewline ? (curHasCr ? curNl - 1 : curNl) : len;
          if (isClosingFenceInRange(text, cursor, curLineEnd, fenceCharCode, fenceLen)) {
            cursor = curNextPos;
            closed = curHasNewline;
            break;
          }
          if (curHasCr) {
            hasCr = true;
          }
          if (dedentedLines !== null) {
            dedentedLines.push(stripLeadingIndent(text.slice(cursor, curLineEnd), fenceIndent));
          }
          hasCodeLine = true;
          lastLineEnd = curLineEnd;
          cursor = curNextPos;
        }

        const code = !hasCodeLine
          ? ""
          : dedentedLines !== null
            ? dedentedLines.join("\n")
            : hasCr
              ? text.slice(bodyStart, lastLineEnd).replace(/\r\n/g, "\n")
              : text.slice(bodyStart, lastLineEnd);

        blocks.push({
          key,
          type: "code",
          lang,
          code,
          closed,
        });
        blockEndOffsets.push(cursor);
        pos = cursor;
        blockIdx += 1;
        continue;
      }
    }

    // 2. Horizontal rule
    if (
      (cNonWs === 42 || cNonWs === 45 || cNonWs === 95) &&
      HR_RE.test(firstLine.slice(firstNonWs))
    ) {
      blocks.push({
        key,
        type: "hr",
        closed: firstHasNewline,
      });
      blockEndOffsets.push(firstNextPos);
      pos = firstNextPos;
      blockIdx += 1;
      continue;
    }

    // 3. ATX Heading (up to 3 leading spaces; strips optional closing hash sequence)
    if (cNonWs === 35 && firstNonWs <= 3) {
      const headingMatch = HEADING_RE.exec(firstLine.slice(firstNonWs));
      if (headingMatch) {
        const level = Math.min(6, Math.max(1, (headingMatch[1] ?? "#").length)) as
          | 1
          | 2
          | 3
          | 4
          | 5
          | 6;
        const rawHeading = (headingMatch[2] ?? "").trim();
        const headingText = rawHeading.replace(TRAILING_HASHES_RE, "").trimEnd();
        blocks.push({
          key,
          type: "heading",
          level,
          text: headingText,
          closed: firstHasNewline,
        });
        blockEndOffsets.push(firstNextPos);
        pos = firstNextPos;
        blockIdx += 1;
        continue;
      }
    }

    // 4. Blockquote
    if (cNonWs === 62) {
      const quoteLines: string[] = [firstLine.replace(BLOCKQUOTE_RE, "")];
      let cursor = firstNextPos;
      let closed = false;
      while (cursor < len) {
        const curNl = text.indexOf("\n", cursor);
        const curNextPos = curNl !== -1 ? curNl + 1 : len;
        const curLine = extractLine(text, cursor, curNl);
        const curNonWs = firstNonWhitespaceIndex(curLine);
        if (curNonWs === -1) {
          cursor = curNextPos;
          closed = curNl !== -1;
          break;
        }
        if (curLine.charCodeAt(curNonWs) === 62) {
          quoteLines.push(curLine.replace(BLOCKQUOTE_RE, ""));
          cursor = curNextPos;
        } else {
          // Wait for a trailing newline before sealing the preceding blockquote.
          closed = curNl !== -1;
          break;
        }
      }
      blocks.push({
        key,
        type: "blockquote",
        text: quoteLines.join("\n"),
        closed,
      });
      blockEndOffsets.push(cursor);
      pos = cursor;
      blockIdx += 1;
      continue;
    }

    // 5. List (unordered or ordered, with optional indented nested sub-lists)
    const ulMatch = cNonWs === 45 || cNonWs === 42 || cNonWs === 43 ? UL_RE.exec(firstLine) : null;
    const olMatch = !ulMatch && cNonWs >= 48 && cNonWs <= 57 ? OL_RE.exec(firstLine) : null;
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const olStart = olMatch ? Number.parseInt(olMatch[1] ?? "1", 10) : undefined;
      const baseIndent = firstNonWs;
      const items: string[] = [(ulMatch?.[1] ?? olMatch?.[2] ?? "").trim()];
      const childLines: (string[] | undefined)[] = [undefined];
      const childOffsets: number[] = [firstNextPos];
      let hasChildLines = false;
      let cursor = firstNextPos;
      let closed = false;

      while (cursor < len) {
        const curNl = text.indexOf("\n", cursor);
        const curHasNewline = curNl !== -1;
        const curNextPos = curHasNewline ? curNl + 1 : len;
        const curLine = extractLine(text, cursor, curNl);
        const curNonWs = firstNonWhitespaceIndex(curLine);
        if (curNonWs === -1) {
          cursor = curNextPos;
          closed = curHasNewline;
          break;
        }
        const curC = curLine.charCodeAt(curNonWs);

        if (
          (curC === 96 || curC === 126) &&
          (FENCE_OPEN_RE.test(curLine) || (!curHasNewline && PARTIAL_FENCE_PREFIX_RE.test(curLine)))
        ) {
          // Close the list before an indented fenced code block (or partial trailing fence prefix).
          closed = curHasNewline;
          break;
        }

        if (curNonWs > baseIndent && depth < MAX_NESTED_BLOCK_DEPTH) {
          const lastIdx = items.length - 1;
          const existingChildren = childLines[lastIdx];
          if (existingChildren !== undefined) {
            existingChildren.push(curLine);
            cursor = curNextPos;
            continue;
          }
          const isNestedItem =
            ((curC === 45 || curC === 42 || curC === 43) && UL_RE.test(curLine)) ||
            (curC >= 48 && curC <= 57 && OL_RE.test(curLine));
          if (isNestedItem) {
            childLines[lastIdx] = [curLine];
            childOffsets[lastIdx] = cursor;
            hasChildLines = true;
            cursor = curNextPos;
            continue;
          }
        }

        const nextMatch =
          curNonWs <= baseIndent
            ? ordered
              ? curC >= 48 && curC <= 57
                ? OL_RE.exec(curLine)
                : null
              : curC === 45 || curC === 42 || curC === 43
                ? UL_RE.exec(curLine)
                : null
            : null;
        if (nextMatch) {
          items.push((ordered ? (nextMatch[2] ?? "") : (nextMatch[1] ?? "")).trim());
          childLines.push(undefined);
          childOffsets.push(curNextPos);
          cursor = curNextPos;
        } else if (curNonWs >= 2 && LIST_CONT_RE.test(curLine) && items.length > 0) {
          const lastIdx = items.length - 1;
          items[lastIdx] = `${items[lastIdx]} ${curLine.trim()}`;
          cursor = curNextPos;
        } else {
          // A trailing line without a newline (e.g. "2" or "-") may still grow into a list item
          // or indented continuation in subsequent streaming chunks.
          closed = curHasNewline;
          break;
        }
      }

      let children: (readonly MarkdownBlock[] | undefined)[] | undefined;
      if (hasChildLines) {
        children = childLines.map((raw, idx) =>
          raw
            ? parseNestedListBlocks(raw, baseOffset + (childOffsets[idx] ?? 0), depth)
            : undefined,
        );
      }

      blocks.push({
        key,
        type: "list",
        ordered,
        ...(ordered && olStart !== undefined && Number.isFinite(olStart) && olStart !== 1
          ? { start: olStart }
          : {}),
        items,
        ...(children ? { children } : {}),
        closed,
      });
      blockEndOffsets.push(cursor);
      pos = cursor;
      blockIdx += 1;
      continue;
    }

    // 6. GFM Pipe Table
    if (firstHasNewline && firstLine.indexOf("|") !== -1) {
      const tableStart = tryStartTable(text, firstLine, firstNextPos, len);
      if (tableStart) {
        const colCount = tableStart.headers.length;
        const rows: string[][] = [];
        let cursor = tableStart.bodyStart;
        let closed = false;

        if (tableStart.delimHasNewline) {
          while (cursor < len) {
            const curNl = text.indexOf("\n", cursor);
            const curHasNewline = curNl !== -1;
            const curNextPos = curHasNewline ? curNl + 1 : len;
            const curLine = extractLine(text, cursor, curNl);
            const curNonWs = firstNonWhitespaceIndex(curLine);
            if (curNonWs === -1) {
              cursor = curNextPos;
              closed = curHasNewline;
              break;
            }
            if (startsTableInterruptingBlock(curLine, curNonWs)) {
              closed = curHasNewline;
              break;
            }
            const rowCells = splitTableRow(curLine);
            if (!rowCells) {
              // Wait for a trailing newline before sealing (a partial line may still receive `|`).
              closed = curHasNewline;
              break;
            }
            rows.push(normalizeTableRow(rowCells, colCount));
            cursor = curNextPos;
          }
        }

        blocks.push({
          key,
          type: "table",
          headers: tableStart.headers,
          alignments: tableStart.alignments,
          rows,
          closed,
        });
        blockEndOffsets.push(cursor);
        pos = cursor;
        blockIdx += 1;
        continue;
      }
    }

    // 7. Paragraph
    const paraStart = pos;
    let lastLineEnd = firstLineEnd;
    let hasCr = firstHasCr;
    let lineCount = 1;
    let cursor = firstNextPos;
    let closed = false;
    while (cursor < len) {
      const curNl = text.indexOf("\n", cursor);
      const curHasNewline = curNl !== -1;
      const curNextPos = curHasNewline ? curNl + 1 : len;
      const curHasCr = curHasNewline && curNl > cursor && text.charCodeAt(curNl - 1) === 13;
      const curLineEnd = curHasNewline ? (curHasCr ? curNl - 1 : curNl) : len;
      const curNonWsAbs = firstNonWhitespaceInRange(text, cursor, curLineEnd);
      if (curNonWsAbs === -1) {
        cursor = curNextPos;
        closed = curHasNewline;
        break;
      }
      const curFirstCode = text.charCodeAt(curNonWsAbs);
      const curLineSlice = text.slice(cursor, curLineEnd);
      if (mightBreakParagraph(curFirstCode) && PARA_BREAK_RE.test(curLineSlice)) {
        // Wait for a trailing newline before sealing (e.g. "---" can still become "---text").
        closed = curHasNewline;
        break;
      }
      if (curHasNewline && curLineSlice.indexOf("|") !== -1) {
        const nextTable = tryStartTable(text, curLineSlice, curNextPos, len);
        if (nextTable) {
          // Only seal the paragraph once the delimiter row itself is newline-terminated.
          closed = nextTable.delimHasNewline;
          break;
        }
      }
      if (curHasCr) {
        hasCr = true;
      }
      lastLineEnd = curLineEnd;
      lineCount += 1;
      cursor = curNextPos;
    }

    const paraText =
      lineCount === 1
        ? firstLine
        : hasCr
          ? text.slice(paraStart, lastLineEnd).replace(/\r\n/g, "\n")
          : text.slice(paraStart, lastLineEnd);

    blocks.push({
      key,
      type: "paragraph",
      text: paraText,
      closed,
    });
    blockEndOffsets.push(cursor);
    pos = cursor;
    blockIdx += 1;
  }

  // Seal all closed blocks EXCEPT if it's the last block and could still be extended
  // (only closed blocks strictly followed by another block or confirmed blank line/fence end are sealed)
  let sealCount = 0;
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i];
    if (blk?.closed) {
      sealCount = i + 1;
    } else {
      break;
    }
  }

  const sealedBlocks = sealCount === blocks.length ? blocks : blocks.slice(0, sealCount);
  const tailBlocks = sealCount === blocks.length ? [] : blocks.slice(sealCount);
  const lastSealedRelativeOffset = sealCount > 0 ? (blockEndOffsets[sealCount - 1] ?? 0) : 0;

  return {
    sealedBlocks,
    sealedEndOffset: baseOffset + lastSealedRelativeOffset,
    tailBlocks,
  };
}

/**
 * Incrementally parses Markdown during streaming:
 * If `nextText` starts with the previously sealed prefix, only the trailing tail is re-parsed.
 */
export function parseMarkdownIncremental(
  prev: IncrementalParseState | undefined,
  nextText: string,
): IncrementalParseState {
  if (nextText.length === 0) {
    return EMPTY_STATE;
  }

  if (prev && prev.source === nextText) {
    return prev;
  }

  const prevSealedPrefix =
    prev !== undefined && prev.sealedEndOffset > 0
      ? (prev.sealedPrefix ?? prev.source.slice(0, prev.sealedEndOffset))
      : undefined;

  const canReuseSealed =
    prev !== undefined &&
    prevSealedPrefix !== undefined &&
    nextText.length >= prev.sealedEndOffset &&
    nextText.startsWith(prevSealedPrefix);

  if (canReuseSealed && prev && prevSealedPrefix !== undefined) {
    const suffix = nextText.slice(prev.sealedEndOffset);
    const parsed = parseSlice(suffix, prev.sealedEndOffset, prev.sealedBlocks.length);
    const nextSealedPrefix =
      parsed.sealedEndOffset === prev.sealedEndOffset
        ? prevSealedPrefix
        : nextText.slice(0, parsed.sealedEndOffset);
    return {
      source: nextText,
      sealedEndOffset: parsed.sealedEndOffset,
      sealedPrefix: nextSealedPrefix,
      sealedBlocks:
        parsed.sealedBlocks.length > 0
          ? [...prev.sealedBlocks, ...parsed.sealedBlocks]
          : prev.sealedBlocks,
      tailBlocks: parsed.tailBlocks,
    };
  }

  const parsed = parseSlice(nextText, 0, 0);
  return {
    source: nextText,
    sealedEndOffset: parsed.sealedEndOffset,
    sealedPrefix: parsed.sealedEndOffset > 0 ? nextText.slice(0, parsed.sealedEndOffset) : "",
    sealedBlocks: parsed.sealedBlocks,
    tailBlocks: parsed.tailBlocks,
  };
}

export function getAllMarkdownBlocks(state: IncrementalParseState): readonly MarkdownBlock[] {
  if (state.tailBlocks.length === 0) {
    return state.sealedBlocks;
  }
  if (state.sealedBlocks.length === 0) {
    return state.tailBlocks;
  }
  return [...state.sealedBlocks, ...state.tailBlocks];
}

/**
 * Parses a GFM task-list prefix (`[ ] `, `[x] `, `[X] `) from a single list item's text.
 */
export function parseTaskListItem(text: string): TaskListItem | null {
  if (text.length < 3 || text.charCodeAt(0) !== 91 /* [ */) {
    return null;
  }
  const match = TASK_LIST_ITEM_RE.exec(text);
  if (!match) {
    return null;
  }
  return {
    checked: match[1] === "x" || match[1] === "X",
    text: match[2] ?? "",
  };
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith("https://") || trimmed.startsWith("http://") || trimmed.startsWith("mailto:")
  );
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Normalizes a relative markdown media path, returning `null` for external URLs,
 * protocol-relative paths, or parent-directory (`..`) traversals.
 */
export function normalizeRelativeMediaPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("//") || URL_SCHEME_RE.test(trimmed)) {
    return null;
  }
  const withoutLeading = trimmed.replace(/^(?:\.\/|\/)+/, "");
  if (!withoutLeading) {
    return null;
  }
  const parts = withoutLeading.split("/");
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      return null;
    }
    normalized.push(part);
  }
  return normalized.length > 0 ? normalized.join("/") : null;
}

/**
 * Resolves a Markdown image `src` strictly against `MediaArtifact`s belonging to `turnId`.
 * Never resolves external URLs or artifacts from other turns/runs.
 */
export function resolveTurnMediaArtifact(
  artifacts: readonly MediaArtifact[] | Readonly<Record<string, MediaArtifact>> | undefined,
  turnId: string | undefined,
  src: string,
): MediaArtifact | undefined {
  if (!artifacts || !turnId) {
    return undefined;
  }
  const targetPath = normalizeRelativeMediaPath(src);
  if (!targetPath) {
    return undefined;
  }
  const list = Array.isArray(artifacts)
    ? (artifacts as readonly MediaArtifact[])
    : Object.values(artifacts as Readonly<Record<string, MediaArtifact>>);
  for (const artifact of list) {
    if (artifact.source.kind !== "turn" || artifact.source.turnId !== turnId) {
      continue;
    }
    const artifactPath = normalizeRelativeMediaPath(artifact.relativePath);
    if (artifactPath !== null && artifactPath === targetPath) {
      return artifact;
    }
  }
  return undefined;
}

function findMatchingBracket(text: string, openIdx: number, len: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      return -1;
    }
    if (ch === 92 /* \ */ && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === 96 /* ` */) {
      let tickLen = 1;
      while (i + tickLen < len && text.charCodeAt(i + tickLen) === 96) {
        tickLen += 1;
      }
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen, len);
      if (closeTick !== -1) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (ch === 91 /* [ */) {
      depth += 1;
    } else if (ch === 93 /* ] */) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findLinkDestinationEnd(text: string, openParenIdx: number, len: number): number {
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 10 || isWhitespaceChar(text, i)) {
      return -1;
    }
    if (ch === 92 /* \ */ && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === 40 /* ( */) {
      depth += 1;
    } else if (ch === 41 /* ) */) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingDelimiter(
  text: string,
  from: number,
  len: number,
  delimCode: number,
  delimLen: number,
  requireOuterWordBoundary: boolean,
): number {
  let i = from;
  while (i + delimLen <= len) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      return -1;
    }
    if (ch === 92 /* \ */ && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === 96 /* ` */) {
      let tickLen = 1;
      while (i + tickLen < len && text.charCodeAt(i + tickLen) === 96) {
        tickLen += 1;
      }
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen, len);
      if (closeTick !== -1) {
        i = closeTick + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }
    if (ch === delimCode) {
      let run = 1;
      while (i + run < len && text.charCodeAt(i + run) === delimCode) {
        run += 1;
      }
      // Allow `**a *b***` (run 3) to close the outer `**` using the final two characters.
      const candidate = run === delimLen ? i : delimLen === 2 && run === 3 ? i + 1 : -1;
      if (candidate > from && !isWhitespaceChar(text, candidate - 1)) {
        const afterIdx = candidate + delimLen;
        if (
          !requireOuterWordBoundary ||
          afterIdx >= len ||
          !WORD_CHAR_RE.test(text[afterIdx] ?? "")
        ) {
          return candidate;
        }
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function isWordCharAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) {
    return false;
  }
  return WORD_CHAR_RE.test(text[index] ?? "");
}

/**
 * Tokenizes inline Markdown syntax safely without HTML injection.
 */
export function parseInlineMarkdown(text: string): readonly InlineToken[] {
  const len = text.length;
  if (len === 0) {
    return [];
  }
  // Fast path: plain text without any inline syntax delimiters
  if (
    text.indexOf("`") === -1 &&
    text.indexOf("*") === -1 &&
    text.indexOf("_") === -1 &&
    text.indexOf("~") === -1 &&
    text.indexOf("[") === -1 &&
    text.indexOf("\\") === -1
  ) {
    return [{ type: "text", value: text }];
  }

  const tokens: Array<
    | { type: "text"; value: string }
    | { type: "code"; value: string }
    | { type: "strong"; value: string }
    | { type: "em"; value: string }
    | { type: "del"; value: string }
    | { type: "file-reference"; label: string; reference: LocalFileReference }
    | { type: "image"; alt: string; src: string }
    | { type: "link"; label: string; href: string }
  > = [];

  const pushText = (value: string) => {
    if (value.length === 0) {
      return;
    }
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.value += value;
    } else {
      tokens.push({ type: "text", value });
    }
  };

  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      pushText(text.slice(plainStart, end));
    }
  };

  while (i < len) {
    const ch = text.charCodeAt(i);

    // 1. Backslash escape
    if (ch === 92 /* \ */ && i + 1 < len) {
      const nextChar = text[i + 1] ?? "";
      if (ESCAPABLE_PUNCTUATION.has(nextChar)) {
        flushPlain(i);
        pushText(nextChar);
        i += 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // 2. Inline code span (`...` or ``...``)
    if (ch === 96 /* ` */) {
      let tickLen = 1;
      while (i + tickLen < len && text.charCodeAt(i + tickLen) === 96) {
        tickLen += 1;
      }
      const closeIdx = findClosingBackticks(text, i + tickLen, tickLen, len);
      if (closeIdx !== -1 && closeIdx > i + tickLen) {
        let code = text.slice(i + tickLen, closeIdx);
        if (
          tickLen > 1 &&
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        flushPlain(i);
        tokens.push({ type: "code", value: code });
        i = closeIdx + tickLen;
        plainStart = i;
        continue;
      }
      i += tickLen;
      continue;
    }

    // 3. Image `![alt](src)` (evaluated before links)
    if (ch === 33 /* ! */ && i + 1 < len && text.charCodeAt(i + 1) === 91 /* [ */) {
      const closeBracket = findMatchingBracket(text, i + 1, len);
      if (
        closeBracket !== -1 &&
        closeBracket + 1 < len &&
        text.charCodeAt(closeBracket + 1) === 40
      ) {
        const closeParen = findLinkDestinationEnd(text, closeBracket + 1, len);
        if (closeParen !== -1) {
          const src = text.slice(closeBracket + 2, closeParen);
          if (src.length > 0) {
            const alt = text.slice(i + 2, closeBracket);
            flushPlain(i);
            tokens.push({ type: "image", alt, src });
            i = closeParen + 1;
            plainStart = i;
            continue;
          }
        }
      }
      i += 1;
      continue;
    }

    // 4. Link `[label](href)`
    if (ch === 91 /* [ */) {
      const closeBracket = findMatchingBracket(text, i, len);
      if (
        closeBracket !== -1 &&
        closeBracket + 1 < len &&
        text.charCodeAt(closeBracket + 1) === 40
      ) {
        const closeParen = findLinkDestinationEnd(text, closeBracket + 1, len);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen);
          if (label.length > 0 && href.length > 0) {
            if (isSafeHref(href)) {
              flushPlain(i);
              tokens.push({ type: "link", label, href });
              i = closeParen + 1;
              plainStart = i;
              continue;
            }
            const reference = parseLocalFileReference(href);
            if (reference) {
              flushPlain(i);
              tokens.push({ type: "file-reference", label, reference });
              i = closeParen + 1;
              plainStart = i;
              continue;
            }
            // Keep other disallowed destinations as untouched literal text.
            i = closeParen + 1;
            continue;
          }
        }
      }
      i += 1;
      continue;
    }

    // 5. Asterisk emphasis (`***`, `**`, `*`)
    if (ch === 42 /* * */) {
      let run = 1;
      while (i + run < len && text.charCodeAt(i + run) === 42) {
        run += 1;
      }
      if (run <= 3 && i + run < len && !isWhitespaceChar(text, i + run)) {
        const closeIdx = findClosingDelimiter(text, i + run, len, 42, run, false);
        if (closeIdx !== -1) {
          const inner = text.slice(i + run, closeIdx);
          flushPlain(i);
          if (run === 3) {
            tokens.push({ type: "strong", value: `*${inner}*` });
          } else if (run === 2) {
            tokens.push({ type: "strong", value: inner });
          } else {
            tokens.push({ type: "em", value: inner });
          }
          i = closeIdx + run;
          plainStart = i;
          continue;
        }
      }
      i += run;
      continue;
    }

    // 6. Underscore emphasis (`__`, `_`) — guarded against intra-word snake_case
    if (ch === 95 /* _ */) {
      let run = 1;
      while (i + run < len && text.charCodeAt(i + run) === 95) {
        run += 1;
      }
      if (
        (run === 1 || run === 2) &&
        !isWordCharAt(text, i - 1) &&
        i + run < len &&
        !isWhitespaceChar(text, i + run)
      ) {
        const closeIdx = findClosingDelimiter(text, i + run, len, 95, run, true);
        if (closeIdx !== -1) {
          const inner = text.slice(i + run, closeIdx);
          flushPlain(i);
          tokens.push({ type: run === 2 ? "strong" : "em", value: inner });
          i = closeIdx + run;
          plainStart = i;
          continue;
        }
      }
      i += run;
      continue;
    }

    // 7. Strikethrough (`~~`)
    if (ch === 126 /* ~ */ && i + 1 < len && text.charCodeAt(i + 1) === 126) {
      let run = 2;
      while (i + run < len && text.charCodeAt(i + run) === 126) {
        run += 1;
      }
      if (run === 2 && i + 2 < len && !isWhitespaceChar(text, i + 2)) {
        const closeIdx = findClosingDelimiter(text, i + 2, len, 126, 2, false);
        if (closeIdx !== -1) {
          const inner = text.slice(i + 2, closeIdx);
          flushPlain(i);
          tokens.push({ type: "del", value: inner });
          i = closeIdx + 2;
          plainStart = i;
          continue;
        }
      }
      i += run;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return tokens;
}
