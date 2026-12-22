import type { MediaArtifact, MediaDeliveryMode } from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { type HighlightedLines, resolveShikiLang } from "../diff-parser.js";
import type { FilePreviewTarget, LocalFileReference } from "../file-references.js";
import { t as tr } from "../i18n/index.js";
import {
  getAllMarkdownBlocks,
  type IncrementalParseState,
  type InlineToken,
  type MarkdownBlock,
  parseInlineMarkdown,
  parseMarkdownIncremental,
  parseTaskListItem,
  resolveTurnMediaArtifact,
  type TableAlignment,
} from "../markdown.js";
import type { MediaSessionManager } from "../media-session.js";
import { getSharedShikiHighlightClient, type ShikiHighlightClient } from "../shiki-client.js";
import { MediaGalleryItem, useMediaContext } from "./MediaGallery.js";

const MAX_INLINE_DEPTH = 4;
const MAX_BLOCK_DEPTH = 4;
const MAX_HIGHLIGHT_LINES = 1000;
const COPY_FEEDBACK_MS = 1600;

export interface MarkdownMediaContext {
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  readonly resolveMediaArtifact?: ((src: string) => MediaArtifact | undefined) | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
}

function CopyIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

type FileChipKind = "video" | "image" | "audio" | "file";

function classifyFileChipKind(path: string): FileChipKind {
  const fileName = path.split(/[/\\]/).at(-1) ?? "";
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0) {
    return "file";
  }
  const ext = fileName.slice(dotIdx + 1).toLowerCase();
  if (ext === "mp4" || ext === "webm" || ext === "mov") {
    return "video";
  }
  if (
    ext === "png" ||
    ext === "jpg" ||
    ext === "jpeg" ||
    ext === "webp" ||
    ext === "gif" ||
    ext === "avif"
  ) {
    return "image";
  }
  if (ext === "mp3" || ext === "wav" || ext === "ogg" || ext === "m4a") {
    return "audio";
  }
  return "file";
}

function FileChipIcon(props: { kind: FileChipKind }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      class="ap-md-file-chip-icon"
      data-file-chip-kind={props.kind}
      aria-hidden="true"
    >
      <Switch>
        <Match when={props.kind === "video"}>
          <rect width="18" height="14" x="3" y="5" rx="2.5" />
          <polygon points="10,9.5 15.5,12 10,14.5" fill="currentColor" stroke="none" />
        </Match>
        <Match when={props.kind === "image"}>
          <rect width="18" height="18" x="3" y="3" rx="2.5" />
          <circle cx="9" cy="9" r="1.5" />
          <path d="m21 15-4.5-4.5a2 2 0 0 0-2.83 0L6 18" />
        </Match>
        <Match when={props.kind === "audio"}>
          <path d="M4 10v4" />
          <path d="M8 6v12" />
          <path d="M12 3v18" />
          <path d="M16 7v10" />
          <path d="M20 10v4" />
        </Match>
        <Match when={props.kind === "file"}>
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
          <path d="M14 2v5h5" />
          <path d="M8 13h8" />
          <path d="M8 17h5" />
        </Match>
      </Switch>
    </svg>
  );
}

function FileReferenceView(props: {
  reference: LocalFileReference;
  href: string | null;
  onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
}) {
  const [showPath, setShowPath] = createSignal(false);
  const [copyStatus, setCopyStatus] = createSignal<"Copied" | "Select the path to copy it" | null>(
    null,
  );
  const target = () => props.reference.path;
  const fileName = () => target().split(/[/\\]/).at(-1) || target();
  const lineSuffix = () => (props.reference.line ? `#${props.reference.line}` : "");
  const fileKind = () => classifyFileChipKind(target());
  createEffect(
    on(target, () => {
      setShowPath(false);
      setCopyStatus(null);
    }),
  );
  const copyPath = async () => {
    const path = target();
    try {
      await navigator.clipboard.writeText(path);
      if (target() === path) setCopyStatus("Copied");
    } catch {
      if (target() === path) setCopyStatus("Select the path to copy it");
    }
  };
  return (
    <span class="ap-md-file-reference">
      <Show
        when={!props.onPreviewFile && props.href}
        fallback={
          <button
            type="button"
            class="ap-md-file-chip"
            aria-haspopup={props.onPreviewFile ? "dialog" : undefined}
            aria-expanded={props.onPreviewFile ? undefined : showPath()}
            onClick={() =>
              props.onPreviewFile
                ? props.onPreviewFile({ ...props.reference, githubUrl: props.href })
                : setShowPath(!showPath())
            }
          >
            <FileChipIcon kind={fileKind()} />
            <span class="ap-md-file-chip-label">
              <span class="ap-md-file-chip-name">{fileName()}</span>
              <Show when={lineSuffix()}>
                {(suffix) => <span class="ap-md-file-chip-line">{suffix()}</span>}
              </Show>
            </span>
          </button>
        }
      >
        {(href) => (
          <a href={href()} target="_blank" rel="noopener noreferrer" class="ap-md-file-chip">
            <FileChipIcon kind={fileKind()} />
            <span class="ap-md-file-chip-label">
              <span class="ap-md-file-chip-name">{fileName()}</span>
              <Show when={lineSuffix()}>
                {(suffix) => <span class="ap-md-file-chip-line">{suffix()}</span>}
              </Show>
              <span class="ap-md-file-chip-ext" aria-hidden="true">
                {" ↗"}
              </span>
            </span>
          </a>
        )}
      </Show>
      <Show when={!props.onPreviewFile && !props.href && showPath()}>
        <span class="ap-md-file-path">
          <code class="ap-md-inline-code">{target()}</code>
          <button type="button" class="ap-md-file-path-toggle" onClick={() => void copyPath()}>
            {tr("Copy path")}
          </button>
          <Show when={copyStatus()}>
            {(message) => <small role="status">{tr(message())}</small>}
          </Show>
        </span>
      </Show>
    </span>
  );
}

function InlineTokenView(props: {
  token: InlineToken;
  media?: MarkdownMediaContext | undefined;
  depth: number;
  insideLink: boolean;
}) {
  const renderNested = (value: string, insideLink = props.insideLink) =>
    props.depth < MAX_INLINE_DEPTH ? (
      <InlineContent
        text={value}
        media={props.media}
        depth={props.depth + 1}
        insideLink={insideLink}
      />
    ) : (
      value
    );

  return (
    <Switch>
      <Match when={props.token.type === "text" && props.token}>{(t) => <>{t().value}</>}</Match>
      <Match when={props.token.type === "code" && props.token}>
        {(t) => <code class="ap-md-inline-code">{t().value}</code>}
      </Match>
      <Match when={props.token.type === "strong" && props.token}>
        {(t) => <strong class="ap-md-strong">{renderNested(t().value)}</strong>}
      </Match>
      <Match when={props.token.type === "em" && props.token}>
        {(t) => <em class="ap-md-em">{renderNested(t().value)}</em>}
      </Match>
      <Match when={props.token.type === "del" && props.token}>
        {(t) => <del class="ap-md-del">{renderNested(t().value)}</del>}
      </Match>
      <Match when={props.token.type === "image" && props.token}>
        {(t) => {
          const matched = createMemo(() => props.media?.resolveMediaArtifact?.(t().src));
          return (
            <Show
              when={matched()}
              fallback={
                <span data-markdown-image-fallback="true" class="ap-md-image-fallback">
                  {`[Image: ${t().alt || t().src}]`}
                </span>
              }
            >
              {(artifact) => (
                <MediaGalleryItem
                  artifact={artifact()}
                  inline
                  mediaSession={props.media?.mediaSession}
                  mediaDeliveryMode={props.media?.mediaDeliveryMode}
                />
              )}
            </Show>
          );
        }}
      </Match>
      <Match when={props.token.type === "file-reference" && props.token}>
        {(t) => {
          const label = () => extractInlinePlainText(t().label, props.depth + 1);
          return props.insideLink ? (
            label()
          ) : (
            <FileReferenceView
              reference={t().reference}
              href={props.media?.resolveFileReferenceUrl?.(t().reference) ?? null}
              onPreviewFile={props.media?.onPreviewFile}
            />
          );
        }}
      </Match>
      <Match when={props.token.type === "link" && props.token}>
        {(t) => (
          <Show when={!props.insideLink} fallback={renderNested(t().label, true)}>
            <a href={t().href} target="_blank" rel="noopener noreferrer" class="ap-md-link">
              {renderNested(t().label, true)}
            </a>
          </Show>
        )}
      </Match>
    </Switch>
  );
}

function inlineTokensEqual(a: InlineToken, b: InlineToken): boolean {
  if (a.type !== b.type) {
    return false;
  }
  if (a.type === "link" && b.type === "link") {
    return a.label === b.label && a.href === b.href;
  }
  if (a.type === "image" && b.type === "image") {
    return a.alt === b.alt && a.src === b.src;
  }
  if (a.type === "file-reference" && b.type === "file-reference") {
    return (
      a.label === b.label &&
      a.reference.path === b.reference.path &&
      a.reference.line === b.reference.line
    );
  }
  if ("value" in a && "value" in b) {
    return a.value === b.value;
  }
  return false;
}

function InlineContent(props: {
  text: string;
  media?: MarkdownMediaContext | undefined;
  depth?: number;
  insideLink?: boolean;
}) {
  const depth = () => props.depth ?? 0;
  const insideLink = () => props.insideLink === true;
  const tokens = createMemo<readonly InlineToken[]>((prev) => {
    const next = parseInlineMarkdown(props.text);
    if (!prev || prev.length === 0 || next.length === 0) {
      return next;
    }
    const minLen = Math.min(prev.length, next.length);
    let shared: InlineToken[] | null = null;
    let allSame = prev.length === next.length;
    for (let i = 0; i < minLen; i += 1) {
      const prevToken = prev[i];
      const nextToken = next[i];
      if (prevToken && nextToken && inlineTokensEqual(prevToken, nextToken)) {
        if (!shared) {
          shared = next.slice();
        }
        shared[i] = prevToken;
      } else {
        allSame = false;
      }
    }
    if (allSame) {
      return prev;
    }
    return shared ?? next;
  });
  const isPlainSingle = createMemo(() => {
    const list = tokens();
    return list.length === 1 && list[0]?.type === "text";
  });
  const plainText = () => {
    const first = tokens()[0];
    return first?.type === "text" ? first.value : "";
  };

  return (
    <Show when={!isPlainSingle()} fallback={plainText()}>
      <Index each={tokens()}>
        {(token) => (
          <InlineTokenView
            token={token()}
            media={props.media}
            depth={depth()}
            insideLink={insideLink()}
          />
        )}
      </Index>
    </Show>
  );
}

function CodeBlockView(props: {
  lang: string;
  code: string;
  closed: boolean;
  streaming: boolean;
  highlightClient: ShikiHighlightClient;
}) {
  const isStreamingOpen = () => props.streaming && !props.closed;
  const shikiLang = createMemo(() => resolveShikiLang(props.lang));
  const shouldHighlight = createMemo(
    () => !isStreamingOpen() && props.code.length > 0 && shikiLang() !== "text",
  );
  const codeLines = createMemo<readonly string[] | null>(() => {
    if (!shouldHighlight()) {
      return null;
    }
    const split = props.code.split("\n");
    return split.length <= MAX_HIGHLIGHT_LINES ? split : null;
  });

  const cachedTokens = createMemo<HighlightedLines | null>(() => {
    const lines = codeLines();
    if (!lines) {
      return null;
    }
    return props.highlightClient.getCachedHighlight?.(shikiLang(), lines) ?? null;
  });

  const [asyncTokens, setAsyncTokens] = createSignal<{
    readonly code: string;
    readonly lang: string;
    readonly tokens: HighlightedLines;
  } | null>(null);

  createEffect(() => {
    const lines = codeLines();
    const lang = shikiLang();
    const code = props.code;
    setAsyncTokens(null);
    if (!lines || lang === "text" || cachedTokens() !== null) {
      return;
    }
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void props.highlightClient.highlightLines(lang, lines).then((tokens) => {
      if (!cancelled) {
        setAsyncTokens({ code, lang, tokens });
      }
    });
  });

  const highlightedTokens = createMemo<HighlightedLines | null>(() => {
    const cached = cachedTokens();
    if (cached !== null) {
      return cached;
    }
    const hit = asyncTokens();
    if (hit !== null && hit.code === props.code && hit.lang === shikiLang()) {
      return hit.tokens;
    }
    return null;
  });

  const [copied, setCopied] = createSignal(false);
  let resetSignal: AbortSignal | null = null;
  let resetHandler: (() => void) | null = null;

  const clearCopiedReset = () => {
    if (resetSignal && resetHandler) {
      resetSignal.removeEventListener("abort", resetHandler);
    }
    resetSignal = null;
    resetHandler = null;
  };

  createEffect(
    on(
      () => props.code,
      () => {
        clearCopiedReset();
        setCopied(false);
      },
    ),
  );
  onCleanup(clearCopiedReset);

  const handleCopy = () => {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) {
      return;
    }
    void clipboard
      .writeText(props.code)
      .then(() => {
        clearCopiedReset();
        setCopied(true);
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
          const signal = AbortSignal.timeout(COPY_FEEDBACK_MS);
          const onAbort = () => {
            setCopied(false);
            resetSignal = null;
            resetHandler = null;
          };
          resetSignal = signal;
          resetHandler = onAbort;
          signal.addEventListener("abort", onAbort, { once: true });
        }
      })
      .catch(() => {
        clearCopiedReset();
        setCopied(false);
      });
  };

  const displayLang = () => props.lang.trim() || "text";

  return (
    <div class="ap-md-code-card" data-code-lang={displayLang()}>
      <div class="ap-md-code-head">
        <span class="ap-md-code-lang">{displayLang()}</span>
        <div class="ap-md-code-actions">
          <Show
            when={!isStreamingOpen()}
            fallback={<span class="ap-md-code-streaming">streaming…</span>}
          >
            <Show when={props.code.length > 0}>
              <button
                type="button"
                class="ap-md-copy-btn"
                data-markdown-copy-code=""
                data-copied={copied() ? "true" : "false"}
                aria-label={copied() ? "Copied code" : "Copy code"}
                onClick={handleCopy}
              >
                <Show when={copied()} fallback={<CopyIcon />}>
                  <CheckIcon />
                </Show>
                <span>{copied() ? "Copied" : "Copy"}</span>
              </button>
            </Show>
          </Show>
        </div>
      </div>
      <pre class="ap-code-block ap-md-code-pre ap-scroll">
        <code>
          <Show when={highlightedTokens()} fallback={props.code}>
            {(tokens) => (
              <For each={tokens()}>
                {(line, idx) => (
                  <>
                    {idx() > 0 ? "\n" : ""}
                    <For each={line}>
                      {(tok) =>
                        tok.color ? (
                          <span style={{ color: tok.color }}>{tok.content}</span>
                        ) : (
                          tok.content
                        )
                      }
                    </For>
                  </>
                )}
              </For>
            )}
          </Show>
        </code>
      </pre>
    </div>
  );
}

function HeadingBlockView(props: {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  media?: MarkdownMediaContext | undefined;
}) {
  // Shift by one level (h2..h6) so the workspace header `main header h1` stays the page's unique h1.
  return (
    <Switch>
      <Match when={props.level === 1}>
        <h2 class="ap-md-heading ap-md-h1">
          <InlineContent text={props.text} media={props.media} />
        </h2>
      </Match>
      <Match when={props.level === 2}>
        <h3 class="ap-md-heading ap-md-h2">
          <InlineContent text={props.text} media={props.media} />
        </h3>
      </Match>
      <Match when={props.level === 3}>
        <h4 class="ap-md-heading ap-md-h3">
          <InlineContent text={props.text} media={props.media} />
        </h4>
      </Match>
      <Match when={props.level === 4}>
        <h5 class="ap-md-heading ap-md-h4">
          <InlineContent text={props.text} media={props.media} />
        </h5>
      </Match>
      <Match when={props.level === 5}>
        <h6 class="ap-md-heading ap-md-h5">
          <InlineContent text={props.text} media={props.media} />
        </h6>
      </Match>
      <Match when={props.level === 6}>
        <h6 class="ap-md-heading ap-md-h6">
          <InlineContent text={props.text} media={props.media} />
        </h6>
      </Match>
    </Switch>
  );
}

function alignmentStyle(
  align: TableAlignment | undefined,
): { "text-align": Exclude<TableAlignment, null> } | undefined {
  return align ? { "text-align": align } : undefined;
}

function extractInlinePlainText(text: string, depth = 0): string {
  if (depth >= MAX_INLINE_DEPTH || text.length === 0) {
    return text;
  }
  const tokens = parseInlineMarkdown(text);
  let out = "";
  for (const token of tokens) {
    if (token.type === "text" || token.type === "code") {
      out += token.value;
    } else if (token.type === "strong" || token.type === "em" || token.type === "del") {
      out += extractInlinePlainText(token.value, depth + 1);
    } else if (token.type === "link" || token.type === "file-reference") {
      out += extractInlinePlainText(token.label, depth + 1);
    } else if (token.type === "image") {
      out += token.alt;
    }
  }
  return out;
}

function buildTableAccessibleLabel(headers: readonly string[]): string {
  const parts: string[] = [];
  for (const header of headers) {
    const plain = extractInlinePlainText(header).trim();
    if (plain.length > 0) {
      parts.push(plain);
      if (parts.length === 3) {
        break;
      }
    }
  }
  if (parts.length === 0) {
    return "Table";
  }
  const summary = parts.join(", ");
  return summary.length > 80 ? `Table: ${summary.slice(0, 79)}…` : `Table: ${summary}`;
}

function TableBlockView(props: {
  headers: readonly string[];
  alignments: readonly TableAlignment[];
  rows: readonly (readonly string[])[];
  media?: MarkdownMediaContext | undefined;
}) {
  const label = createMemo(() => buildTableAccessibleLabel(props.headers));
  return (
    <figure
      class="ap-md-table-wrap ap-scroll"
      aria-label={label()}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable table wrapper needs focus for keyboard horizontal scrolling (e.g. Safari).
      tabindex="0"
    >
      <table class="ap-md-table">
        <thead>
          <tr>
            <Index each={props.headers}>
              {(header, colIdx) => {
                const align = () => props.alignments[colIdx] ?? null;
                return (
                  <th scope="col" data-align={align() ?? undefined} style={alignmentStyle(align())}>
                    <InlineContent text={header()} media={props.media} />
                  </th>
                );
              }}
            </Index>
          </tr>
        </thead>
        <Show when={props.rows.length > 0}>
          <tbody>
            <Index each={props.rows}>
              {(row) => (
                <tr>
                  <Index each={row()}>
                    {(cell, colIdx) => {
                      const align = () => props.alignments[colIdx] ?? null;
                      return (
                        <td data-align={align() ?? undefined} style={alignmentStyle(align())}>
                          <InlineContent text={cell()} media={props.media} />
                        </td>
                      );
                    }}
                  </Index>
                </tr>
              )}
            </Index>
          </tbody>
        </Show>
      </table>
    </figure>
  );
}

function ListItemView(props: {
  text: string;
  nestedBlocks?: readonly MarkdownBlock[] | undefined;
  streaming: boolean;
  media?: MarkdownMediaContext | undefined;
  highlightClient: ShikiHighlightClient;
  depth: number;
}) {
  const task = createMemo(() => parseTaskListItem(props.text));
  return (
    <li
      class={task() ? "ap-md-task-item" : undefined}
      data-checked={task() ? (task()?.checked ? "true" : "false") : undefined}
    >
      <Show when={task()} fallback={<InlineContent text={props.text} media={props.media} />}>
        {(t) => (
          <div class="ap-md-task-row">
            <input
              type="checkbox"
              class="ap-md-checkbox"
              checked={t().checked}
              disabled
              aria-label={t().checked ? "Completed" : "Not completed"}
            />
            <span class="ap-md-task-text">
              <InlineContent text={t().text} media={props.media} />
            </span>
          </div>
        )}
      </Show>
      <Show
        when={props.nestedBlocks && props.nestedBlocks.length > 0 && props.depth < MAX_BLOCK_DEPTH}
      >
        <Index each={props.nestedBlocks ?? []}>
          {(child) => (
            <BlockView
              block={child()}
              streaming={props.streaming}
              media={props.media}
              highlightClient={props.highlightClient}
              depth={props.depth + 1}
            />
          )}
        </Index>
      </Show>
    </li>
  );
}

function BlockquoteBlockView(props: {
  text: string;
  streaming: boolean;
  media?: MarkdownMediaContext | undefined;
  highlightClient: ShikiHighlightClient;
  depth: number;
}) {
  const innerParsed = createMemo<IncrementalParseState>((prev) =>
    props.depth < MAX_BLOCK_DEPTH
      ? parseMarkdownIncremental(prev, props.text)
      : { source: "", sealedEndOffset: 0, sealedBlocks: [], tailBlocks: [] },
  );
  const innerBlocks = createMemo(() => getAllMarkdownBlocks(innerParsed()));

  return (
    <blockquote class="ap-md-blockquote">
      <Show
        when={props.depth < MAX_BLOCK_DEPTH && innerBlocks().length > 0}
        fallback={
          <p class="ap-md-p">
            <InlineContent text={props.text} media={props.media} />
          </p>
        }
      >
        <Index each={innerBlocks()}>
          {(child) => (
            <BlockView
              block={child()}
              streaming={props.streaming}
              media={props.media}
              highlightClient={props.highlightClient}
              depth={props.depth + 1}
            />
          )}
        </Index>
      </Show>
    </blockquote>
  );
}

function BlockView(props: {
  block: MarkdownBlock;
  streaming: boolean;
  media?: MarkdownMediaContext | undefined;
  highlightClient: ShikiHighlightClient;
  depth: number;
}) {
  return (
    <Switch>
      <Match when={props.block.type === "heading" && props.block}>
        {(b) => <HeadingBlockView level={b().level} text={b().text} media={props.media} />}
      </Match>

      <Match when={props.block.type === "code" && props.block}>
        {(b) => (
          <CodeBlockView
            lang={b().lang}
            code={b().code}
            closed={b().closed}
            streaming={props.streaming}
            highlightClient={props.highlightClient}
          />
        )}
      </Match>

      <Match when={props.block.type === "table" && props.block}>
        {(b) => (
          <TableBlockView
            headers={b().headers}
            alignments={b().alignments}
            rows={b().rows}
            media={props.media}
          />
        )}
      </Match>

      <Match when={props.block.type === "list" && props.block.ordered && props.block}>
        {(b) => (
          <ol start={b().start} class="ap-md-list ap-md-ol">
            <Index each={b().items}>
              {(item, idx) => (
                <ListItemView
                  text={item()}
                  nestedBlocks={b().children?.[idx]}
                  streaming={props.streaming}
                  media={props.media}
                  highlightClient={props.highlightClient}
                  depth={props.depth}
                />
              )}
            </Index>
          </ol>
        )}
      </Match>

      <Match when={props.block.type === "list" && !props.block.ordered && props.block}>
        {(b) => (
          <ul class="ap-md-list ap-md-ul">
            <Index each={b().items}>
              {(item, idx) => (
                <ListItemView
                  text={item()}
                  nestedBlocks={b().children?.[idx]}
                  streaming={props.streaming}
                  media={props.media}
                  highlightClient={props.highlightClient}
                  depth={props.depth}
                />
              )}
            </Index>
          </ul>
        )}
      </Match>

      <Match when={props.block.type === "blockquote" && props.block}>
        {(b) => (
          <BlockquoteBlockView
            text={b().text}
            streaming={props.streaming}
            media={props.media}
            highlightClient={props.highlightClient}
            depth={props.depth}
          />
        )}
      </Match>

      <Match when={props.block.type === "hr"}>
        <hr class="ap-md-hr" />
      </Match>

      <Match when={props.block.type === "paragraph" && props.block}>
        {(b) => (
          <p class="ap-md-p">
            <InlineContent text={b().text} media={props.media} />
          </p>
        )}
      </Match>
    </Switch>
  );
}

export interface MarkdownRendererProps {
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  readonly text: string;
  readonly streaming?: boolean;
  readonly turnId?: string | undefined;
  readonly resolveMediaArtifact?: ((src: string) => MediaArtifact | undefined) | undefined;
  readonly mediaArtifacts?:
    | readonly MediaArtifact[]
    | Readonly<Record<string, MediaArtifact>>
    | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
  readonly highlightClient?: ShikiHighlightClient | undefined;
}

/**
 * Single zero-layout-shift Markdown renderer used identically during streaming and after completion.
 * Sealed blocks keep stable references in their own memoized For list while only the trailing
 * open blocks update in place via Index without tearing down DOM nodes on each streamed chunk.
 */
export function MarkdownRenderer(props: MarkdownRendererProps) {
  const ctx = useMediaContext();
  const parsed = createMemo<IncrementalParseState>((prev) =>
    parseMarkdownIncremental(prev, props.text),
  );
  const sealedBlocks = createMemo(() => parsed().sealedBlocks);
  const tailBlocks = createMemo(() => parsed().tailBlocks);
  const highlightClient = () => props.highlightClient ?? getSharedShikiHighlightClient();

  const mediaContext: MarkdownMediaContext = {
    get onPreviewFile() {
      return props.onPreviewFile;
    },
    resolveFileReferenceUrl: (file) => props.resolveFileReferenceUrl?.(file) ?? null,
    resolveMediaArtifact: (src: string) => {
      if (props.resolveMediaArtifact) {
        return props.resolveMediaArtifact(src);
      }
      const artifacts = props.mediaArtifacts ?? ctx?.mediaArtifacts();
      return resolveTurnMediaArtifact(artifacts, props.turnId, src);
    },
    get mediaSession() {
      return props.mediaSession ?? ctx?.mediaSession;
    },
    get mediaDeliveryMode() {
      return props.mediaDeliveryMode ?? ctx?.mediaDeliveryMode();
    },
  };

  return (
    <div class="ap-markdown min-w-0">
      <For each={sealedBlocks()}>
        {(block) => (
          <BlockView
            block={block}
            streaming={false}
            media={mediaContext}
            highlightClient={highlightClient()}
            depth={0}
          />
        )}
      </For>
      <Index each={tailBlocks()}>
        {(block) => (
          <BlockView
            block={block()}
            streaming={props.streaming === true}
            media={mediaContext}
            highlightClient={highlightClient()}
            depth={0}
          />
        )}
      </Index>
    </div>
  );
}
