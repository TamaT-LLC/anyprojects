import type {
  DiffFileEntry,
  MediaKind,
  PullRequestInfo,
  ReviewFinding,
  Thread,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadDiffScope,
  ThreadWorktreeInfo,
} from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createSelector,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import {
  addFeedback,
  type FeedbackActions,
  findingFeedback,
  lineFeedback,
} from "../diff-feedback.js";
import {
  createPlainTokens,
  detectShikiLang,
  type HighlightedLines,
  type ParsedDiffLine,
  type PatchTarget,
  parseUnifiedPatch,
  resolvePatchTarget,
} from "../diff-parser.js";
import { isAdoptionAllowedForThread, type ThreadEvidenceState } from "../evidence.js";
import { createMessageSignal, tParts, t as tr } from "../i18n/index.js";
import { clearMediaElementSrc, type MediaSessionManager } from "../media-session.js";
import { getSharedShikiHighlightClient, type ShikiHighlightClient } from "../shiki-client.js";
import { DiffFeedbackBar } from "./DiffFeedbackBar.js";
import {
  buildPullRequestDraftKey,
  type CreatePullRequestFormInput,
  type PullRequestDraftState,
  statusBadgeStyle,
} from "./diff-draft.js";
import { ConflictBadge, collectConflictFiles } from "./EngineBadge.js";
import { EvidenceCard } from "./EvidenceCard.js";
import { useMediaContext } from "./MediaGallery.js";
import { ReviewGuidePanel, type ReviewGuides } from "./ReviewGuidePanel.js";
import { TextOnlyPreview, textOnlyPreview } from "./TextOnlyPreview.js";
import { Button, Card, Input, Textarea } from "./ui/index.js";

export {
  buildPullRequestDraftKey,
  type CreatePullRequestFormInput,
  isPrDraftDirty,
  type PullRequestDraftState,
  shouldClearPrDraftOnAck,
  statusBadgeStyle,
} from "./diff-draft.js";

const SAFE_HTTP_URL_RE = /^https?:\/\//i;
const DIFF_ROW_HEIGHT_PX = 20;
const DIFF_TAB_SIZE = 2; // Matches `.ap-diff-line { tab-size: 2 }` in styles.css
const DIFF_VIRTUALIZE_THRESHOLD = 120;
const DIFF_OVERSCAN_ROWS = 16;
const DEFAULT_DIFF_VIEWPORT_PX = 640;
export const MAX_LOCAL_PR_DRAFTS = 16;

export function upsertBoundedPrDraft(
  prev: Readonly<Record<string, PullRequestDraftState>>,
  key: string,
  nextValue: PullRequestDraftState | null,
  maxEntries = MAX_LOCAL_PR_DRAFTS,
): Record<string, PullRequestDraftState> {
  if (nextValue === null) {
    if (!Object.hasOwn(prev, key)) {
      return prev as Record<string, PullRequestDraftState>;
    }
    const copy = { ...prev };
    delete copy[key];
    return copy;
  }
  const next: Record<string, PullRequestDraftState> = {};
  const keys = Object.keys(prev);
  const keepExistingCount = Math.max(0, maxEntries - 1);
  let existingOtherCount = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] !== key) {
      existingOtherCount += 1;
    }
  }
  let skip = Math.max(0, existingOtherCount - keepExistingCount);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i] as string;
    if (k === key) {
      continue;
    }
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    const existing = prev[k];
    if (existing !== undefined) {
      next[k] = existing;
    }
  }
  if (maxEntries > 0) {
    next[key] = nextValue;
  }
  return next;
}

const DIFF_MEDIA_EXT_TO_KIND: Readonly<Record<string, MediaKind>> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
  avif: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  m4a: "audio",
};

export function classifyDiffMediaExtension(path: string): MediaKind | null {
  const lower = path.trim().toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx < 0 || dotIdx === lower.length - 1) {
    return null;
  }
  const ext = lower.slice(dotIdx + 1);
  if (ext === "svg" || ext === "svgz") {
    return null;
  }
  return Object.hasOwn(DIFF_MEDIA_EXT_TO_KIND, ext) ? (DIFF_MEDIA_EXT_TO_KIND[ext] ?? null) : null;
}

function isLfsPointerPatch(patch: string): boolean {
  return patch.includes("https://git-lfs.github.com/spec/v1");
}

export interface DiffViewerProps {
  readonly onOpenFormalVerification?: (() => void) | undefined;
  readonly projectId?: string | undefined;
  readonly projectName?: string | undefined;
  readonly thread: Thread | undefined;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly diff: ThreadDiffPayload | undefined;
  readonly diffLoading: boolean;
  readonly diffError: string | null | undefined;
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly threads: Readonly<Record<string, Thread>>;
  readonly prs: readonly PullRequestInfo[];
  readonly defaultBaseBranch: string;
  readonly isConnected: boolean;
  readonly isCreatingPr: boolean;
  readonly canCreatePr?: boolean;
  readonly reviewGuides?: ReviewGuides | undefined;
  readonly canGenerateGuide?: boolean;
  readonly writableCheckout?: boolean;
  readonly prDraft?: PullRequestDraftState | undefined;
  readonly onPrDraftChange?:
    | ((key: string, next: PullRequestDraftState | null) => void)
    | undefined;
  readonly feedback?: FeedbackActions | undefined;
  readonly diffScope?: ThreadDiffScope | undefined;
  readonly availableScopes?: readonly ThreadDiffScope[] | undefined;
  readonly onRequestDiff: (scope?: ThreadDiffScope) => void;
  readonly onCreatePullRequest: (input: CreatePullRequestFormInput) => void;
  readonly highlightClient?: ShikiHighlightClient;
  readonly evidence?: ThreadEvidenceState | undefined;
  readonly canRunVerification?: boolean | undefined;
  readonly isTurnActive?: boolean | undefined;
  readonly onRunVerification?: ((baseTarget?: "local" | "remote") => void) | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
}

function sanitizeSafeHttpUrl(url: string): string | null {
  const trimmed = url.trim();
  if (SAFE_HTTP_URL_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function diffRowClass(kind: ParsedDiffLine["kind"]): string {
  switch (kind) {
    case "add":
      return "bg-(--success-surface) text-(--success-fg)";
    case "del":
      return "bg-(--danger-surface) text-(--danger-fg)";
    case "hunk":
      return "bg-(--accent-surface) text-(--accent-fg)";
    case "meta":
      return "text-(--fg-muted)";
    default:
      return "text-(--fg-default)";
  }
}

function diffRowMarker(kind: ParsedDiffLine["kind"]): string {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "-";
    case "context":
      return " ";
    default:
      return "";
  }
}

export function estimateDiffLineColumns(line: ParsedDiffLine): number {
  const text =
    line.kind === "add" || line.kind === "del" || line.kind === "context" ? line.code : line.raw;
  let cols = 0;
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i) ?? 0;
    if (cp > 0xffff) {
      i += 1;
    }
    if (cp === 9) {
      cols = (Math.floor(cols / DIFF_TAB_SIZE) + 1) * DIFF_TAB_SIZE;
    } else if (cp >= 0x1100) {
      cols += 2;
    } else {
      cols += 1;
    }
  }
  return cols;
}

function DiffBlobPane(props: {
  readonly label: "Before" | "After";
  readonly path: string;
  readonly threadId: string;
  readonly repoId?: string | null | undefined;
  readonly blobOid: string;
  readonly kind: MediaKind;
  readonly trustLevel: "trusted" | "untrusted";
  readonly mediaSession: MediaSessionManager;
}) {
  if (textOnlyPreview()) return <TextOnlyPreview path={props.path} />;
  const [url, setUrl] = createSignal<string | null>(null);
  const [lfsNotice, setLfsNotice] = createSignal<string | null>(null);
  const [errorMsg, setErrorMsg] = createMessageSignal();
  const [tapToLoad, setTapToLoad] = createSignal(false);
  const [revealed, setRevealed] = createSignal(false);
  const [disposed, setDisposed] = createSignal(false);
  const [reloadNonce, setReloadNonce] = createSignal(0);
  let imgEl: HTMLImageElement | undefined;
  let videoEl: HTMLVideoElement | undefined;
  let audioEl: HTMLAudioElement | undefined;
  let lastIdentityKey = "";

  const clearElementSrc = () => {
    clearMediaElementSrc(imgEl);
    clearMediaElementSrc(videoEl);
    clearMediaElementSrc(audioEl);
  };

  createEffect(() => {
    const unregister = props.mediaSession.registerMountedView(() => {
      batch(() => {
        clearElementSrc();
        setUrl(null);
        setRevealed(false);
        setDisposed(true);
      });
    });
    const onVisibilityChange = () => {
      if (
        typeof document !== "undefined" &&
        !document.hidden &&
        disposed() &&
        props.trustLevel === "trusted"
      ) {
        batch(() => {
          setDisposed(false);
          setReloadNonce((n) => n + 1);
        });
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    onCleanup(() => {
      unregister();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    });
  });

  onCleanup(() => {
    clearElementSrc();
  });

  createEffect(() => {
    const blobOid = props.blobOid;
    const threadId = props.threadId;
    const repoId = props.repoId;
    const path = props.path;
    const kind = props.kind;
    const trustLevel = props.trustLevel;
    const identityKey = `${threadId}:${blobOid}:${trustLevel}`;
    if (lastIdentityKey !== identityKey) {
      lastIdentityKey = identityKey;
      batch(() => {
        setRevealed(false);
        setDisposed(false);
      });
    }
    const isRevealed = revealed();
    const isDisposed = disposed();
    void reloadNonce();
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    setUrl(null);
    setLfsNotice(null);
    setErrorMsg(null);
    setTapToLoad(false);
    if (isDisposed) {
      return;
    }
    if (trustLevel === "untrusted" && !isRevealed) {
      return;
    }
    void props.mediaSession
      .loadDiffBlob({
        threadId,
        ...(repoId !== undefined ? { repoId } : {}),
        blobOid,
        path,
        kind,
        trustLevel,
        userInitiated: trustLevel === "untrusted" ? isRevealed : true,
      })
      .then((outcome) => {
        if (cancelled) {
          return;
        }
        if (outcome.status === "ready") {
          setUrl(outcome.url);
        } else if (outcome.status === "lfs_pointer") {
          setLfsNotice(outcome.message);
        } else if (outcome.status === "tap_to_load" || outcome.status === "interrupted") {
          setTapToLoad(true);
        } else if (outcome.status === "error" || outcome.status === "transcode_unavailable") {
          setErrorMsg(outcome.message);
        } else {
          setErrorMsg(() => tr("Preview unavailable."));
        }
      });
  });

  createEffect(() => {
    const session = props.mediaSession;
    void props.threadId;
    void props.blobOid;
    const isRevealedUntrusted = props.trustLevel === "untrusted" && revealed() && !disposed();
    if (!isRevealedUntrusted) {
      return;
    }
    const release = session.trackRevealedDiffMedia?.();
    if (release) {
      onCleanup(release);
    }
  });

  const handleReveal = () => {
    batch(() => {
      setDisposed(false);
      setRevealed(true);
    });
  };

  const handleReload = () => {
    batch(() => {
      setDisposed(false);
      setReloadNonce((n) => n + 1);
    });
  };

  const isGated = () => props.trustLevel === "untrusted" && !revealed();

  return (
    <div
      data-diff-media-pane={props.label.toLowerCase()}
      data-diff-blob-oid={props.blobOid}
      data-diff-media-path={props.path}
      class="space-y-1.5 rounded-lg border border-(--border-subtle) bg-(--bg-canvas) p-2"
    >
      <div class="flex items-center justify-between gap-2 text-xs font-mono">
        <span class="shrink-0 whitespace-nowrap font-semibold uppercase tracking-wider text-(--fg-muted)">
          {tr(props.label)}
        </span>
        <span class="min-w-0 truncate text-(--fg-default)" title={props.path}>
          {props.path}
        </span>
      </div>
      <Show when={isGated()}>
        <Button
          size="sm"
          type="button"
          data-untrusted-media-gate="true"
          onClick={handleReveal}
          class="min-w-0 h-auto py-1.5 whitespace-normal text-left flex w-full items-center justify-between gap-2 border-(--untrusted-border) bg-(--untrusted-surface) text-left text-xs text-(--untrusted-fg) hover:bg-(--untrusted-surface)"
        >
          <span class="truncate">
            {tr("Untrusted {p0}: {p1}", { p0: tr(props.kind), p1: props.path })}
          </span>
          <span class="shrink-0 rounded border border-(--untrusted-border) bg-(--untrusted-surface) px-2 py-0.5 font-mono text-xs font-semibold">
            {tr("Load media")}
          </span>
        </Button>
      </Show>
      <Show when={!isGated() && disposed()}>
        <Button
          size="sm"
          type="button"
          data-diff-media-reload="true"
          onClick={handleReload}
          class="min-w-0 h-auto py-1.5 whitespace-normal text-left flex w-full items-center justify-between gap-2 text-left text-xs text-(--accent-fg)"
        >
          <span class="truncate">
            {tr("Disposed — tap to reload {p0} preview", { p0: tr(props.label).toLowerCase() })}
          </span>
          <span class="shrink-0 rounded border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 font-mono text-xs font-semibold">
            {tr("Tap to load")}
          </span>
        </Button>
      </Show>
      <Show when={!isGated() && !disposed() && tapToLoad()}>
        <Button
          size="sm"
          type="button"
          data-diff-media-reload="true"
          onClick={handleReload}
          class="min-w-0 h-auto py-1.5 whitespace-normal text-left flex w-full items-center justify-between gap-2 text-left text-xs text-(--accent-fg)"
        >
          <span class="truncate">
            {tr("Server busy — tap to reload {p0} preview", { p0: tr(props.label).toLowerCase() })}
          </span>
          <span class="shrink-0 rounded border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 font-mono text-xs font-semibold">
            {tr("Tap to load")}
          </span>
        </Button>
      </Show>
      <Show when={!isGated() && !disposed() && lfsNotice()}>
        {(notice) => (
          <div
            data-diff-lfs-notice="true"
            class="rounded border border-(--privileged-border) bg-(--privileged-surface) px-2 py-1.5 text-xs text-(--privileged-fg)"
          >
            {notice()}
          </div>
        )}
      </Show>
      <Show when={!isGated() && !disposed() && !lfsNotice() && errorMsg()}>
        {(err) => <div class="text-xs text-(--fg-muted)">{err()}</div>}
      </Show>
      <Show
        when={!isGated() && !disposed() && !tapToLoad() && !lfsNotice() && !errorMsg() && !url()}
      >
        <div class="text-xs text-(--fg-muted)">
          {tr("Loading {p0} preview…", { p0: tr(props.label).toLowerCase() })}
        </div>
      </Show>
      <Show when={url()}>
        {(resolvedUrl) => (
          <>
            <Show when={props.kind === "image"}>
              <img
                ref={imgEl}
                src={resolvedUrl()}
                alt={`${tr(props.label)}: ${props.path}`}
                class="max-h-64 w-full rounded bg-(--bg-well) object-contain"
              />
            </Show>
            <Show when={props.kind === "video"}>
              <video
                ref={videoEl}
                controls
                playsinline
                preload="metadata"
                src={resolvedUrl()}
                class="max-h-64 w-full rounded bg-(--bg-well)"
              >
                <track kind="captions" />
              </video>
            </Show>
            <Show when={props.kind === "audio"}>
              <audio ref={audioEl} controls preload="metadata" src={resolvedUrl()} class="w-full">
                <track kind="captions" />
              </audio>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

function BinaryMediaDiff(props: {
  readonly file: DiffFileEntry;
  readonly kind: MediaKind;
  readonly threadId: string;
  readonly repoId?: string | null | undefined;
  readonly trustLevel: "trusted" | "untrusted";
  readonly mediaSession: MediaSessionManager;
}) {
  const showBefore = () => props.file.status !== "added" && Boolean(props.file.oldBlobOid);
  const showAfter = () => props.file.status !== "deleted" && Boolean(props.file.newBlobOid);
  const beforePath = () => props.file.oldPath ?? props.file.path;

  return (
    <Show
      when={!isLfsPointerPatch(props.file.patch)}
      fallback={
        <div
          data-diff-lfs-notice="true"
          class="m-2 rounded border border-(--privileged-border) bg-(--privileged-surface) px-3 py-2 text-xs text-(--privileged-fg)"
        >
          {tr(
            "Git LFS pointer file — binary content is stored externally in Git LFS and cannot be previewed inline.",
          )}
        </div>
      }
    >
      <div
        data-diff-binary-media={props.file.status}
        class={`grid gap-2 p-2.5 ${showBefore() && showAfter() ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1"}`}
      >
        <Show when={showBefore() && props.file.oldBlobOid}>
          {(oldOid) => (
            <DiffBlobPane
              label="Before"
              path={beforePath()}
              threadId={props.threadId}
              repoId={props.repoId}
              blobOid={oldOid()}
              kind={props.kind}
              trustLevel={props.trustLevel}
              mediaSession={props.mediaSession}
            />
          )}
        </Show>
        <Show when={showAfter() && props.file.newBlobOid}>
          {(newOid) => (
            <DiffBlobPane
              label="After"
              path={props.file.path}
              threadId={props.threadId}
              repoId={props.repoId}
              blobOid={newOid()}
              kind={props.kind}
              trustLevel={props.trustLevel}
              mediaSession={props.mediaSession}
            />
          )}
        </Show>
      </div>
    </Show>
  );
}

export function UnifiedFilePatch(props: {
  readonly file:
    | DiffFileEntry
    | { readonly binary: false; readonly path: string; readonly patch: string };
  readonly revealTarget?: PatchTarget | undefined;
  readonly feedback?: FeedbackActions | undefined;
  readonly highlightClient: ShikiHighlightClient;
  readonly threadId?: string | undefined;
  readonly repoId?: string | null | undefined;
  readonly trustLevel?: "trusted" | "untrusted" | undefined;
  readonly mediaSession?: MediaSessionManager | undefined;
}) {
  const parsedLines = createMemo<readonly ParsedDiffLine[]>(() =>
    props.file.binary ? [] : parseUnifiedPatch(props.file.patch),
  );

  const codeStrings = createMemo<readonly string[]>(() => {
    const lines = parsedLines();
    const out = new Array<string>(lines.length);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      out[i] =
        line && (line.kind === "add" || line.kind === "del" || line.kind === "context")
          ? line.code
          : "";
    }
    return out;
  });

  const lang = createMemo(() => detectShikiLang(props.file.path));

  const cachedHighlight = createMemo<HighlightedLines | null>(() => {
    const lines = codeStrings();
    const l = lang();
    if (lines.length === 0 || l === "text") {
      return null;
    }
    return props.highlightClient.getCachedHighlight?.(l, lines) ?? null;
  });

  const [asyncHighlighted, setAsyncHighlighted] = createSignal<{
    readonly lines: readonly string[];
    readonly lang: string;
    readonly tokens: HighlightedLines;
  } | null>(null);

  createEffect(() => {
    const lines = codeStrings();
    const l = lang();
    setAsyncHighlighted(null);
    if (lines.length === 0 || l === "text" || cachedHighlight() !== null) {
      return;
    }

    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
      setAsyncHighlighted(null);
    });
    void props.highlightClient.highlightLines(l, lines).then((tokens) => {
      if (!cancelled) {
        setAsyncHighlighted({ lines, lang: l, tokens });
      }
    });
  });

  const resolvedTokens = createMemo<HighlightedLines>(() => {
    const cached = cachedHighlight();
    if (cached !== null) {
      return cached;
    }
    const asyncHit = asyncHighlighted();
    if (asyncHit !== null && asyncHit.lines === codeStrings() && asyncHit.lang === lang()) {
      return asyncHit.tokens;
    }
    return createPlainTokens(codeStrings());
  });

  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportHeight, setViewportHeight] = createSignal(DEFAULT_DIFF_VIEWPORT_PX);
  const [observedScrollWidth, setObservedScrollWidth] = createSignal(0);
  const [showAllLines, setShowAllLines] = createSignal(false);
  const [copiedPatch, setCopiedPatch] = createSignal(false);
  let scrollEl: HTMLElement | undefined;
  let scrollRafId: number | null = null;

  createEffect(
    on(
      () => props.file.path,
      () => {
        setShowAllLines(false);
      },
    ),
  );

  createEffect(
    on(
      () => props.file.patch,
      () => {
        setScrollTop(0);
        setObservedScrollWidth(0);
        setCopiedPatch(false);
        if (scrollEl) {
          scrollEl.scrollTop = 0;
        }
      },
    ),
  );

  const inlineItems = createMemo(
    () =>
      new Map(
        props.feedback?.draft.items
          .filter((item) => item.path === props.file.path && item.side)
          .map((item) => [item.id, item]),
      ),
  );
  const hasInline = createMemo(() => inlineItems().size > 0);
  const revealed = createMemo(() =>
    props.revealTarget ? resolvePatchTarget(parsedLines(), props.revealTarget) : null,
  );
  // パッチ変更時の先頭リセット後に、仮想化で未描画の行にも移動する。
  createEffect(
    on([parsedLines, () => props.revealTarget], ([, target]) => {
      if (!target || !scrollEl) return;
      const index = revealed()?.index ?? 0;
      scrollEl.scrollTop = Math.max(
        0,
        index * DIFF_ROW_HEIGHT_PX - Math.floor((scrollEl.clientHeight || 0) / 2),
      );
      setScrollTop(scrollEl.scrollTop);
      scrollEl.scrollIntoView?.({ block: "nearest" });
      if (hasInline())
        scrollEl.querySelector?.("[data-diff-revealed]")?.scrollIntoView?.({ block: "center" });
    }),
  );

  onCleanup(() => {
    setAsyncHighlighted(null);
    if (scrollRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
  });

  const exceedsVirtualizeThreshold = createMemo(
    () => parsedLines().length >= DIFF_VIRTUALIZE_THRESHOLD,
  );
  const isVirtualized = createMemo(
    () => !hasInline() && !showAllLines() && exceedsVirtualizeThreshold(),
  );

  const toggleShowAllLines = () => {
    if (scrollRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    if (scrollEl) {
      setScrollTop(scrollEl.scrollTop);
      if (scrollEl.clientHeight > 0) {
        setViewportHeight(scrollEl.clientHeight);
      }
      syncObservedHorizontalWidth(scrollEl);
    }
    setShowAllLines((prev) => !prev);
  };

  const handleCopyFullPatch = () => {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) {
      return;
    }
    void clipboard
      .writeText(props.file.patch)
      .then(() => {
        setCopiedPatch(true);
      })
      .catch(() => {
        setCopiedPatch(false);
      });
  };

  const maxVisualColumns = createMemo(() => {
    const all = parsedLines();
    if (!exceedsVirtualizeThreshold()) {
      return 0;
    }
    let maxCols = 0;
    for (let i = 0; i < all.length; i += 1) {
      const line = all[i];
      if (!line) {
        continue;
      }
      const cols = estimateDiffLineColumns(line);
      if (cols > maxCols) {
        maxCols = cols;
      }
    }
    return maxCols;
  });

  const horizontalMinWidth = createMemo(() => {
    const cols = maxVisualColumns();
    // 行番号と差分記号に加え、コメント操作がある場合は w-11 の幅を確保する。
    const estimated = `calc(${cols}ch + 6.5rem${props.feedback ? " + 2.75rem" : ""})`;
    const observed = observedScrollWidth();
    return observed > 0 ? `max(${estimated}, ${observed}px)` : estimated;
  });

  const syncObservedHorizontalWidth = (el: HTMLElement) => {
    if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth) {
      const nextWidth = el.scrollWidth;
      if (nextWidth > observedScrollWidth()) {
        setObservedScrollWidth(nextWidth);
      }
    }
  };

  const visibleRange = createMemo(() => {
    const total = parsedLines().length;
    if (!isVirtualized()) {
      return { start: 0, end: total };
    }
    const top = scrollTop();
    const height = Math.max(viewportHeight(), DEFAULT_DIFF_VIEWPORT_PX);
    const start = Math.max(0, Math.floor(top / DIFF_ROW_HEIGHT_PX) - DIFF_OVERSCAN_ROWS);
    const end = Math.min(
      total,
      Math.ceil((top + height) / DIFF_ROW_HEIGHT_PX) + DIFF_OVERSCAN_ROWS,
    );
    return { start, end };
  });

  const visibleLines = createMemo<readonly ParsedDiffLine[]>(() => {
    const all = parsedLines();
    const range = visibleRange();
    if (range.start === 0 && range.end === all.length) {
      return all;
    }
    return all.slice(range.start, range.end);
  });

  const topSpacerHeight = () => visibleRange().start * DIFF_ROW_HEIGHT_PX;
  const bottomSpacerHeight = () =>
    Math.max(0, parsedLines().length - visibleRange().end) * DIFF_ROW_HEIGHT_PX;

  const handlePatchScroll = (ev: Event) => {
    if (!isVirtualized()) {
      setScrollTop((ev.currentTarget as HTMLElement).scrollTop);
      return;
    }
    const target = ev.currentTarget as HTMLElement;
    const nextTop = target.scrollTop;
    const nextHeight = target.clientHeight;
    if (typeof requestAnimationFrame !== "function") {
      setScrollTop(nextTop);
      if (nextHeight > 0) {
        setViewportHeight(nextHeight);
      }
      syncObservedHorizontalWidth(target);
      return;
    }
    if (scrollRafId !== null) {
      return;
    }
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      const el = scrollEl ?? target;
      setScrollTop(el.scrollTop);
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
      syncObservedHorizontalWidth(el);
    });
  };

  const bindScrollRef = (el: HTMLElement) => {
    scrollEl = el;
    if (el.clientHeight > 0) {
      setViewportHeight(el.clientHeight);
    }
    syncObservedHorizontalWidth(el);
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        if (el.clientHeight > 0) {
          setViewportHeight(el.clientHeight);
        }
        syncObservedHorizontalWidth(el);
      });
      ro.observe(el);
      onCleanup(() => ro.disconnect());
    }
  };

  const diffMediaKind = createMemo(() => {
    if (!props.file.binary) {
      return null;
    }
    if (!props.file.oldBlobOid && !props.file.newBlobOid) {
      return null;
    }
    return (
      classifyDiffMediaExtension(props.file.path) ??
      (props.file.oldPath ? classifyDiffMediaExtension(props.file.oldPath) : null)
    );
  });

  const binaryMediaContext = createMemo(() => {
    const kind = diffMediaKind();
    if (kind === null || !props.file.binary || !props.threadId || !props.mediaSession) {
      return null;
    }
    return {
      kind,
      file: props.file,
      threadId: props.threadId,
      mediaSession: props.mediaSession,
    };
  });

  return (
    <Show
      when={!props.file.binary}
      fallback={
        <Show
          when={binaryMediaContext()}
          fallback={
            <div class="px-3 py-2 font-mono text-xs text-(--fg-muted)">
              {tr("Binary file changed — patch preview omitted.")}
            </div>
          }
        >
          {(ctx) => (
            <BinaryMediaDiff
              file={ctx().file}
              kind={ctx().kind}
              threadId={ctx().threadId}
              repoId={props.repoId}
              trustLevel={props.trustLevel ?? "trusted"}
              mediaSession={ctx().mediaSession}
            />
          )}
        </Show>
      }
    >
      <Show
        when={parsedLines().length > 0}
        fallback={
          <div class="px-3 py-2 font-mono text-xs text-(--fg-muted)">
            {tr("No text hunk content.")}
          </div>
        }
      >
        <Show when={exceedsVirtualizeThreshold()}>
          <div
            data-patch-tools=""
            class="flex items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-canvas) px-2.5 py-1 text-xs text-(--fg-muted)"
          >
            <span class="font-mono">
              {tr("{count} lines {mode}", {
                count: parsedLines().length,

                mode: !isVirtualized()
                  ? tr("(all rendered)")
                  : tr("(virtualized — show all for Find)"),
              })}
            </span>
            <div class="flex items-center gap-1.5">
              <Button
                size="sm"
                type="button"
                data-diff-copy-patch=""
                onClick={handleCopyFullPatch}
                class="min-w-0 h-auto py-1.5 whitespace-normal text-left text-xs text-(--fg-default) hover:border-(--border-strong) hover:text-(--fg-default)"
              >
                {copiedPatch() ? tr("Copied") : tr("Copy patch")}
              </Button>
              <Button
                size="sm"
                type="button"
                data-diff-toggle-full=""
                disabled={hasInline()}
                aria-pressed={!isVirtualized()}
                onClick={toggleShowAllLines}
                class="min-w-0 h-auto py-1.5 whitespace-normal text-left text-xs text-(--fg-default) hover:border-(--border-strong) hover:text-(--fg-default)"
              >
                {!isVirtualized() ? tr("Virtualize") : tr("Show all lines")}
              </Button>
            </div>
          </div>
        </Show>
        <section
          ref={bindScrollRef}
          class="ap-patch ap-scroll overflow-auto bg-(--bg-well) py-1"
          aria-label={tr("Changes in {p0}", { p0: props.file.path })}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: A two-axis scroll area needs focus for keyboard scrolling.
          tabindex="0"
          onScroll={handlePatchScroll}
        >
          <Show when={isVirtualized()}>
            <div
              aria-hidden="true"
              data-diff-width-sizer=""
              style={{
                "font-family": "var(--font-mono)",
                "font-size": "12px",
                height: "0px",
                "pointer-events": "none",
                width: horizontalMinWidth(),
              }}
            />
          </Show>
          <Show when={topSpacerHeight() > 0}>
            <div aria-hidden="true" style={{ height: `${topSpacerHeight()}px` }} />
          </Show>
          <For each={visibleLines()}>
            {(line, localIdx) => {
              const lineIdx = createMemo(() => visibleRange().start + localIdx());
              const rowClass = diffRowClass(line.kind);
              const marker = diffRowMarker(line.kind);
              const isCodeRow =
                line.kind === "add" || line.kind === "del" || line.kind === "context";
              const anchor =
                isCodeRow && props.feedback ? lineFeedback(props.file.path, line) : null;
              const item = () => anchor && inlineItems().get(anchor.id);
              let editor: HTMLTextAreaElement | undefined;
              const edit = (text: string | null) => {
                const feedback = props.feedback;
                if (!anchor || !feedback) return;
                const items = feedback.draft.items.flatMap((i) =>
                  i.id !== anchor.id ? [i] : text === null ? [] : [{ ...i, text }],
                );
                feedback.change({ ...feedback.draft, items });
              };
              const markerClass =
                line.kind === "add"
                  ? "text-(--success-fg)"
                  : line.kind === "del"
                    ? "text-(--danger-fg)"
                    : "text-(--fg-muted)";

              return (
                <>
                  <div
                    class={`ap-diff-line flex items-stretch px-2 ${rowClass}`}
                    data-diff-revealed={
                      revealed()?.index === lineIdx() ? revealed()?.kind : undefined
                    }
                  >
                    <span class="w-8 shrink-0 select-none pr-1.5 text-right text-xs text-(--fg-muted)">
                      {line.oldLineNumber ?? ""}
                    </span>
                    <span class="w-8 shrink-0 select-none pr-1.5 text-right text-xs text-(--fg-muted)">
                      {line.newLineNumber ?? ""}
                    </span>
                    <Show when={anchor}>
                      {(a) => (
                        <Button
                          size="sm"
                          variant="ghost"
                          class="relative w-11 shrink-0 p-0 text-xs pointer-coarse:before:absolute pointer-coarse:before:inset-y-0 pointer-coarse:before:right-full pointer-coarse:before:w-16"
                          style={{ "min-height": "0", height: `${DIFF_ROW_HEIGHT_PX}px` }}
                          data-comment-line={`${a().side}-${a().line}`}
                          aria-label={tr("Comment on line {p0}", { p0: a().line ?? "" })}
                          onClick={() => {
                            const feedback = props.feedback;
                            if (!feedback) return;
                            feedback.change(addFeedback(feedback.draft, [a()]));
                            queueMicrotask(() => editor?.focus?.());
                          }}
                        >
                          {item() ? "●" : "+"}
                        </Button>
                      )}
                    </Show>
                    <Show
                      when={isCodeRow}
                      fallback={<span class="flex-1 whitespace-pre">{line.raw}</span>}
                    >
                      <span class={`w-3.5 shrink-0 select-none ${markerClass}`}>{marker}</span>
                      <span class="flex-1 whitespace-pre">
                        <For each={resolvedTokens()[lineIdx()] ?? []}>
                          {(tok) => (
                            <span style={tok.color ? { color: tok.color } : undefined}>
                              {tok.content}
                            </span>
                          )}
                        </For>
                      </span>
                    </Show>
                  </div>
                  <Show when={item()}>
                    {(entry) => (
                      <div class="sticky left-0 flex items-start gap-1 p-2">
                        <Textarea
                          ref={editor}
                          rows={2}
                          class="min-w-0 flex-1"
                          data-line-editor={`${entry().side}-${entry().line}`}
                          aria-label={tr("Comment on line {p0}", { p0: entry().line ?? "" })}
                          placeholder={tr("Enter a line comment")}
                          value={entry().text}
                          onInput={(e) => edit(e.currentTarget.value)}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          data-remove-line=""
                          onClick={() => edit(null)}
                        >
                          {tr("Remove")}
                        </Button>
                      </div>
                    )}
                  </Show>
                </>
              );
            }}
          </For>
          <Show when={bottomSpacerHeight() > 0}>
            <div aria-hidden="true" style={{ height: `${bottomSpacerHeight()}px` }} />
          </Show>
        </section>
      </Show>
    </Show>
  );
}

export function DiffViewer(props: DiffViewerProps) {
  const mediaCtx = useMediaContext();
  const effectiveMediaSession = () => props.mediaSession ?? mediaCtx?.mediaSession;
  const highlightClient = () => props.highlightClient ?? getSharedShikiHighlightClient();

  const [openGuide, setOpenGuide] = createSignal<Pick<PullRequestInfo, "repoId" | "prUrl"> | null>(
    null,
  );
  const [selectedFilePath, setSelectedFilePath] = createSignal<string | null>(null);
  const isSelectedFile = createSelector(selectedFilePath);
  const [localPrDraftsByKey, setLocalPrDraftsByKey] = createSignal<
    Record<string, PullRequestDraftState>
  >({});

  const activeDraftKey = createMemo(() => {
    const pid = props.projectId ?? props.thread?.projectId ?? "";
    const tid = props.thread?.id ?? "";
    return buildPullRequestDraftKey(pid, tid);
  });

  const resolvedDefaultBase = () => props.worktree?.baseBranch || props.defaultBaseBranch || "main";

  const currentPrDraft = createMemo<PullRequestDraftState>(() => {
    const saved = props.onPrDraftChange ? props.prDraft : localPrDraftsByKey()[activeDraftKey()];
    if (saved) {
      return saved;
    }
    return {
      title: "",
      body: "",
      baseBranch: resolvedDefaultBase(),
      draft: false,
    };
  });

  const prTitle = () => currentPrDraft().title;
  const prBody = () => currentPrDraft().body;
  const prBaseBranch = () => currentPrDraft().baseBranch;
  const prDraft = () => currentPrDraft().draft;

  const updatePrDraft = (patch: Partial<PullRequestDraftState> | null) => {
    const key = activeDraftKey();
    const nextValue = patch === null ? null : { ...currentPrDraft(), ...patch };
    if (props.onPrDraftChange) {
      props.onPrDraftChange(key, nextValue);
      return;
    }
    setLocalPrDraftsByKey((prev) => upsertBoundedPrDraft(prev, key, nextValue));
  };

  const files = createMemo(() => props.diff?.files ?? []);
  const [selectedFinding, setSelectedFinding] = createSignal<ReviewFinding | undefined>(undefined, {
    equals: false,
  });
  // Evidence の再計算だけでジャンプを繰り返さないよう、比較元との一致だけを追跡する。
  const reviewMatchesBase = createMemo(() => {
    const diff = props.diff;
    return (
      diff?.scope === "since_last_review" &&
      !!diff.baseCommit &&
      diff.baseCommit === props.evidence?.latestVerdict?.targetTreeHash
    );
  });
  function resolveFinding(finding: ReviewFinding) {
    if (!finding.file) return;
    const reviewedBase = reviewMatchesBase();
    const file = files().find((entry) =>
      reviewedBase
        ? entry.status !== "added" && (entry.oldPath ?? entry.path) === finding.file
        : entry.path === finding.file,
    );
    if (!file) return;
    const target: PatchTarget = finding.line
      ? { side: reviewedBase || file.status === "deleted" ? "old" : "new", line: finding.line }
      : {};
    return { file, target };
  }
  const findingTarget = createMemo(() => {
    const finding = selectedFinding();
    return finding && resolveFinding(finding);
  });
  function revealFinding(finding: ReviewFinding) {
    const location = resolveFinding(finding);
    if (!location) return;
    batch(() => {
      setSelectedFinding(finding);
      setSelectedFilePath(location.file.path);
    });
  }
  function addFindings(findings: readonly ReviewFinding[]) {
    const feedback = props.feedback;
    if (!feedback) return;
    const patches = new Map<string, readonly ParsedDiffLine[]>();
    const items = findings.map((finding) => {
      const location = resolveFinding(finding);
      if (!location?.target.line || location.file.binary) return findingFeedback(finding);
      const { file, target } = location;
      const rows = patches.get(file.path) ?? parseUnifiedPatch(file.patch);
      patches.set(file.path, rows);
      const row = resolvePatchTarget(rows, target);
      return findingFeedback(finding, row ? rows[row.index]?.code : undefined);
    });
    feedback.change(addFeedback(feedback.draft, items));
  }
  const confirmedEmpty = () =>
    !props.diffLoading &&
    !props.diffError &&
    props.diff?.truncated === false &&
    files().length === 0;

  const totals = createMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files()) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  });

  createEffect(
    on(activeDraftKey, () => {
      setSelectedFinding(undefined);
      setSelectedFilePath(null);
      setOpenGuide(null);
    }),
  );

  const conflictingFiles = createMemo(() => collectConflictFiles(props.conflicts));
  const conflictThreadIds = createMemo(() => props.thread?.conflictThreadIds ?? []);
  const hasConflicts = createMemo(
    () => props.conflicts.length > 0 || conflictThreadIds().length > 0,
  );

  const adoptAllowedByEvidence = () =>
    props.evidence ? isAdoptionAllowedForThread(props.evidence) : true;

  const handleSubmitPr = (ev: SubmitEvent) => {
    ev.preventDefault();
    const title = prTitle().trim();
    const thread = props.thread;
    if (
      !title ||
      !thread ||
      !props.isConnected ||
      props.canCreatePr === false ||
      props.writableCheckout === false ||
      props.isCreatingPr ||
      !adoptAllowedByEvidence()
    ) {
      return;
    }
    const targetProjectId = props.projectId ?? thread.projectId;
    props.onCreatePullRequest({
      title,
      body: prBody().trim(),
      ...(prBaseBranch().trim().length > 0 ? { baseBranch: prBaseBranch().trim() } : {}),
      draft: prDraft(),
      targetProjectId,
      targetThreadId: thread.id,
    });
    // When parent lifts draft state, clear only after confirmed ack so failed PR creation preserves the draft.
    if (!props.onPrDraftChange) {
      updatePrDraft(null);
    }
  };

  return (
    <section
      data-review-thread-id={props.thread?.id}
      aria-label={tr("Diff and Pull Request")}
      class="space-y-3.5"
    >
      <Show when={props.evidence}>
        {(ev) => (
          <EvidenceCard
            onOpenFormalVerification={props.onOpenFormalVerification}
            threadId={props.thread?.id}
            evidence={ev()}
            canRevealFinding={(finding) => !!resolveFinding(finding)}
            onRevealFinding={revealFinding}
            onAddFindings={props.feedback ? addFindings : undefined}
            isConnected={props.isConnected}
            canRunVerification={props.canRunVerification}
            isTurnActive={props.isTurnActive}
            onRunVerification={props.onRunVerification}
            mediaSession={effectiveMediaSession()}
          />
        )}
      </Show>

      {/* Conflict Warning Banner */}
      <Show when={hasConflicts()}>
        <div
          role="status"
          class="rounded-xl border border-(--danger-border) bg-(--danger-surface) p-3 space-y-1.5"
        >
          <h3 class="text-sm font-semibold text-(--danger-fg)">
            {tr("Resolve conflicts before merging")}
          </h3>
          <p class="text-xs leading-relaxed text-(--danger-fg)">
            {tr(
              "Another thread changed the same files. Review them before opening a pull request.",
            )}
          </p>
          <Show when={!conflictingFiles().length}>
            <ConflictBadge
              conflictThreadIds={conflictThreadIds()}
              conflictDetails={props.conflicts}
              threads={props.threads}
              compact
            />
          </Show>
          <Show when={conflictingFiles().length > 0}>
            <div class="flex flex-wrap gap-1 pt-0.5">
              <For each={conflictingFiles()}>
                {(filePath) => (
                  <span class="rounded border border-(--danger-border) bg-(--danger-surface) px-1.5 py-0.5 font-mono text-xs text-(--danger-fg)">
                    {filePath}
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* Diff Controls & Worktree Summary */}
      <div class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
              {tr("Branch")}
            </div>
            <div class="mt-0.5 truncate font-mono text-xs text-(--fg-default)">
              {props.worktree?.branchName ??
                (props.diff?.headRef ? tr("Latest saved changes") : tr("No branch attached"))}
            </div>
          </div>
          <Button
            size="sm"
            type="button"
            aria-label={tr("Refresh Diff")}
            disabled={!props.isConnected || !props.thread || props.diffLoading}
            onClick={() => props.onRequestDiff(props.diffScope ?? props.diff?.scope ?? "all")}
            class="min-w-0 h-auto py-1.5 whitespace-normal text-left shrink-0 text-xs font-medium text-(--fg-default)"
          >
            {props.diffLoading ? tr("Loading…") : tr("Refresh")}
          </Button>
        </div>

        <div class="flex flex-wrap gap-1">
          <For each={["all", "latest_turn", "since_last_review"] as const}>
            {(scope) => {
              const active = () => scope === (props.diffScope ?? props.diff?.scope ?? "all");
              return (
                <Button
                  size="sm"
                  data-diff-scope={scope}
                  aria-pressed={active()}
                  variant={active() ? "primary" : "secondary"}
                  class="rounded-full px-2 text-xs"
                  disabled={
                    !props.isConnected ||
                    !props.thread ||
                    (scope !== "all" &&
                      !(props.availableScopes ?? props.diff?.availableScopes)?.includes(scope))
                  }
                  onClick={() => props.onRequestDiff(scope)}
                >
                  {tr(
                    scope === "all"
                      ? "All changes"
                      : scope === "latest_turn"
                        ? "Latest turn"
                        : "Since last review",
                  )}
                </Button>
              );
            }}
          </For>
        </div>
        <Show when={props.diff}>
          {(diff) => (
            <div class="flex items-center justify-between border-t border-(--border-subtle) pt-2 font-mono text-xs">
              <span class="text-(--fg-muted)">
                {tr(diff().files.length === 1 ? "{count} file" : "{count} files", {
                  count: diff().files.length,
                })}
              </span>
              <div class="flex items-center gap-2">
                <span class="text-(--success-fg)">+{totals().additions}</span>
                <span class="text-(--danger-fg)">-{totals().deletions}</span>
              </div>
            </div>
          )}
        </Show>

        <Show when={props.diff?.truncated}>
          <div class="rounded border border-(--privileged-border) bg-(--privileged-surface) px-2 py-1 text-xs text-(--privileged-fg)">
            {tr("Diff output truncated for size safety. Inspect full diff locally if needed.")}
          </div>
        </Show>
      </div>

      <Show when={props.feedback}>
        {(actions) => (
          <DiffFeedbackBar
            feedback={actions()}
            worker={
              props.thread?.title
                ? `${props.thread.title} (${props.thread.id})`
                : (props.thread?.id ?? "")
            }
          />
        )}
      </Show>
      {/* Changed Files List */}
      <Show
        when={files().length > 0}
        fallback={
          <div class="rounded-xl border border-dashed border-(--border-subtle) bg-(--bg-canvas) px-3.5 py-5 text-center text-xs text-(--fg-muted)">
            {props.diffLoading
              ? tr("Looking for changes…")
              : props.diff?.scopeUnavailableReason
                ? tr(
                    props.diff.scopeUnavailableReason === "baseline_missing"
                      ? "The Git baseline is missing."
                      : props.diff.scopeUnavailableReason === "no_turn_checkpoint"
                        ? "No saved turn checkpoint."
                        : "No saved review yet.",
                  )
                : confirmedEmpty()
                  ? tr("No changed files in this thread")
                  : props.diff?.truncated && !props.diffError
                    ? tr("The diff was truncated before any files could be shown.")
                    : tr("Refresh to check for changes.")}
          </div>
        }
      >
        <div class="space-y-1.5">
          <div class="px-0.5 text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
            {tr("Select a file to see its changes")}
          </div>
          <div class="space-y-1">
            <For each={files()}>
              {(file) => {
                const badge = () => statusBadgeStyle(file.status);
                const selected = () => isSelectedFile(file.path);
                return (
                  <div>
                    <Button
                      size="sm"
                      type="button"
                      data-review-file={file.path}
                      aria-expanded={selected()}
                      title={file.path}
                      onClick={() => setSelectedFilePath(selected() ? null : file.path)}
                      class={`flex h-auto min-w-0 whitespace-normal w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                        selected()
                          ? "border-(--accent-border) bg-(--bg-raised) text-(--fg-default)"
                          : "border-(--border-subtle) bg-(--bg-canvas) text-(--fg-default) hover:bg-(--bg-canvas)"
                      }`}
                    >
                      <div class="flex min-w-0 items-center gap-2">
                        <span
                          class={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-xs font-bold ${badge().cls}`}
                        >
                          {badge().label}
                        </span>
                        <span class="truncate font-mono text-xs">
                          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                        </span>
                      </div>
                      <div class="flex shrink-0 items-center gap-1.5 font-mono text-xs">
                        <Show
                          when={!file.binary}
                          fallback={<span class="text-(--fg-muted)">{tr("bin")}</span>}
                        >
                          <span class="text-(--success-fg)">+{file.additions}</span>
                          <span class="text-(--danger-fg)">-{file.deletions}</span>
                        </Show>
                      </div>
                    </Button>
                    <Show when={selected()}>
                      <div class="overflow-hidden rounded-b-lg border border-(--border-subtle) bg-(--bg-well)">
                        <UnifiedFilePatch
                          file={file}
                          feedback={props.feedback}
                          revealTarget={
                            findingTarget()?.file.path === file.path
                              ? findingTarget()?.target
                              : undefined
                          }
                          highlightClient={highlightClient()}
                          threadId={props.thread?.id ?? props.diff?.threadId}
                          repoId={props.diff?.repoId ?? props.thread?.repoId}
                          trustLevel={props.diff?.trustLevel ?? "trusted"}
                          mediaSession={effectiveMediaSession()}
                        />
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      {/* Create Pull Request Panel */}
      <div class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5">
        <div class="flex items-center justify-between">
          <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
            {tr("Pull Request")}
          </span>
          <Show when={props.prs.length > 0}>
            <span class="rounded-full bg-(--accent-surface) px-2 py-0.5 font-mono text-xs text-(--accent-fg)">
              {tr("{p0} created", { p0: props.prs.length })}
            </span>
          </Show>
        </div>

        <Show when={props.prs.length > 0}>
          <div class="space-y-1.5">
            <For each={props.prs}>
              {(pr) => {
                const safeHref = () => sanitizeSafeHttpUrl(pr.prUrl);
                const expanded = () =>
                  openGuide()?.repoId === pr.repoId && openGuide()?.prUrl === pr.prUrl;
                return (
                  <Card padding="sm" class="border-(--accent-border) bg-(--accent-surface)">
                    <div class="space-y-1">
                      <div class="truncate text-xs font-medium text-(--fg-default)">{pr.title}</div>
                      <div class="flex items-center justify-between gap-2 font-mono text-xs">
                        <span class="truncate text-(--fg-muted)">{pr.branchName}</span>
                        <Show
                          when={safeHref()}
                          fallback={<span class="truncate text-(--fg-muted)">{pr.prUrl}</span>}
                        >
                          {(href) => (
                            <a
                              href={href()}
                              target="_blank"
                              rel="noopener noreferrer"
                              class="shrink-0 text-(--accent-fg) underline decoration-(--accent-fg) underline-offset-2 hover:text-(--accent-fg)"
                            >
                              {tr("Open PR ↗")}
                            </a>
                          )}
                        </Show>
                      </div>
                      <Show when={props.reviewGuides}>
                        {(client) => (
                          <>
                            <Button
                              size="sm"
                              type="button"
                              data-open-guide={pr.prUrl}
                              aria-expanded={expanded()}
                              variant="ghost"
                              class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-guide-action"
                              onClick={() =>
                                setOpenGuide(
                                  expanded() ? null : { repoId: pr.repoId, prUrl: pr.prUrl },
                                )
                              }
                            >
                              {expanded() ? tr("Close review guide") : tr("Open review guide")}
                            </Button>
                            <Show when={expanded()}>
                              <ReviewGuidePanel
                                pr={pr}
                                projectId={props.projectId ?? props.thread?.projectId ?? ""}
                                client={client()}
                                connected={props.isConnected}
                                canGenerate={props.canGenerateGuide === true}
                                renderPatch={(path, patch, target) => (
                                  <UnifiedFilePatch
                                    file={{ binary: false, path, patch }}
                                    revealTarget={target}
                                    highlightClient={highlightClient()}
                                  />
                                )}
                              />
                            </Show>
                          </>
                        )}
                      </Show>
                    </div>
                  </Card>
                );
              }}
            </For>
          </div>
        </Show>

        <Show
          when={props.canCreatePr !== false && props.writableCheckout !== false}
          fallback={
            <p class="text-sm text-(--fg-muted)">
              {props.writableCheckout === false
                ? tr("Choose a Worker with a writable checkout to prepare a pull request.")
                : tr("Pull requests require full access.")}
            </p>
          }
        >
          <details
            data-pr-form="true"
            open={Boolean(props.prDraft || localPrDraftsByKey()[activeDraftKey()])}
          >
            <summary class="ap-pr-summary">{tr("Prepare a pull request")}</summary>
            <form onSubmit={handleSubmitPr} class="space-y-2">
              <Show when={props.thread}>
                {(t) => (
                  <div class="flex items-center justify-between gap-2 text-xs text-(--fg-muted)">
                    <span class="truncate font-mono">
                      {props.projectName ? `${props.projectName} / ` : ""}
                      {t().title}
                    </span>
                    <Show when={confirmedEmpty()}>
                      <span class="shrink-0 text-xs text-(--fg-muted)">
                        {tr("No local changes")}
                      </span>
                    </Show>
                  </div>
                )}
              </Show>
              <Input
                type="text"
                aria-label={tr("PR Title")}
                placeholder={tr("Pull request title")}
                value={prTitle()}
                onInput={(ev) => updatePrDraft({ title: ev.currentTarget.value })}
                disabled={!props.isConnected || !props.thread}
                class="w-full px-2.5 py-1.5 placeholder-(--fg-muted)"
                required
              />
              <Textarea
                rows={2}
                aria-label={tr("PR Body")}
                placeholder={tr("Describe changes (optional)…")}
                value={prBody()}
                onInput={(ev) => updatePrDraft({ body: ev.currentTarget.value })}
                disabled={!props.isConnected || !props.thread}
                class="w-full resize-none px-2.5 py-1.5 placeholder-(--fg-muted)"
              />
              <div class="flex items-center gap-2">
                <Input
                  type="text"
                  aria-label={tr("Base Branch")}
                  placeholder={tr("Base branch (main)")}
                  value={prBaseBranch()}
                  onInput={(ev) => updatePrDraft({ baseBranch: ev.currentTarget.value })}
                  disabled={!props.isConnected || !props.thread}
                  class="flex-1 px-2 py-1 font-mono placeholder-(--fg-muted)"
                />
                <label class="inline-flex items-center gap-1.5 text-xs text-(--fg-default) select-none">
                  <input
                    type="checkbox"
                    aria-label={tr("Draft PR")}
                    checked={prDraft()}
                    onChange={(ev) => updatePrDraft({ draft: ev.currentTarget.checked })}
                    disabled={!props.isConnected || !props.thread}
                    class="rounded border-(--border-strong) bg-(--bg-well) accent-(--accent-fg)"
                  />
                  {tr("Draft")}
                </label>
              </div>
              <p class="text-xs text-(--fg-muted)">
                {tParts(
                  "This pushes the branch and opens a pull request on GitHub against {branch}.",
                  { branch: <strong>{prBaseBranch() || resolvedDefaultBase()}</strong> },
                )}
              </p>
              <Show when={!adoptAllowedByEvidence() && props.evidence?.adoptDisabledReason}>
                {(reason) => (
                  <p
                    role="status"
                    data-pr-evidence-blocked="true"
                    class="rounded border border-(--privileged-border) bg-(--privileged-surface) px-2.5 py-1.5 text-xs text-(--privileged-fg)"
                  >
                    {reason()}
                  </p>
                )}
              </Show>
              <Button
                size="sm"
                type="submit"
                data-create-pr-button="true"
                disabled={
                  !props.isConnected ||
                  !props.thread ||
                  props.isCreatingPr ||
                  prTitle().trim() === "" ||
                  !adoptAllowedByEvidence()
                }
                variant="primary"
                class="min-w-0 h-auto py-1.5 whitespace-normal text-left w-full text-xs"
              >
                {props.isCreatingPr ? tr("Creating PR…") : tr("Create PR")}
              </Button>
            </form>
          </details>
        </Show>
      </div>
    </section>
  );
}
