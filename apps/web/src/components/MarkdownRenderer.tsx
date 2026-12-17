import type { MediaArtifact, MediaDeliveryMode } from "@anyprojects/contracts";
import { createMemo, For, Index, Match, Show, Switch } from "solid-js";
import {
  type IncrementalParseState,
  type InlineToken,
  type MarkdownBlock,
  parseInlineMarkdown,
  parseMarkdownIncremental,
  resolveTurnMediaArtifact,
} from "../markdown.js";
import type { MediaSessionManager } from "../media-session.js";
import { MediaGalleryItem, useMediaContext } from "./MediaGallery.js";

export interface MarkdownMediaContext {
  readonly resolveMediaArtifact?: ((src: string) => MediaArtifact | undefined) | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
}

function InlineTokenView(props: { token: InlineToken; media?: MarkdownMediaContext | undefined }) {
  return (
    <Switch>
      <Match when={props.token.type === "text" && props.token}>{(t) => <>{t().value}</>}</Match>
      <Match when={props.token.type === "code" && props.token}>
        {(t) => (
          <code class="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[12.5px] text-sky-300 border border-zinc-700/60">
            {t().value}
          </code>
        )}
      </Match>
      <Match when={props.token.type === "strong" && props.token}>
        {(t) => <strong class="font-semibold text-zinc-50">{t().value}</strong>}
      </Match>
      <Match when={props.token.type === "em" && props.token}>
        {(t) => <em class="italic text-zinc-200">{t().value}</em>}
      </Match>
      <Match when={props.token.type === "image" && props.token}>
        {(t) => {
          const matched = createMemo(() => props.media?.resolveMediaArtifact?.(t().src));
          return (
            <Show
              when={matched()}
              fallback={
                <span data-markdown-image-fallback="true" class="font-mono text-xs text-zinc-400">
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
      <Match when={props.token.type === "link" && props.token}>
        {(t) => (
          <a
            href={t().href}
            target="_blank"
            rel="noopener noreferrer"
            class="text-sky-400 underline decoration-sky-400/50 underline-offset-2 hover:text-sky-300"
          >
            {t().label}
          </a>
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
  if (a.type !== "link" && b.type !== "link" && a.type !== "image" && b.type !== "image") {
    return a.value === b.value;
  }
  return false;
}

function InlineContent(props: { text: string; media?: MarkdownMediaContext | undefined }) {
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
        {(token) => <InlineTokenView token={token()} media={props.media} />}
      </Index>
    </Show>
  );
}

function BlockView(props: {
  block: MarkdownBlock;
  streaming: boolean;
  media?: MarkdownMediaContext | undefined;
}) {
  return (
    <Switch>
      <Match when={props.block.type === "heading" && props.block}>
        {(b) => {
          const sizeClass = () => {
            switch (b().level) {
              case 1:
                return "text-base font-semibold text-zinc-50 mt-3 mb-1";
              case 2:
                return "text-sm font-semibold text-zinc-100 mt-3 mb-1";
              default:
                return "text-[13px] font-semibold text-zinc-200 mt-2 mb-1";
            }
          };
          return (
            <div class={sizeClass()}>
              <InlineContent text={b().text} media={props.media} />
            </div>
          );
        }}
      </Match>

      <Match when={props.block.type === "code" && props.block}>
        {(b) => (
          <div class="my-2 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/90">
            <div class="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/70 px-3 py-1 text-[11px] text-zinc-400">
              <span class="font-mono uppercase tracking-wider">{b().lang || "text"}</span>
              {props.streaming && !b().closed && (
                <span class="text-sky-400/80 font-mono">streaming…</span>
              )}
            </div>
            <pre class="ap-code-block ap-scroll px-3 py-2.5 text-zinc-200">
              <code>{b().code}</code>
            </pre>
          </div>
        )}
      </Match>

      <Match when={props.block.type === "list" && props.block.ordered && props.block}>
        {(b) => (
          <ol
            start={b().start}
            class="my-1.5 list-decimal space-y-1 pl-5 text-[13.5px] leading-relaxed text-zinc-200"
          >
            <Index each={b().items}>
              {(item) => (
                <li>
                  <InlineContent text={item()} media={props.media} />
                </li>
              )}
            </Index>
          </ol>
        )}
      </Match>

      <Match when={props.block.type === "list" && !props.block.ordered && props.block}>
        {(b) => (
          <ul class="my-1.5 list-disc space-y-1 pl-5 text-[13.5px] leading-relaxed text-zinc-200">
            <Index each={b().items}>
              {(item) => (
                <li>
                  <InlineContent text={item()} media={props.media} />
                </li>
              )}
            </Index>
          </ul>
        )}
      </Match>

      <Match when={props.block.type === "blockquote" && props.block}>
        {(b) => (
          <blockquote class="my-2 border-l-2 border-zinc-700 pl-3 text-[13px] italic leading-relaxed text-zinc-400 whitespace-pre-wrap">
            <InlineContent text={b().text} media={props.media} />
          </blockquote>
        )}
      </Match>

      <Match when={props.block.type === "hr"}>
        <hr class="my-3 border-zinc-800" />
      </Match>

      <Match when={props.block.type === "paragraph" && props.block}>
        {(b) => (
          <p class="my-1.5 text-[13.5px] leading-relaxed text-zinc-200 whitespace-pre-wrap break-words">
            <InlineContent text={b().text} media={props.media} />
          </p>
        )}
      </Match>
    </Switch>
  );
}

export interface MarkdownRendererProps {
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

  const mediaContext: MarkdownMediaContext = {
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
        {(block) => <BlockView block={block} streaming={false} media={mediaContext} />}
      </For>
      <Index each={tailBlocks()}>
        {(block) => (
          <BlockView block={block()} streaming={props.streaming === true} media={mediaContext} />
        )}
      </Index>
    </div>
  );
}
