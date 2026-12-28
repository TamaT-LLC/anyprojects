import type { ArenaPreviewResult } from "@anyprojects/contracts";
import { Check, Copy, Maximize2, Minimize2, Music } from "lucide";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  lazy,
  onCleanup,
  Show,
  Suspense,
  untrack,
} from "solid-js";
import { type HighlightedLines, resolveShikiLang } from "../diff-parser.js";
import { t as tr } from "../i18n/index.js";
import { getSharedShikiHighlightClient } from "../shiki-client.js";
import { Icon } from "./Icon.js";
import type { createPreviewBridge } from "./isolated-html.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { MermaidDiagramView } from "./MermaidDiagramView.js";
import { Badge, Button, CodeWell, Notice } from "./ui/index.js";

const PreviewModel3DLazy = lazy(() => import("./PreviewModel3D.js"));

const MAX_TABLE_ROWS = 500;
const MAX_TABLE_COLS = 50;
const MAX_DATA_HIGHLIGHT_LINES = 1000;

export type PreviewBridge = ReturnType<typeof createPreviewBridge>;
export type DataPreviewLanguage = Extract<ArenaPreviewResult, { kind: "data" }>["language"];

export interface ParsedDelimitedTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly totalCols: number;
  readonly truncatedRows: boolean;
  readonly truncatedCols: boolean;
}

/** RFC 4180 compliant CSV/TSV parser bounded for safe UI rendering. */
export function parseDelimitedTable(
  text: string,
  delimiter: "," | "\t",
  maxRows = MAX_TABLE_ROWS,
  maxCols = MAX_TABLE_COLS,
): ParsedDelimitedTable {
  const rawRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch ?? "";
      i += 1;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(field);
      field = "";
      rawRows.push(row);
      row = [];
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch ?? "";
    i += 1;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rawRows.push(row);
  }
  while (rawRows.length > 0) {
    const last = rawRows.at(-1);
    if (last && last.length === 1 && last[0] === "") {
      rawRows.pop();
    } else {
      break;
    }
  }

  if (rawRows.length === 0) {
    return {
      headers: [],
      rows: [],
      totalRows: 0,
      totalCols: 0,
      truncatedRows: false,
      truncatedCols: false,
    };
  }

  let totalCols = 0;
  for (const r of rawRows) {
    if (r.length > totalCols) totalCols = r.length;
  }
  const colCount = Math.min(totalCols, maxCols);
  const truncatedCols = totalCols > maxCols;
  const headerSource = rawRows[0] ?? [];
  const headers = Array.from({ length: colCount }, (_, idx) => headerSource[idx] ?? "");
  const bodySource = rawRows.slice(1);
  const totalRows = bodySource.length;
  const truncatedRows = totalRows > maxRows;
  const rows = bodySource
    .slice(0, maxRows)
    .map((r) => Array.from({ length: colCount }, (_, idx) => r[idx] ?? ""));

  return { headers, rows, totalRows, totalCols, truncatedRows, truncatedCols };
}

const MAX_JSON_FORMAT_DEPTH = 32;
const MAX_JSON_FORMAT_OUTPUT = 1_048_576;

/**
 * Lossless, depth-bounded JSON pretty-printer. Preserves 64-bit integers,
 * exact number literals, and duplicate keys verbatim while aborting back to
 * `raw` on invalid JSON, excessive nesting depth, or expanded output overflow.
 */
export function formatJsonLossless(
  raw: string,
  maxDepth = MAX_JSON_FORMAT_DEPTH,
  maxOutputLength = MAX_JSON_FORMAT_OUTPUT,
): string {
  try {
    JSON.parse(raw);
  } catch {
    return raw;
  }
  const len = raw.length;
  let i = 0;
  let depth = 0;
  let out = "";

  const append = (chunk: string): boolean => {
    if (out.length + chunk.length > maxOutputLength) return false;
    out += chunk;
    return true;
  };
  const skipWs = () => {
    while (i < len) {
      const code = raw.charCodeAt(i);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = raw[i];
    if (ch === "{" || ch === "[") {
      const closer = ch === "{" ? "}" : "]";
      i += 1;
      skipWs();
      if (i < len && raw[i] === closer) {
        if (!append(ch + closer)) return raw;
        i += 1;
        continue;
      }
      depth += 1;
      if (depth > maxDepth) return raw;
      if (!append(`${ch}\n${"  ".repeat(depth)}`)) return raw;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      if (!append(`\n${"  ".repeat(depth)}${ch}`)) return raw;
      i += 1;
      continue;
    }
    if (ch === ",") {
      if (!append(`,\n${"  ".repeat(depth)}`)) return raw;
      i += 1;
      continue;
    }
    if (ch === ":") {
      if (!append(": ")) return raw;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        const c = raw[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      if (!append(raw.slice(start, i))) return raw;
      continue;
    }
    const start = i;
    while (i < len) {
      const c = raw[i];
      if (
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r" ||
        c === "," ||
        c === ":" ||
        c === "{" ||
        c === "}" ||
        c === "[" ||
        c === "]"
      ) {
        break;
      }
      i += 1;
    }
    if (i === start) return raw;
    if (!append(raw.slice(start, i))) return raw;
  }
  return out;
}

export function formatDataPreview(language: DataPreviewLanguage, text: string): string {
  if (language !== "json") return text;
  return formatJsonLossless(text);
}

function bindScrollRef(bridge: PreviewBridge | undefined, el: HTMLElement) {
  const handle = bridge?.bindScrollable(el);
  if (handle) onCleanup(() => handle.dispose());
}

export function PreviewImage(props: {
  readonly url: string;
  readonly label: string;
  readonly bridge?: PreviewBridge | undefined;
  readonly onRetry: () => void;
}) {
  const [failed, setFailed] = createSignal(false);
  const [actualSize, setActualSize] = createSignal(false);
  return (
    <div class="ap-preview-image-wrap">
      <Show when={!failed()}>
        <div class="ap-preview-overlay-tools">
          <Button
            type="button"
            size="sm"
            aria-pressed={actualSize()}
            onClick={() => setActualSize((v) => !v)}
          >
            <Icon name={actualSize() ? Minimize2 : Maximize2} size={13} />
            {actualSize() ? tr("Fit") : tr("Actual size")}
          </Button>
        </div>
      </Show>
      <div
        class={
          actualSize()
            ? "ap-preview-image ap-preview-image-actual ap-scroll"
            : "ap-preview-image ap-scroll"
        }
        ref={(el) => bindScrollRef(props.bridge, el)}
      >
        <Show
          when={!failed()}
          fallback={
            <div role="status" class="ap-preview-warning">
              <span>{tr("Couldn’t display this image.")}</span>
              <button type="button" onClick={props.onRetry}>
                {tr("Retry")}
              </button>
            </div>
          }
        >
          <img
            src={props.url}
            alt={tr("Preview image of {p0}", { p0: props.label })}
            referrerpolicy="no-referrer"
            onError={() => setFailed(true)}
          />
        </Show>
      </div>
    </div>
  );
}

export function PreviewVideo(props: {
  readonly url: string;
  readonly label: string;
  readonly onRetry: () => void;
}) {
  const [failed, setFailed] = createSignal(false);
  return (
    <div class="ap-preview-media" data-preview-video="true">
      <Show
        when={!failed()}
        fallback={
          <div role="status" class="ap-preview-warning">
            <span>{tr("Couldn’t play this video.")}</span>
            <button type="button" onClick={props.onRetry}>
              {tr("Retry")}
            </button>
          </div>
        }
      >
        <video
          controls
          playsinline
          preload="metadata"
          src={props.url}
          aria-label={tr("Video preview of {p0}", { p0: props.label })}
          onError={() => setFailed(true)}
        >
          <track kind="captions" />
        </video>
      </Show>
    </div>
  );
}

export function PreviewAudio(props: {
  readonly url: string;
  readonly entry: string;
  readonly label: string;
  readonly onRetry: () => void;
}) {
  const [failed, setFailed] = createSignal(false);
  return (
    <div class="ap-preview-audio" data-preview-audio="true">
      <Show
        when={!failed()}
        fallback={
          <div role="status" class="ap-preview-warning">
            <span>{tr("Couldn’t play this audio.")}</span>
            <button type="button" onClick={props.onRetry}>
              {tr("Retry")}
            </button>
          </div>
        }
      >
        <div class="ap-preview-audio-card">
          <Icon name={Music} size={28} />
          <strong title={props.entry}>{props.entry}</strong>
          <audio
            controls
            preload="metadata"
            src={props.url}
            aria-label={tr("Audio preview of {p0}", { p0: props.label })}
            onError={() => setFailed(true)}
          >
            <track kind="captions" />
          </audio>
        </div>
      </Show>
    </div>
  );
}

export function PreviewMarkdown(props: {
  readonly text: string;
  readonly bridge?: PreviewBridge | undefined;
}) {
  return (
    <div
      class="ap-preview-doc ap-scroll"
      data-preview-markdown="true"
      ref={(el) => bindScrollRef(props.bridge, el)}
    >
      <MarkdownRenderer text={props.text} />
    </div>
  );
}

export function PreviewDiagram(props: { readonly text: string }) {
  return <MermaidDiagramView text={props.text} />;
}

export function PreviewTable(props: {
  readonly format: "csv" | "tsv";
  readonly text: string;
  readonly bridge?: PreviewBridge | undefined;
}) {
  const parsed = createMemo(() =>
    parseDelimitedTable(props.text, props.format === "tsv" ? "\t" : ","),
  );
  return (
    <div class="ap-preview-table-shell" data-preview-table="true">
      <div class="ap-preview-toolbar">
        <Badge>{props.format.toUpperCase()}</Badge>
        <span class="ap-preview-meta">
          {tr("{rows} rows · {cols} columns", {
            rows: parsed().totalRows,
            cols: parsed().totalCols,
          })}
        </span>
      </div>
      <Show when={parsed().truncatedRows || parsed().truncatedCols}>
        <div class="px-3 pt-2">
          <Notice tone="caution">
            {tr("Showing the first {rows} rows and {cols} columns.", {
              rows: Math.min(parsed().totalRows, MAX_TABLE_ROWS),
              cols: Math.min(parsed().totalCols, MAX_TABLE_COLS),
            })}
          </Notice>
        </div>
      </Show>
      <div class="ap-preview-table-wrap ap-scroll" ref={(el) => bindScrollRef(props.bridge, el)}>
        <Show
          when={parsed().headers.length > 0}
          fallback={<p class="ap-preview-empty">{tr("Table is empty.")}</p>}
        >
          <table class="ap-preview-table">
            <thead>
              <tr>
                <For each={parsed().headers}>{(header) => <th scope="col">{header}</th>}</For>
              </tr>
            </thead>
            <tbody>
              <For each={parsed().rows}>
                {(row) => (
                  <tr>
                    <For each={row}>{(cell) => <td>{cell}</td>}</For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </Show>
      </div>
    </div>
  );
}

function renderHighlightedTokens(tokens: HighlightedLines): JSX.Element {
  return untrack(() => {
    const out: JSX.Element[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (i > 0) out.push("\n");
      const line = tokens[i];
      if (!line) continue;
      for (let j = 0; j < line.length; j += 1) {
        const tok = line[j];
        if (!tok) continue;
        if (tok.color) {
          out.push(<span style={{ color: tok.color }}>{tok.content}</span>);
        } else {
          out.push(tok.content);
        }
      }
    }
    return out;
  });
}

export function PreviewData(props: {
  readonly language: DataPreviewLanguage;
  readonly text: string;
  readonly bridge?: PreviewBridge | undefined;
}) {
  const formatted = createMemo(() => formatDataPreview(props.language, props.text));
  const shikiLang = createMemo(() => resolveShikiLang(props.language));
  const highlightClient = getSharedShikiHighlightClient();
  const [tokens, setTokens] = createSignal<HighlightedLines | null>(null);
  const [copied, setCopied] = createSignal(false);

  createEffect(() => {
    const lang = shikiLang();
    const text = formatted();
    setTokens(null);
    if (lang === "text" || text.length === 0) return;
    const lines = text.split("\n");
    if (lines.length > MAX_DATA_HIGHLIGHT_LINES) return;
    const cached = highlightClient.getCachedHighlight?.(lang, lines) ?? null;
    if (cached) {
      setTokens(cached);
      return;
    }
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void highlightClient.highlightLines(lang, lines).then((res) => {
      if (!cancelled) setTokens(res);
    });
  });

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(formatted());
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div class="ap-preview-data-shell" data-preview-data={props.language}>
      <div class="ap-preview-toolbar">
        <Badge>{props.language.toUpperCase()}</Badge>
        <div class="ap-preview-toolbar-group ml-auto">
          <Button
            type="button"
            size="sm"
            onClick={() => void handleCopy()}
            onBlur={() => setCopied(false)}
          >
            <Icon name={copied() ? Check : Copy} size={13} />
            {copied() ? tr("Copied") : tr("Copy")}
          </Button>
        </div>
      </div>
      <div class="ap-preview-data-body ap-scroll" ref={(el) => bindScrollRef(props.bridge, el)}>
        <Show when={tokens()} fallback={<CodeWell>{formatted()}</CodeWell>}>
          {(highlighted) => <CodeWell>{renderHighlightedTokens(highlighted())}</CodeWell>}
        </Show>
      </div>
    </div>
  );
}

export function PreviewModel3DHost(props: {
  readonly url: string;
  readonly label: string;
  readonly onRetry: () => void;
}) {
  return (
    <Suspense
      fallback={
        <div class="ap-preview-model">
          <div class="ap-preview-progress" role="status">
            {tr("Loading 3D viewer…")}
          </div>
        </div>
      }
    >
      <PreviewModel3DLazy url={props.url} label={props.label} onRetry={props.onRetry} />
    </Suspense>
  );
}
