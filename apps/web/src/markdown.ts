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
      readonly type: "list";
      readonly ordered: boolean;
      readonly items: readonly string[];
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
  | { readonly type: "link"; readonly label: string; readonly href: string };

export interface IncrementalParseState {
  readonly source: string;
  readonly sealedEndOffset: number;
  readonly sealedBlocks: readonly MarkdownBlock[];
  readonly tailBlocks: readonly MarkdownBlock[];
}

const EMPTY_STATE: IncrementalParseState = {
  source: "",
  sealedEndOffset: 0,
  sealedBlocks: [],
  tailBlocks: [],
};

const FENCE_OPEN_RE = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const HR_RE = /^(\*{3,}|-{3,}|_{3,})\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d+\.\s+(.*)$/;
const LIST_CONT_RE = /^\s{2,}\S/;
const PARA_BREAK_RE = /^(?:`{3,}|~{3,}|#{1,6}\s+|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/;
const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\n]+?\*)|(\[([^\]\n]+)\]\(([^)\s]+)\))/g;

function firstNonWhitespaceIndex(line: string): number {
  const len = line.length;
  let i = 0;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c > 32 && (c < 160 || !/\s/.test(line[i] ?? ""))) {
      return i;
    }
    if (c <= 32 && c !== 32 && c !== 9 && c !== 13 && c !== 10 && c !== 12 && c !== 11) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function isClosingFence(line: string, fenceCharCode: number, fenceLen: number): boolean {
  const len = line.length;
  let start = 0;
  while (start < len && (line.charCodeAt(start) === 32 || line.charCodeAt(start) === 9)) {
    start += 1;
  }
  let end = len;
  while (end > start && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) {
    end -= 1;
  }
  if (end - start < fenceLen) {
    return false;
  }
  for (let i = start; i < end; i += 1) {
    if (line.charCodeAt(i) !== fenceCharCode) {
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

/**
 * Splits a markdown string into blocks from a starting character offset.
 * Returns closed blocks (up to the last sealed boundary) and any trailing open block(s).
 */
function parseSlice(
  text: string,
  baseOffset: number,
  startingIndex: number,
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
    const firstLine = extractLine(text, pos, firstNl);

    // Skip leading blank lines
    const firstNonWs = firstNonWhitespaceIndex(firstLine);
    if (firstNonWs === -1) {
      pos = firstNextPos;
      continue;
    }

    const startOff = baseOffset + pos;
    const key = `b-${blockIdx}-${startOff}`;
    const c0 = firstLine.charCodeAt(0);
    const cNonWs = firstLine.charCodeAt(firstNonWs);

    // 1. Fenced code block ``` or ~~~
    if (c0 === 96 || c0 === 126) {
      const fenceMatch = FENCE_OPEN_RE.exec(firstLine);
      if (fenceMatch) {
        const fence = fenceMatch[1] ?? "```";
        const lang = fenceMatch[2] ?? "";
        const fenceCharCode = fence.charCodeAt(0);
        const fenceLen = fence.length;
        const codeLines: string[] = [];
        let cursor = firstNextPos;
        let closed = false;

        while (cursor < len) {
          const curNl = text.indexOf("\n", cursor);
          const curHasNewline = curNl !== -1;
          const curNextPos = curHasNewline ? curNl + 1 : len;
          const curLine = extractLine(text, cursor, curNl);
          if (isClosingFence(curLine, fenceCharCode, fenceLen)) {
            cursor = curNextPos;
            closed = curHasNewline;
            break;
          }
          codeLines.push(curLine);
          cursor = curNextPos;
        }

        blocks.push({
          key,
          type: "code",
          lang,
          code: codeLines.join("\n"),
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

    // 3. ATX Heading
    if (c0 === 35) {
      const headingMatch = HEADING_RE.exec(firstLine);
      if (headingMatch) {
        const level = Math.min(6, Math.max(1, (headingMatch[1] ?? "#").length)) as
          | 1
          | 2
          | 3
          | 4
          | 5
          | 6;
        blocks.push({
          key,
          type: "heading",
          level,
          text: (headingMatch[2] ?? "").trim(),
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
          closed = true;
          break;
        }
        if (curLine.charCodeAt(curNonWs) === 62) {
          quoteLines.push(curLine.replace(BLOCKQUOTE_RE, ""));
          cursor = curNextPos;
        } else {
          closed = true;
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

    // 5. List (unordered or ordered)
    const ulMatch = cNonWs === 45 || cNonWs === 42 || cNonWs === 43 ? UL_RE.exec(firstLine) : null;
    const olMatch = !ulMatch && cNonWs >= 48 && cNonWs <= 57 ? OL_RE.exec(firstLine) : null;
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: string[] = [(ulMatch?.[1] ?? olMatch?.[1] ?? "").trim()];
      let cursor = firstNextPos;
      let closed = false;

      while (cursor < len) {
        const curNl = text.indexOf("\n", cursor);
        const curNextPos = curNl !== -1 ? curNl + 1 : len;
        const curLine = extractLine(text, cursor, curNl);
        const curNonWs = firstNonWhitespaceIndex(curLine);
        if (curNonWs === -1) {
          cursor = curNextPos;
          closed = true;
          break;
        }
        const curC = curLine.charCodeAt(curNonWs);
        const nextMatch = ordered
          ? curC >= 48 && curC <= 57
            ? OL_RE.exec(curLine)
            : null
          : curC === 45 || curC === 42 || curC === 43
            ? UL_RE.exec(curLine)
            : null;
        if (nextMatch) {
          items.push((nextMatch[1] ?? "").trim());
          cursor = curNextPos;
        } else if (curNonWs >= 2 && LIST_CONT_RE.test(curLine) && items.length > 0) {
          const lastIdx = items.length - 1;
          items[lastIdx] = `${items[lastIdx]} ${curLine.trim()}`;
          cursor = curNextPos;
        } else {
          closed = true;
          break;
        }
      }

      blocks.push({
        key,
        type: "list",
        ordered,
        items,
        closed,
      });
      blockEndOffsets.push(cursor);
      pos = cursor;
      blockIdx += 1;
      continue;
    }

    // 6. Paragraph
    const paraLines: string[] = [firstLine];
    let cursor = firstNextPos;
    let closed = false;
    while (cursor < len) {
      const curNl = text.indexOf("\n", cursor);
      const curNextPos = curNl !== -1 ? curNl + 1 : len;
      const curLine = extractLine(text, cursor, curNl);
      const curNonWs = firstNonWhitespaceIndex(curLine);
      if (curNonWs === -1) {
        cursor = curNextPos;
        closed = true;
        break;
      }
      if (mightBreakParagraph(curLine.charCodeAt(curNonWs)) && PARA_BREAK_RE.test(curLine)) {
        closed = true;
        break;
      }
      paraLines.push(curLine);
      cursor = curNextPos;
    }

    blocks.push({
      key,
      type: "paragraph",
      text: paraLines.length === 1 ? firstLine : paraLines.join("\n"),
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

  const canReuseSealed =
    prev !== undefined &&
    prev.sealedEndOffset > 0 &&
    nextText.length >= prev.sealedEndOffset &&
    ((nextText.length >= prev.source.length &&
      nextText.slice(0, prev.source.length) === prev.source) ||
      nextText.slice(0, prev.sealedEndOffset) === prev.source.slice(0, prev.sealedEndOffset));

  if (canReuseSealed && prev) {
    const suffix = nextText.slice(prev.sealedEndOffset);
    const parsed = parseSlice(suffix, prev.sealedEndOffset, prev.sealedBlocks.length);
    return {
      source: nextText,
      sealedEndOffset: parsed.sealedEndOffset,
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

function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith("https://") || trimmed.startsWith("http://") || trimmed.startsWith("mailto:")
  );
}

/**
 * Tokenizes inline Markdown syntax safely without HTML injection.
 */
export function parseInlineMarkdown(text: string): readonly InlineToken[] {
  if (text.length === 0) {
    return [];
  }
  // Fast path: plain text without any inline syntax delimiters
  if (text.indexOf("`") === -1 && text.indexOf("*") === -1 && text.indexOf("[") === -1) {
    return [{ type: "text", value: text }];
  }

  const tokens: Array<
    | { type: "text"; value: string }
    | { type: "code"; value: string }
    | { type: "strong"; value: string }
    | { type: "em"; value: string }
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

  INLINE_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_TOKEN_RE.exec(text);

  while (match !== null) {
    const idx = match.index;
    if (idx > lastIndex) {
      pushText(text.slice(lastIndex, idx));
    }

    const codeMatch = match[1];
    const strongMatch = match[2];
    const emMatch = match[3];
    const linkMatch = match[4];
    const linkLabel = match[5];
    const linkHref = match[6];

    if (codeMatch) {
      tokens.push({ type: "code", value: codeMatch.slice(1, -1) });
    } else if (strongMatch) {
      tokens.push({ type: "strong", value: strongMatch.slice(2, -2) });
    } else if (emMatch) {
      tokens.push({ type: "em", value: emMatch.slice(1, -1) });
    } else if (linkMatch && linkLabel && linkHref && isSafeHref(linkHref)) {
      tokens.push({ type: "link", label: linkLabel, href: linkHref });
    } else {
      pushText(match[0]);
    }

    lastIndex = idx + match[0].length;
    match = INLINE_TOKEN_RE.exec(text);
  }

  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }

  return tokens;
}
