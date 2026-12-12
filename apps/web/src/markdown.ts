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

  const readLine = (from: number): { line: string; nextPos: number; hasNewline: boolean } => {
    const nl = text.indexOf("\n", from);
    if (nl === -1) {
      return { line: text.slice(from), nextPos: len, hasNewline: false };
    }
    const raw = text.slice(from, nl);
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    return { line, nextPos: nl + 1, hasNewline: true };
  };

  while (pos < len) {
    // Skip leading blank lines
    const first = readLine(pos);
    if (first.line.trim() === "") {
      pos = first.nextPos;
      continue;
    }

    const startOff = baseOffset + pos;
    const key = `b-${blockIdx}-${startOff}`;

    // 1. Fenced code block ``` or ~~~
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(first.line);
    if (fenceMatch) {
      const fence = fenceMatch[1] ?? "```";
      const lang = fenceMatch[2] ?? "";
      const fenceChar = fence[0] ?? "`";
      const fenceLen = fence.length;
      const codeLines: string[] = [];
      let cursor = first.nextPos;
      let closed = false;

      while (cursor < len) {
        const cur = readLine(cursor);
        const trimmed = cur.line.trim();
        if (
          trimmed.length >= fenceLen &&
          trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          trimmed.replaceAll(fenceChar, "") === ""
        ) {
          cursor = cur.nextPos;
          closed = cur.hasNewline;
          break;
        }
        codeLines.push(cur.line);
        cursor = cur.nextPos;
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

    // 2. Horizontal rule
    if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(first.line.trim())) {
      blocks.push({
        key,
        type: "hr",
        closed: first.hasNewline,
      });
      blockEndOffsets.push(first.nextPos);
      pos = first.nextPos;
      blockIdx += 1;
      continue;
    }

    // 3. ATX Heading
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(first.line);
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
        closed: first.hasNewline,
      });
      blockEndOffsets.push(first.nextPos);
      pos = first.nextPos;
      blockIdx += 1;
      continue;
    }

    // 4. Blockquote
    if (/^\s*>\s?/.test(first.line)) {
      const quoteLines: string[] = [first.line.replace(/^\s*>\s?/, "")];
      let cursor = first.nextPos;
      let closed = false;
      while (cursor < len) {
        const cur = readLine(cursor);
        if (cur.line.trim() === "") {
          cursor = cur.nextPos;
          closed = true;
          break;
        }
        if (/^\s*>\s?/.test(cur.line)) {
          quoteLines.push(cur.line.replace(/^\s*>\s?/, ""));
          cursor = cur.nextPos;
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
    const ulMatch = /^\s*[-*+]\s+(.*)$/.exec(first.line);
    const olMatch = /^\s*\d+\.\s+(.*)$/.exec(first.line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: string[] = [(ulMatch?.[1] ?? olMatch?.[1] ?? "").trim()];
      let cursor = first.nextPos;
      let closed = false;

      while (cursor < len) {
        const cur = readLine(cursor);
        if (cur.line.trim() === "") {
          cursor = cur.nextPos;
          closed = true;
          break;
        }
        const nextMatch = ordered
          ? /^\s*\d+\.\s+(.*)$/.exec(cur.line)
          : /^\s*[-*+]\s+(.*)$/.exec(cur.line);
        if (nextMatch) {
          items.push((nextMatch[1] ?? "").trim());
          cursor = cur.nextPos;
        } else if (/^\s{2,}\S/.test(cur.line) && items.length > 0) {
          const lastIdx = items.length - 1;
          items[lastIdx] = `${items[lastIdx]} ${cur.line.trim()}`;
          cursor = cur.nextPos;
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
    const paraLines: string[] = [first.line];
    let cursor = first.nextPos;
    let closed = false;
    while (cursor < len) {
      const cur = readLine(cursor);
      if (cur.line.trim() === "") {
        cursor = cur.nextPos;
        closed = true;
        break;
      }
      if (
        /^(`{3,}|~{3,})/.test(cur.line) ||
        /^#{1,6}\s+/.test(cur.line) ||
        /^\s*>\s?/.test(cur.line) ||
        /^\s*[-*+]\s+/.test(cur.line) ||
        /^\s*\d+\.\s+/.test(cur.line)
      ) {
        closed = true;
        break;
      }
      paraLines.push(cur.line);
      cursor = cur.nextPos;
    }

    blocks.push({
      key,
      type: "paragraph",
      text: paraLines.join("\n"),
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
    if (blk && blk.closed) {
      sealCount = i + 1;
    } else {
      break;
    }
  }

  const sealedBlocks = blocks.slice(0, sealCount);
  const tailBlocks = blocks.slice(sealCount);
  const lastSealedRelativeOffset =
    sealCount > 0 ? (blockEndOffsets[sealCount - 1] ?? 0) : 0;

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
    nextText.startsWith(prev.source.slice(0, prev.sealedEndOffset));

  if (canReuseSealed) {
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
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("mailto:")
  );
}

/**
 * Tokenizes inline Markdown syntax safely without HTML injection.
 */
export function parseInlineMarkdown(text: string): readonly InlineToken[] {
  const tokens: InlineToken[] = [];
  const pushText = (value: string) => {
    if (value.length === 0) {
      return;
    }
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      tokens[tokens.length - 1] = { type: "text", value: prev.value + value };
    } else {
      tokens.push({ type: "text", value });
    }
  };

  const pattern =
    /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\n]+?\*)|(\[([^\]\n]+)\]\(([^)\s]+)\))/g;
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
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
  }

  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }

  return tokens;
}
