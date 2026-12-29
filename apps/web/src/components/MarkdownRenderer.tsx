import type { MediaArtifact, MediaDeliveryMode } from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  type JSX,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
  untrack,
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
import { parseDiagram } from "../mermaid-diagram.js";
import { getSharedShikiHighlightClient, type ShikiHighlightClient } from "../shiki-client.js";
import { encodeSvgDataUrl } from "../svg-preview.js";
import { MediaGalleryItem, useMediaContext } from "./MediaGallery.js";
import { MermaidDiagramView } from "./MermaidDiagramView.js";
import { textOnlyPreview } from "./TextOnlyPreview.js";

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
  if (
    ext === "mp3" ||
    ext === "wav" ||
    ext === "flac" ||
    ext === "ogg" ||
    ext === "opus" ||
    ext === "m4a" ||
    ext === "aac" ||
    ext === "aif" ||
    ext === "aiff" ||
    ext === "aifc" ||
    ext === "weba"
  ) {
    return "audio";
  }
  return "file";
}

function renderFileChipIcon(kind: FileChipKind): JSX.Element {
  switch (kind) {
    case "video":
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
          data-file-chip-kind="video"
          aria-hidden="true"
        >
          <rect width="18" height="14" x="3" y="5" rx="2.5" />
          <polygon points="10,9.5 15.5,12 10,14.5" fill="currentColor" stroke="none" />
        </svg>
      );
    case "image":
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
          data-file-chip-kind="image"
          aria-hidden="true"
        >
          <rect width="18" height="18" x="3" y="3" rx="2.5" />
          <circle cx="9" cy="9" r="1.5" />
          <path d="m21 15-4.5-4.5a2 2 0 0 0-2.83 0L6 18" />
        </svg>
      );
    case "audio":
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
          data-file-chip-kind="audio"
          aria-hidden="true"
        >
          <path d="M4 10v4" />
          <path d="M8 6v12" />
          <path d="M12 3v18" />
          <path d="M16 7v10" />
          <path d="M20 10v4" />
        </svg>
      );
    case "file":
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
          data-file-chip-kind="file"
          aria-hidden="true"
        >
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
          <path d="M14 2v5h5" />
          <path d="M8 13h8" />
          <path d="M8 17h5" />
        </svg>
      );
  }
}

function FileChipIcon(props: { kind: FileChipKind }) {
  return <>{renderFileChipIcon(props.kind)}</>;
}

function HostPathFileChip(props: { reference: LocalFileReference }) {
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
    <>
      <button
        type="button"
        class="ap-md-file-chip"
        aria-expanded={showPath()}
        onClick={() => setShowPath(!showPath())}
      >
        <FileChipIcon kind={fileKind()} />
        <span class="ap-md-file-chip-label">
          <span class="ap-md-file-chip-name">{fileName()}</span>
          <Show when={lineSuffix()}>
            {(suffix) => <span class="ap-md-file-chip-line">{suffix()}</span>}
          </Show>
        </span>
      </button>
      <Show when={showPath()}>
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
    </>
  );
}

function FileReferenceView(props: {
  reference: LocalFileReference;
  href: string | null;
  onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
}) {
  const target = () => props.reference.path;
  const fileName = () => target().split(/[/\\]/).at(-1) || target();
  const lineSuffix = () => (props.reference.line ? `#${props.reference.line}` : "");
  const fileKind = () => classifyFileChipKind(target());
  return (
    <span class="ap-md-file-reference">
      <Show
        when={props.onPreviewFile}
        fallback={
          <Show when={props.href} fallback={<HostPathFileChip reference={props.reference} />}>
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
        }
      >
        {(onPreview) => (
          <button
            type="button"
            class="ap-md-file-chip"
            aria-haspopup="dialog"
            onClick={() => onPreview()({ ...props.reference, githubUrl: props.href })}
          >
            <FileChipIcon kind={fileKind()} />
            <span class="ap-md-file-chip-label">
              <span class="ap-md-file-chip-name">{fileName()}</span>
              <Show when={lineSuffix()}>
                {(suffix) => <span class="ap-md-file-chip-line">{suffix()}</span>}
              </Show>
            </span>
          </button>
        )}
      </Show>
    </span>
  );
}

function StaticFileReferenceView(props: {
  reference: LocalFileReference;
  media?: MarkdownMediaContext | undefined;
}) {
  const ref = untrack(() => props.reference);
  const target = ref.path;
  const fileName = target.split(/[/\\]/).at(-1) || target;
  const lineSuffix = ref.line ? `#${ref.line}` : "";
  const fileKind = classifyFileChipKind(target);

  const renderChipBody = (external: boolean): JSX.Element => {
    const icon = renderFileChipIcon(fileKind);
    const lineEl = lineSuffix ? <span class="ap-md-file-chip-line">{lineSuffix}</span> : null;
    const extEl = external ? (
      <span class="ap-md-file-chip-ext" aria-hidden="true">
        {" ↗"}
      </span>
    ) : null;
    return (
      <>
        {icon}
        <span class="ap-md-file-chip-label">
          <span class="ap-md-file-chip-name">{fileName}</span>
          {lineEl}
          {extEl}
        </span>
      </>
    );
  };

  return (
    <span class="ap-md-file-reference">
      <Show
        when={props.media?.onPreviewFile}
        fallback={(() => {
          const href = props.media?.resolveFileReferenceUrl?.(ref) ?? null;
          if (href) {
            const body = renderChipBody(true);
            return (
              <a href={href} target="_blank" rel="noopener noreferrer" class="ap-md-file-chip">
                {body}
              </a>
            );
          }
          return <HostPathFileChip reference={ref} />;
        })()}
      >
        {(onPreview) => {
          const body = renderChipBody(false);
          return (
            <button
              type="button"
              class="ap-md-file-chip"
              aria-haspopup="dialog"
              onClick={() =>
                onPreview()({
                  ...ref,
                  githubUrl: props.media?.resolveFileReferenceUrl?.(ref) ?? null,
                })
              }
            >
              {body}
            </button>
          );
        }}
      </Show>
    </span>
  );
}

function InlineImageView(props: {
  alt: string;
  src: string;
  media?: MarkdownMediaContext | undefined;
}) {
  const matched = createMemo(() => props.media?.resolveMediaArtifact?.(props.src));
  const fallbackKind = () => {
    const kind = classifyFileChipKind(props.src);
    if (kind === "audio") return "Audio";
    if (kind === "video") return "Video";
    return "Image";
  };
  return (
    <Show
      when={matched()}
      fallback={
        <span data-markdown-image-fallback="true" class="ap-md-image-fallback">
          {`[${fallbackKind()}: ${props.alt || props.src}]`}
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
        {(t) => <InlineImageView alt={t().alt} src={t().src} media={props.media} />}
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

function renderStaticInline(
  text: string,
  media: MarkdownMediaContext | undefined,
  depth: number,
  insideLink: boolean,
): JSX.Element {
  const tokens = parseInlineMarkdown(text);
  if (tokens.length === 0) {
    return "";
  }
  if (tokens.length === 1 && tokens[0]?.type === "text") {
    return tokens[0].value;
  }
  return tokens.map((token) => renderStaticInlineToken(token, media, depth, insideLink));
}

function renderStaticInlineToken(
  token: InlineToken,
  media: MarkdownMediaContext | undefined,
  depth: number,
  insideLink: boolean,
): JSX.Element {
  switch (token.type) {
    case "text":
      return token.value;
    case "code": {
      const val = token.value;
      return <code class="ap-md-inline-code">{val}</code>;
    }
    case "strong": {
      const children =
        depth < MAX_INLINE_DEPTH
          ? renderStaticInline(token.value, media, depth + 1, insideLink)
          : token.value;
      return <strong class="ap-md-strong">{children}</strong>;
    }
    case "em": {
      const children =
        depth < MAX_INLINE_DEPTH
          ? renderStaticInline(token.value, media, depth + 1, insideLink)
          : token.value;
      return <em class="ap-md-em">{children}</em>;
    }
    case "del": {
      const children =
        depth < MAX_INLINE_DEPTH
          ? renderStaticInline(token.value, media, depth + 1, insideLink)
          : token.value;
      return <del class="ap-md-del">{children}</del>;
    }
    case "image": {
      const alt = token.alt;
      const src = token.src;
      return <InlineImageView alt={alt} src={src} media={media} />;
    }
    case "file-reference": {
      if (insideLink) {
        return extractInlinePlainText(token.label, depth + 1);
      }
      const ref = token.reference;
      return <StaticFileReferenceView reference={ref} media={media} />;
    }
    case "link": {
      const children =
        depth < MAX_INLINE_DEPTH
          ? renderStaticInline(token.label, media, depth + 1, true)
          : token.label;
      if (insideLink) {
        return children;
      }
      const href = token.href;
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" class="ap-md-link">
          {children}
        </a>
      );
    }
  }
}

function renderHighlightedCodeTokens(tokens: HighlightedLines): JSX.Element {
  return untrack(() => {
    const out: JSX.Element[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (i > 0) {
        out.push("\n");
      }
      const line = tokens[i];
      if (!line) {
        continue;
      }
      for (let j = 0; j < line.length; j += 1) {
        const tok = line[j];
        if (!tok) {
          continue;
        }
        const content = tok.content;
        const color = tok.color;
        if (color) {
          out.push(<span style={{ color }}>{content}</span>);
        } else {
          out.push(content);
        }
      }
    }
    return out;
  });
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
  const isMermaid = createMemo(() => {
    const lang = props.lang.trim().toLowerCase();
    return !isStreamingOpen() && (lang === "mermaid" || lang === "mmd");
  });
  const canRenderMermaid = createMemo(() => {
    if (!isMermaid()) return false;
    const diagram = parseDiagram(props.code);
    return diagram.complete && diagram.nodes.length > 0;
  });
  const [mermaidMode, setMermaidMode] = createSignal<"diagram" | "source">("diagram");
  const svgDataUrl = createMemo(() => {
    const lang = props.lang.trim().toLowerCase();
    if (isStreamingOpen() || lang !== "svg" || textOnlyPreview()) return null;
    return encodeSvgDataUrl(props.code);
  });
  const [svgMode, setSvgMode] = createSignal<"preview" | "source">("preview");
  createEffect(
    on(
      () => props.code,
      () => {
        setMermaidMode("diagram");
        setSvgMode("preview");
      },
    ),
  );

  return (
    <div class="ap-md-code-card" data-code-lang={displayLang()}>
      <div class="ap-md-code-head">
        <span class="ap-md-code-lang">{displayLang()}</span>
        <div class="ap-md-code-actions">
          <Show
            when={!isStreamingOpen()}
            fallback={<span class="ap-md-code-streaming">streaming…</span>}
          >
            <Show when={canRenderMermaid()}>
              <button
                type="button"
                class="ap-md-copy-btn"
                data-mermaid-toggle=""
                aria-pressed={mermaidMode() === "diagram"}
                onClick={() =>
                  setMermaidMode((prev) => (prev === "diagram" ? "source" : "diagram"))
                }
              >
                <span>{mermaidMode() === "diagram" ? tr("Source") : tr("Diagram")}</span>
              </button>
            </Show>
            <Show when={svgDataUrl()}>
              <button
                type="button"
                class="ap-md-copy-btn"
                data-svg-toggle=""
                aria-pressed={svgMode() === "preview"}
                onClick={() => setSvgMode((prev) => (prev === "preview" ? "source" : "preview"))}
              >
                <span>{svgMode() === "preview" ? tr("Source") : tr("Preview")}</span>
              </button>
            </Show>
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
      <Switch
        fallback={
          <pre class="ap-code-block ap-md-code-pre ap-scroll">
            <code>
              <Show when={highlightedTokens()} fallback={props.code}>
                {(tokens) => <>{renderHighlightedCodeTokens(tokens())}</>}
              </Show>
            </code>
          </pre>
        }
      >
        <Match when={canRenderMermaid() && mermaidMode() === "diagram"}>
          <MermaidDiagramView text={props.code} compact />
        </Match>
        <Match when={svgMode() === "preview" && svgDataUrl()}>
          {(url) => (
            <div
              class="flex items-center justify-center overflow-auto p-3 ap-fill-panel"
              data-svg-preview="true"
            >
              <img
                src={url()}
                alt="SVG diagram"
                referrerpolicy="no-referrer"
                class="max-h-96 max-w-full object-contain"
              />
            </div>
          )}
        </Match>
      </Switch>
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

function renderStaticBlock(
  block: MarkdownBlock,
  media: MarkdownMediaContext | undefined,
  highlightClient: ShikiHighlightClient,
  depth: number,
): JSX.Element {
  switch (block.type) {
    case "heading": {
      const content = renderStaticInline(block.text, media, 0, false);
      switch (block.level) {
        case 1:
          return <h2 class="ap-md-heading ap-md-h1">{content}</h2>;
        case 2:
          return <h3 class="ap-md-heading ap-md-h2">{content}</h3>;
        case 3:
          return <h4 class="ap-md-heading ap-md-h3">{content}</h4>;
        case 4:
          return <h5 class="ap-md-heading ap-md-h4">{content}</h5>;
        case 5:
          return <h6 class="ap-md-heading ap-md-h5">{content}</h6>;
        case 6:
          return <h6 class="ap-md-heading ap-md-h6">{content}</h6>;
      }
      break;
    }
    case "code": {
      const lang = block.lang;
      const code = block.code;
      const closed = block.closed;
      return (
        <CodeBlockView
          lang={lang}
          code={code}
          closed={closed}
          streaming={false}
          highlightClient={highlightClient}
        />
      );
    }
    case "table": {
      const label = buildTableAccessibleLabel(block.headers);
      const alignments = block.alignments;
      const headCells = block.headers.map((header, colIdx) => {
        const align = alignments[colIdx] ?? null;
        const content = renderStaticInline(header, media, 0, false);
        if (align) {
          return (
            <th scope="col" data-align={align} style={{ "text-align": align }}>
              {content}
            </th>
          );
        }
        return <th scope="col">{content}</th>;
      });
      const bodyEl =
        block.rows.length > 0
          ? (() => {
              const rowEls = block.rows.map((row) => {
                const cellEls = row.map((cell, colIdx) => {
                  const align = alignments[colIdx] ?? null;
                  const content = renderStaticInline(cell, media, 0, false);
                  if (align) {
                    return (
                      <td data-align={align} style={{ "text-align": align }}>
                        {content}
                      </td>
                    );
                  }
                  return <td>{content}</td>;
                });
                return <tr>{cellEls}</tr>;
              });
              return <tbody>{rowEls}</tbody>;
            })()
          : null;
      return (
        <figure
          class="ap-md-table-wrap ap-scroll"
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Scrollable table wrapper needs focus for keyboard horizontal scrolling (e.g. Safari).
          tabindex="0"
        >
          <table class="ap-md-table">
            <thead>
              <tr>{headCells}</tr>
            </thead>
            {bodyEl}
          </table>
        </figure>
      );
    }
    case "list": {
      const itemEls = block.items.map((itemText, idx) => {
        const task = parseTaskListItem(itemText);
        const nested = block.children?.[idx];
        const nestedEls =
          nested && nested.length > 0 && depth < MAX_BLOCK_DEPTH
            ? nested.map((child) => renderStaticBlock(child, media, highlightClient, depth + 1))
            : null;
        if (task) {
          const checked = task.checked;
          const checkedAttr = checked ? "true" : "false";
          const ariaLabel = checked ? "Completed" : "Not completed";
          const taskContent = renderStaticInline(task.text, media, 0, false);
          return (
            <li class="ap-md-task-item" data-checked={checkedAttr}>
              <div class="ap-md-task-row">
                <input
                  type="checkbox"
                  class="ap-md-checkbox"
                  checked={checked}
                  disabled
                  aria-label={ariaLabel}
                />
                <span class="ap-md-task-text">{taskContent}</span>
              </div>
              {nestedEls}
            </li>
          );
        }
        const content = renderStaticInline(itemText, media, 0, false);
        return (
          <li>
            {content}
            {nestedEls}
          </li>
        );
      });
      if (block.ordered) {
        const start = block.start;
        return (
          <ol start={start} class="ap-md-list ap-md-ol">
            {itemEls}
          </ol>
        );
      }
      return <ul class="ap-md-list ap-md-ul">{itemEls}</ul>;
    }
    case "blockquote": {
      if (depth < MAX_BLOCK_DEPTH) {
        const innerBlocks = getAllMarkdownBlocks(parseMarkdownIncremental(undefined, block.text));
        if (innerBlocks.length > 0) {
          const innerEls = innerBlocks.map((child) =>
            renderStaticBlock(child, media, highlightClient, depth + 1),
          );
          return <blockquote class="ap-md-blockquote">{innerEls}</blockquote>;
        }
      }
      const content = renderStaticInline(block.text, media, 0, false);
      return (
        <blockquote class="ap-md-blockquote">
          <p class="ap-md-p">{content}</p>
        </blockquote>
      );
    }
    case "hr":
      return <hr class="ap-md-hr" />;
    case "paragraph": {
      const content = renderStaticInline(block.text, media, 0, false);
      return <p class="ap-md-p">{content}</p>;
    }
  }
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

function StaticMarkdownBlocks(props: {
  text: string;
  media: MarkdownMediaContext;
  highlightClient: ShikiHighlightClient;
}) {
  const nodes = createMemo(() => {
    const text = props.text;
    const client = props.highlightClient;
    return untrack(() => {
      const blocks = getAllMarkdownBlocks(parseMarkdownIncremental(undefined, text));
      return blocks.map((block) => renderStaticBlock(block, props.media, client, 0));
    });
  });
  return <>{nodes()}</>;
}

function StreamingMarkdownBlocks(props: {
  text: string;
  streaming: boolean;
  media: MarkdownMediaContext;
  highlightClient: ShikiHighlightClient;
}) {
  const parsed = createMemo<IncrementalParseState>((prev) =>
    parseMarkdownIncremental(prev, props.text),
  );
  const sealedBlocks = createMemo(() => parsed().sealedBlocks);
  const tailBlocks = createMemo(() => parsed().tailBlocks);
  return (
    <>
      <For each={sealedBlocks()}>
        {(block) => untrack(() => renderStaticBlock(block, props.media, props.highlightClient, 0))}
      </For>
      <Index each={tailBlocks()}>
        {(block) => (
          <BlockView
            block={block()}
            streaming={props.streaming}
            media={props.media}
            highlightClient={props.highlightClient}
            depth={0}
          />
        )}
      </Index>
    </>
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
 * Completed messages and sealed streaming blocks render as static DOM trees (zero per-token reactive
 * computations), while live trailing streaming blocks update in place via Index without remounting.
 */
export function MarkdownRenderer(props: MarkdownRendererProps) {
  const ctx = useMediaContext();
  const highlightClient = () => props.highlightClient ?? getSharedShikiHighlightClient();
  // One-way latch: messages mounted while streaming stay in incremental mode upon completion
  // so trailing DOM nodes never remount or flicker when `streaming` flips true -> false.
  let everStreamed = untrack(() => props.streaming === true);
  const useStreamingMode = createMemo(() => {
    if (props.streaming === true) {
      everStreamed = true;
    }
    return everStreamed;
  });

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
      <Show
        when={useStreamingMode()}
        fallback={
          <StaticMarkdownBlocks
            text={props.text}
            media={mediaContext}
            highlightClient={highlightClient()}
          />
        }
      >
        <StreamingMarkdownBlocks
          text={props.text}
          streaming={props.streaming === true}
          media={mediaContext}
          highlightClient={highlightClient()}
        />
      </Show>
    </div>
  );
}
