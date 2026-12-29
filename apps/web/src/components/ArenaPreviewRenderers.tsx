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
import type { FilePreviewTarget, LocalFileReference } from "../file-references.js";
import { t as tr } from "../i18n/index.js";
import type { ImageTarget } from "../image-feedback.js";
import { getSharedShikiHighlightClient } from "../shiki-client.js";
import { Icon } from "./Icon.js";
import { createImageFeedback } from "./ImageFeedback.js";
import type { createPreviewBridge } from "./isolated-html.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { useMediaContext } from "./MediaGallery.js";
import { MermaidDiagramView } from "./MermaidDiagramView.js";
import { Badge, Button, Card, CodeWell, Notice } from "./ui/index.js";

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
  const rawRows: { readonly cells: string[]; readonly explicit: boolean }[] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let rowExplicit = false;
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
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      rowExplicit = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStarted = false;
      rowExplicit = true;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(field);
      rawRows.push({
        cells: row,
        explicit: rowExplicit || row.length > 1 || field.length > 0,
      });
      row = [];
      field = "";
      fieldStarted = false;
      rowExplicit = false;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch ?? "";
    fieldStarted = true;
    rowExplicit = true;
    i += 1;
  }

  if (fieldStarted || field.length > 0 || row.length > 0) {
    row.push(field);
    rawRows.push({ cells: row, explicit: true });
  }
  while (rawRows.length > 0) {
    const last = rawRows.at(-1);
    if (last && !last.explicit && last.cells.length === 1 && last.cells[0] === "") {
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
    if (r.cells.length > totalCols) totalCols = r.cells.length;
  }
  const colCount = Math.min(totalCols, maxCols);
  const truncatedCols = totalCols > maxCols;
  const headerSource = rawRows[0]?.cells ?? [];
  const headers = Array.from({ length: colCount }, (_, idx) => headerSource[idx] ?? "");
  const bodySource = rawRows.slice(1);
  const totalRows = bodySource.length;
  const truncatedRows = totalRows > maxRows;
  const rows = bodySource
    .slice(0, maxRows)
    .map((r) => Array.from({ length: colCount }, (_, idx) => r.cells[idx] ?? ""));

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
  readonly imageTarget?: ImageTarget | undefined;
  readonly url: string;
  readonly label: string;
  readonly bridge?: PreviewBridge | undefined;
  readonly onRetry: () => void;
}) {
  const [failed, setFailed] = createSignal(false);
  const [actualSize, setActualSize] = createSignal(false);
  const media = useMediaContext();
  const annotations = createImageFeedback(
    () => media?.imageFeedback,
    () => props.imageTarget,
  );
  return (
    <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden ap-fill-panel">
      <Show when={!failed()}>
        <div class="absolute top-2 right-2 z-10 flex items-center gap-1.5">
          <annotations.Toggle />
          <Button
            type="button"
            size="sm"
            data-image-actual
            aria-pressed={actualSize()}
            onClick={() => setActualSize((v) => !v)}
          >
            <Icon name={actualSize() ? Minimize2 : Maximize2} size={13} />
            {actualSize() ? tr("Fit") : tr("Actual size")}
          </Button>
        </div>
      </Show>
      <div
        class="ap-preview-image ap-scroll flex min-h-0 flex-1 overflow-auto p-5"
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
          <div
            class="relative m-auto shrink-0"
            style={{ "max-width": actualSize() ? "none" : "100%" }}
          >
            <img
              src={props.url}
              alt={tr("Preview image of {p0}", { p0: props.label })}
              referrerpolicy="no-referrer"
              class="block h-auto"
              onLoad={(ev) => annotations.setLoaded(ev.currentTarget)}
              onError={() => {
                annotations.setLoaded(undefined);
                setFailed(true);
              }}
            />
            <annotations.Overlay />
          </div>
        </Show>
      </div>
      <annotations.Panel />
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
    <div
      class="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden ap-fill-well"
      data-preview-video="true"
    >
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
          class="h-full max-h-full w-full max-w-full object-contain"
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
    <div
      class="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden p-5 ap-fill-panel"
      data-preview-audio="true"
    >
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
        <Card class="w-full max-w-md">
          <div class="flex flex-col items-center gap-3">
            <Icon name={Music} size={28} />
            <strong class="max-w-full truncate text-sm font-medium" title={props.entry}>
              {props.entry}
            </strong>
            <audio
              controls
              preload="metadata"
              class="w-full"
              src={props.url}
              aria-label={tr("Audio preview of {p0}", { p0: props.label })}
              onError={() => setFailed(true)}
            >
              <track kind="captions" />
            </audio>
          </div>
        </Card>
      </Show>
    </div>
  );
}

export function PreviewMarkdown(props: {
  readonly text: string;
  readonly bridge?: PreviewBridge | undefined;
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
}) {
  return (
    <div
      class="ap-scroll min-h-0 flex-1 overflow-auto p-5 ap-fill-panel ap-ink-default"
      data-preview-markdown="true"
      ref={(el) => bindScrollRef(props.bridge, el)}
    >
      <MarkdownRenderer
        text={props.text}
        onPreviewFile={props.onPreviewFile}
        resolveFileReferenceUrl={props.resolveFileReferenceUrl}
      />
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
    <div
      class="relative flex min-h-0 flex-1 flex-col overflow-hidden ap-fill-panel"
      data-preview-table="true"
    >
      <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-2.5 py-1.5 ap-line-subtle ap-fill-raised">
        <Badge>{props.format.toUpperCase()}</Badge>
        <span class="text-xs ap-ink-muted">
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
      <div
        class="ap-scroll min-h-0 flex-1 overflow-auto ap-fill-well"
        ref={(el) => bindScrollRef(props.bridge, el)}
      >
        <Show
          when={parsed().headers.length > 0}
          fallback={<p class="ap-preview-empty">{tr("Table is empty.")}</p>}
        >
          <table class="w-full border-separate border-spacing-0 text-left text-xs leading-relaxed tabular-nums ap-ink-default">
            <thead>
              <tr>
                <For each={parsed().headers}>
                  {(header) => (
                    <th
                      scope="col"
                      class="sticky top-0 z-10 whitespace-nowrap border-b border-r px-3 py-2 text-left font-semibold align-bottom last:border-r-0 ap-fill-raised ap-line-subtle ap-ink-default"
                    >
                      {header}
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <For each={parsed().rows}>
                {(row, rowIndex) => (
                  <tr class={rowIndex() % 2 === 1 ? "ap-fill-well" : "ap-fill-panel"}>
                    <For each={row}>
                      {(cell) => (
                        <td class="max-w-md border-b border-r px-3 py-2 align-top whitespace-pre-wrap break-words last:border-r-0 ap-line-subtle ap-ink-default">
                          {cell}
                        </td>
                      )}
                    </For>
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
    <div
      class="relative flex min-h-0 flex-1 flex-col overflow-hidden ap-fill-panel"
      data-preview-data={props.language}
    >
      <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-2.5 py-1.5 ap-line-subtle ap-fill-raised">
        <Badge>{props.language.toUpperCase()}</Badge>
        <div class="ml-auto flex items-center gap-1">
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
      <div
        class="ap-scroll min-h-0 flex-1 overflow-auto p-3 ap-fill-panel"
        ref={(el) => bindScrollRef(props.bridge, el)}
      >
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
        <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden ap-fill-well">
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
