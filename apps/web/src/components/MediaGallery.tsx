import {
  canAutoLoadMediaArtifact,
  MAX_MOBILE_VIDEO_BYTES,
  MEDIA_TICKET_TTL_MS,
  type MediaArtifact,
  type MediaDeliveryMode,
  type MediaTicketTarget,
} from "@anyprojects/contracts";
import { ChevronLeft, ChevronRight, Film, Image as ImageIcon, Lock, Music, X } from "lucide";
import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
  useContext,
} from "solid-js";
import { createMessageSignal, t as tr } from "../i18n/index.js";
import type { ImageFeedbackActions } from "../image-feedback.js";
import {
  clearMediaElementSrc,
  isIosWkWebView,
  type MediaLoadProgress,
  type MediaSessionManager,
} from "../media-session.js";
import { Icon } from "./Icon.js";
import { createImageFeedback } from "./ImageFeedback.js";
import { TextOnlyPreview, textOnlyPreview } from "./TextOnlyPreview.js";
import { Badge, Button, Dialog, Notice } from "./ui/index.js";

export interface MediaUiContextValue {
  readonly imageFeedback?: ImageFeedbackActions;
  readonly mediaArtifacts: () => Readonly<Record<string, MediaArtifact>>;
  readonly mediaDeliveryMode: () => MediaDeliveryMode;
  readonly mediaSession: MediaSessionManager;
}

export const MediaUiContext = createContext<MediaUiContextValue | undefined>(undefined);

export function useMediaContext(): MediaUiContextValue | undefined {
  return useContext(MediaUiContext);
}

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function buildAspectRatioStyle(artifact: Pick<MediaArtifact, "width" | "height">): string {
  if (
    typeof artifact.width === "number" &&
    typeof artifact.height === "number" &&
    artifact.width > 0 &&
    artifact.height > 0
  ) {
    return `${artifact.width} / ${artifact.height}`;
  }
  return "16 / 9";
}

function artifactDisplayName(artifact: Pick<MediaArtifact, "label" | "relativePath">): string {
  return artifact.label?.trim() || artifact.relativePath;
}

type ItemVisualState =
  | "idle"
  | "loading"
  | "ready"
  | "gated"
  | "tap_to_load"
  | "evicted"
  | "too_large"
  | "transcode_unavailable"
  | "error";

export interface MediaGalleryItemProps {
  readonly openTarget?: MediaTicketTarget | undefined;
  readonly artifact: MediaArtifact;
  readonly mediaSession?: MediaSessionManager | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
  readonly inline?: boolean | undefined;
  readonly lightbox?: boolean | undefined;
  readonly closePreview?: () => void;
  readonly onOpenPreview?: ((artifact: MediaArtifact) => void) | undefined;
}

export function MediaGalleryItem(props: MediaGalleryItemProps) {
  if (textOnlyPreview()) return <TextOnlyPreview path={props.artifact.relativePath} />;
  const ctx = useMediaContext();
  const session = () => props.mediaSession ?? ctx?.mediaSession;
  const deliveryMode = (): MediaDeliveryMode =>
    props.mediaDeliveryMode ?? ctx?.mediaDeliveryMode() ?? "direct_http";

  const [visualState, setVisualState] = createSignal<ItemVisualState>("idle");
  const [mediaUrl, setMediaUrl] = createSignal<string | null>(null);
  const [progress, setProgress] = createSignal<MediaLoadProgress | null>(null);
  const [statusMessage, setStatusMessage] = createMessageSignal();
  const [userRevealed, setUserRevealed] = createSignal(false);
  const [userTapped, setUserTapped] = createSignal(false);
  const [disposed, setDisposed] = createSignal(false);
  const [loadNonce, setLoadNonce] = createSignal(0);

  let imgEl: HTMLImageElement | undefined;
  let videoEl: HTMLVideoElement | undefined;
  let audioEl: HTMLAudioElement | undefined;
  let wasVideoPlaying = false;
  let wasAudioPlaying = false;
  let lastRefreshedTicketUrl: string | null = null;
  let ticketReceivedAtMs: number | null = null;
  let lastFailedUrl: string | null = null;
  let lastIdentityKey = "";
  let refreshInFlight = false;
  let refreshGeneration = 0;
  let unmounted = false;

  const clearDomMediaSrc = () => {
    clearMediaElementSrc(imgEl);
    clearMediaElementSrc(videoEl);
    clearMediaElementSrc(audioEl);
  };

  createEffect(() => {
    const activeSession = session();
    if (!activeSession) {
      return;
    }
    const unregister = activeSession.registerMountedView(() => {
      batch(() => {
        refreshGeneration += 1;
        clearDomMediaSrc();
        setMediaUrl(null);
        setProgress(null);
        setUserRevealed(false);
        setUserTapped(false);
        setDisposed(true);
        lastRefreshedTicketUrl = null;
        ticketReceivedAtMs = null;
        lastFailedUrl = null;
        refreshInFlight = false;
        if (props.artifact.availability === "evicted") {
          setStatusMessage(() => tr("Evicted (storage limit)"));
          setVisualState("evicted");
        } else if (!canAutoLoadMediaArtifact(props.artifact)) {
          setStatusMessage(null);
          setVisualState("gated");
        } else {
          setStatusMessage(null);
          setVisualState("idle");
        }
      });
    });
    const onVisibilityChange = () => {
      if (
        typeof document !== "undefined" &&
        !document.hidden &&
        (disposed() || visualState() === "idle") &&
        props.artifact.availability === "available" &&
        canAutoLoadMediaArtifact(props.artifact)
      ) {
        batch(() => {
          setDisposed(false);
          setLoadNonce((n) => n + 1);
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
    unmounted = true;
    refreshGeneration += 1;
    refreshInFlight = false;
    clearDomMediaSrc();
  });

  createEffect(() => {
    const artifact = props.artifact;
    const identityKey = `${artifact.id}:${artifact.trustLevel}:${artifact.availability}`;
    if (lastIdentityKey !== identityKey) {
      lastIdentityKey = identityKey;
      refreshGeneration += 1;
      lastRefreshedTicketUrl = null;
      ticketReceivedAtMs = null;
      lastFailedUrl = null;
      refreshInFlight = false;
      batch(() => {
        setDisposed(false);
        setUserRevealed(false);
        setUserTapped(false);
      });
    }
    const activeSession = session();
    const mode = deliveryMode();
    const tapped = userTapped() || (props.lightbox === true && artifact.trustLevel === "trusted");
    const revealed = userRevealed() || (activeSession?.isRevealed(artifact.id) ?? false);
    const isDisposed = disposed();
    void loadNonce();

    if (isDisposed) {
      return;
    }

    if (artifact.availability === "evicted") {
      clearDomMediaSrc();
      setMediaUrl(null);
      setProgress(null);
      setStatusMessage(() => tr("Evicted (storage limit)"));
      setVisualState("evicted");
      return;
    }

    const allowedByTrust = canAutoLoadMediaArtifact(
      artifact,
      revealed ? new Set([artifact.id]) : undefined,
      artifact.id,
    );
    if (!allowedByTrust) {
      clearDomMediaSrc();
      setMediaUrl(null);
      setProgress(null);
      setStatusMessage(null);
      setVisualState("gated");
      return;
    }

    if (!activeSession) {
      setVisualState("idle");
      return;
    }

    if (mode === "e2ee_chunk") {
      if (artifact.byteLength > MAX_MOBILE_VIDEO_BYTES) {
        setMediaUrl(null);
        setStatusMessage(() => tr("Exceeds 48 MiB mobile E2EE limit."));
        setVisualState("too_large");
        return;
      }
      if (!tapped && !activeSession.canAutoLoad(artifact)) {
        setMediaUrl(null);
        setStatusMessage(null);
        setVisualState("tap_to_load");
        return;
      }
    }

    let cancelled = false;
    const preview = props.openTarget ? new AbortController() : undefined;
    onCleanup(() => {
      cancelled = true;
      preview?.abort();
    });

    setVisualState("loading");
    setStatusMessage(null);

    void activeSession
      .loadArtifact(artifact, {
        ...(props.openTarget ? { openTarget: props.openTarget } : {}),
        ...(preview ? { previewSignal: preview.signal } : {}),
        userInitiated: tapped || revealed,
        onProgress: (nextProgress) => {
          if (!cancelled) {
            setProgress(nextProgress);
          }
        },
      })
      .then((outcome) => {
        if (cancelled) {
          return;
        }
        switch (outcome.status) {
          case "ready":
            ticketReceivedAtMs = Date.now();
            setMediaUrl(outcome.url);
            setProgress(null);
            setStatusMessage(null);
            setVisualState("ready");
            break;
          case "gated":
            setMediaUrl(null);
            setVisualState("gated");
            break;
          case "tap_to_load":
            setMediaUrl(null);
            setVisualState("tap_to_load");
            break;
          case "evicted":
            setMediaUrl(null);
            setStatusMessage(() => tr("Evicted (storage limit)"));
            setVisualState("evicted");
            break;
          case "too_large":
            setMediaUrl(null);
            setStatusMessage(outcome.message);
            setVisualState("too_large");
            break;
          case "transcode_unavailable":
            setMediaUrl(null);
            setStatusMessage(outcome.message);
            setVisualState("transcode_unavailable");
            break;
          case "interrupted":
            setMediaUrl(null);
            setStatusMessage(() => tr("Connection interrupted — tap to resume."));
            setVisualState("tap_to_load");
            setUserTapped(false);
            break;
          case "lfs_pointer":
          case "error":
            setMediaUrl(null);
            setStatusMessage(outcome.message);
            setVisualState("error");
            break;
        }
      });
  });

  const handleRevealUntrusted = () => {
    const activeSession = session();
    activeSession?.reveal(props.artifact.id);
    batch(() => {
      setDisposed(false);
      setUserRevealed(true);
      setUserTapped(true);
      setLoadNonce((n) => n + 1);
    });
  };

  const handleTapToLoad = () => {
    batch(() => {
      setDisposed(false);
      setUserTapped(true);
      setLoadNonce((n) => n + 1);
    });
  };

  const handlePlaybackError = (kind: "video" | "audio") => {
    const activeSession = session();
    const element = kind === "video" ? videoEl : audioEl;
    const currentUrl = mediaUrl();
    if (
      unmounted ||
      disposed() ||
      !activeSession ||
      !element ||
      !currentUrl ||
      visualState() !== "ready" ||
      deliveryMode() !== "direct_http" ||
      refreshInFlight
    ) {
      return;
    }
    const mediaErrorCode = (
      element as unknown as { readonly error?: { readonly code?: number } | null }
    ).error?.code;
    const decodeErrorCode =
      typeof MediaError !== "undefined" && typeof MediaError.MEDIA_ERR_DECODE === "number"
        ? MediaError.MEDIA_ERR_DECODE
        : 3;
    if (mediaErrorCode === decodeErrorCode) {
      batch(() => {
        clearDomMediaSrc();
        setMediaUrl(null);
        setStatusMessage(() => tr("Unable to decode media."));
        setVisualState("error");
      });
      return;
    }
    const ticketLikelyExpired =
      ticketReceivedAtMs !== null &&
      Date.now() - ticketReceivedAtMs >= MEDIA_TICKET_TTL_MS - 30_000;
    if (
      !ticketLikelyExpired &&
      (lastRefreshedTicketUrl === currentUrl || lastFailedUrl === currentUrl)
    ) {
      batch(() => {
        clearDomMediaSrc();
        setMediaUrl(null);
        setStatusMessage(() => tr("Unable to play media."));
        setVisualState("error");
      });
      return;
    }
    lastFailedUrl = currentUrl;
    refreshInFlight = true;
    const opGen = refreshGeneration;
    const preferMp4 =
      kind === "video" &&
      isIosWkWebView() &&
      props.artifact.mimeType.toLowerCase() === "video/webm";
    void activeSession
      .refreshVideoTicketOnExpiry(
        element,
        {
          ...(props.openTarget ?? { kind: "artifact", artifactId: props.artifact.id }),
          ...(preferMp4 ? { preferMp4: true } : {}),
        },
        {
          wasPlaying: kind === "video" ? wasVideoPlaying : wasAudioPlaying,
          isCurrent: () => opGen === refreshGeneration,
        },
      )
      .then((ticket) => {
        if (opGen !== refreshGeneration) {
          return;
        }
        if (ticket) {
          lastRefreshedTicketUrl = ticket.url;
          ticketReceivedAtMs = Date.now();
          setMediaUrl(ticket.url);
        } else {
          batch(() => {
            clearDomMediaSrc();
            setMediaUrl(null);
            setStatusMessage(() => tr("Unable to play media."));
            setVisualState("error");
          });
        }
      })
      .catch((err: unknown) => {
        if (opGen !== refreshGeneration) {
          return;
        }
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code?: unknown }).code)
            : "";
        batch(() => {
          clearDomMediaSrc();
          setMediaUrl(null);
          if (code === "TRANSCODE_UNAVAILABLE") {
            setVisualState("transcode_unavailable");
            setStatusMessage(() =>
              err instanceof Error ? err.message : tr("H.264 transcoding unavailable on host."),
            );
          } else {
            setVisualState("error");
            setStatusMessage(() =>
              err instanceof Error ? err.message : tr("Unable to play media."),
            );
          }
        });
      })
      .finally(() => {
        if (opGen === refreshGeneration) {
          refreshInFlight = false;
        }
      });
  };

  const annotations = props.lightbox
    ? createImageFeedback(
        () => ctx?.imageFeedback,
        () => ({
          ...props.artifact,
          entry: props.artifact.relativePath,
          artifactId: props.artifact.id,
        }),
        props.closePreview,
      )
    : undefined;
  const name = () => artifactDisplayName(props.artifact);
  const progressPercent = createMemo(() => {
    const p = progress();
    if (!p || p.totalBytes <= 0) {
      return 0;
    }
    return Math.min(100, Math.round((p.loadedBytes / p.totalBytes) * 100));
  });

  return (
    <div
      data-media-artifact-id={props.artifact.id}
      data-media-kind={props.artifact.kind}
      data-media-state={visualState()}
      class={props.inline ? "my-2 inline-block max-w-full overflow-hidden" : "overflow-hidden"}
    >
      <Switch>
        <Match when={visualState() === "evicted"}>
          <div data-media-evicted="true" class="flex items-center gap-2 px-3 py-2.5">
            <span class="shrink-0 whitespace-nowrap px-1.5 py-0.5">{tr("Evicted")}</span>
            <span class="min-w-0 truncate">
              {tr("Evicted (storage limit) · {p0}", { p0: name() })}
            </span>
          </div>
        </Match>

        <Match when={visualState() === "gated"}>
          <Button
            type="button"
            data-untrusted-media-gate="true"
            aria-label={tr("Load untrusted {p0}: {p1}", {
              p0: tr(props.artifact.kind),
              p1: name(),
            })}
            onClick={handleRevealUntrusted}
            class="flex w-full items-center gap-2 px-3 py-2.5 text-left"
          >
            <Icon name={Lock} size={14} class="shrink-0" />
            <span class="min-w-0 flex-1 truncate">
              {tr("Untrusted {p0}: {p1} ({p2})", {
                p0: tr(props.artifact.kind),
                p1: name(),
                p2: formatBytesCompact(props.artifact.byteLength),
              })}
            </span>
            <Badge tone="untrusted" class="shrink-0">
              {tr("Load media")}
            </Badge>
          </Button>
        </Match>

        <Match when={visualState() === "too_large"}>
          <div data-media-too-large="true" class="px-3 py-2.5">
            {statusMessage() ?? tr("File exceeds 48 MiB mobile E2EE limit.")}
          </div>
        </Match>

        <Match when={visualState() === "transcode_unavailable"}>
          <div data-media-transcode-unavailable="true" class="space-y-1 px-3 py-2.5">
            <div>{tr("WebM playback unavailable on iOS")}</div>
            <p>
              {statusMessage() ??
                tr(
                  "ffmpeg is unavailable on the host Mac. Open on desktop or install ffmpeg for H.264 playback.",
                )}
            </p>
          </div>
        </Match>

        <Match when={visualState() === "idle" || visualState() === "tap_to_load"}>
          <Button
            type="button"
            data-media-tap-to-load="true"
            onClick={handleTapToLoad}
            class="flex w-full items-center gap-2 px-3 py-2.5 text-left"
          >
            <Icon
              name={
                props.artifact.kind === "video"
                  ? Film
                  : props.artifact.kind === "audio"
                    ? Music
                    : ImageIcon
              }
              size={14}
              class="shrink-0"
            />
            <span class="min-w-0 flex-1 truncate">
              {statusMessage() ?? `${name()} (${formatBytesCompact(props.artifact.byteLength)})`}
            </span>
            <Badge tone="accent" class="shrink-0">
              {tr("Tap to load")}
            </Badge>
          </Button>
        </Match>

        <Match when={visualState() === "loading"}>
          <div
            data-media-loading="true"
            class="space-y-1.5 px-3 py-2.5"
            style={
              props.artifact.kind === "image"
                ? { "aspect-ratio": buildAspectRatioStyle(props.artifact) }
                : undefined
            }
          >
            <div class="flex items-center justify-between gap-2">
              <span class="truncate">{tr("Loading {p0}…", { p0: name() })}</span>
              <Show when={progress()}>
                {(p) => (
                  <span>
                    {progressPercent()}% ({formatBytesCompact(p().loadedBytes)})
                  </span>
                )}
              </Show>
            </div>
            <Show when={progress()}>
              <div class="h-1 w-full overflow-hidden" style={{ background: "var(--bg-raised)" }}>
                <div
                  class="h-full"
                  style={{ background: "var(--accent-fg)", width: `${progressPercent()}%` }}
                />
              </div>
            </Show>
          </div>
        </Match>

        <Match when={visualState() === "error"}>
          <Notice tone="danger">
            {statusMessage() ?? tr("Unable to load {p0}.", { p0: name() })}
          </Notice>
        </Match>

        <Match when={visualState() === "ready" && mediaUrl()}>
          {(url) => (
            <Switch>
              <Match when={props.artifact.kind === "image"}>
                <Show
                  when={!props.lightbox && props.onOpenPreview}
                  fallback={
                    <div>
                      {annotations && (
                        <div class="flex justify-end mb-2">
                          <annotations.Toggle />
                        </div>
                      )}
                      <div
                        class="relative w-full"
                        style={{
                          "aspect-ratio": props.lightbox
                            ? undefined
                            : buildAspectRatioStyle(props.artifact),
                        }}
                      >
                        <img
                          ref={(el) => {
                            imgEl = el;
                            onCleanup(() => annotations?.setLoaded(undefined));
                          }}
                          src={url()}
                          alt={name()}
                          width={props.artifact.width ?? undefined}
                          height={props.artifact.height ?? undefined}
                          style={{
                            "max-height": props.lightbox
                              ? annotations?.active()
                                ? "40dvh"
                                : "75vh"
                              : undefined,
                          }}
                          class={
                            props.lightbox
                              ? "block w-full object-contain"
                              : "h-full w-full object-cover"
                          }
                          onLoad={(ev) => annotations?.setLoaded(ev.currentTarget)}
                          onError={() => {
                            if (!annotations) return;
                            annotations.setLoaded(undefined);
                            setVisualState("error");
                          }}
                        />
                        {annotations && <annotations.Overlay />}
                      </div>
                      {annotations && <annotations.Panel />}
                    </div>
                  }
                >
                  <Button
                    variant="ghost"
                    type="button"
                    data-media-preview-trigger={props.artifact.id}
                    aria-label={tr("Preview image: {p0}", { p0: name() })}
                    onClick={() => props.onOpenPreview?.(props.artifact)}
                    class="block h-auto w-full overflow-hidden p-0"
                    style={{ "aspect-ratio": buildAspectRatioStyle(props.artifact) }}
                  >
                    <img
                      ref={imgEl}
                      src={url()}
                      alt={name()}
                      width={props.artifact.width ?? undefined}
                      height={props.artifact.height ?? undefined}
                      class="h-full w-full object-cover"
                    />
                  </Button>
                </Show>
              </Match>

              <Match when={props.artifact.kind === "video"}>
                <div class="space-y-1 p-1.5">
                  <video
                    ref={videoEl}
                    controls
                    playsinline
                    preload="metadata"
                    src={url()}
                    onPlay={() => {
                      wasVideoPlaying = true;
                    }}
                    onPause={() => {
                      wasVideoPlaying = false;
                    }}
                    onError={() => handlePlaybackError("video")}
                    style={{ "max-height": props.lightbox ? "60dvh" : undefined }}
                    class={props.lightbox ? "w-full" : "max-h-64 w-full"}
                  >
                    <track kind="captions" />
                  </video>
                  <div class="truncate px-1">{name()}</div>
                </div>
              </Match>

              <Match when={props.artifact.kind === "audio"}>
                <div class="space-y-1 p-2">
                  <audio
                    ref={audioEl}
                    controls
                    preload="metadata"
                    src={url()}
                    onPlay={() => {
                      wasAudioPlaying = true;
                    }}
                    onPause={() => {
                      wasAudioPlaying = false;
                    }}
                    onError={() => handlePlaybackError("audio")}
                    class="w-full"
                  >
                    <track kind="captions" />
                  </audio>
                  <div class="truncate">{name()}</div>
                </div>
              </Match>
            </Switch>
          )}
        </Match>
      </Switch>
    </div>
  );
}

export interface MediaGalleryProps {
  readonly artifacts: readonly MediaArtifact[];
  readonly mediaSession?: MediaSessionManager | undefined;
  readonly mediaDeliveryMode?: MediaDeliveryMode | undefined;
  readonly label?: string | undefined;
}

export function MediaGallery(props: MediaGalleryProps) {
  const imageArtifacts = createMemo(() =>
    props.artifacts.filter((artifact) => artifact.kind === "image"),
  );
  const [previewArtifactId, setPreviewArtifactId] = createSignal<string | null>(null);

  const previewIndex = createMemo(() => {
    const id = previewArtifactId();
    if (!id) {
      return -1;
    }
    return imageArtifacts().findIndex((img) => img.id === id);
  });

  const activePreviewArtifact = createMemo(() => {
    const idx = previewIndex();
    return idx >= 0 ? imageArtifacts()[idx] : undefined;
  });

  const stepPreview = (delta: -1 | 1) => {
    const imgs = imageArtifacts();
    if (imgs.length === 0) {
      return;
    }
    const idx = previewIndex();
    if (idx < 0) {
      return;
    }
    const nextIdx = (idx + delta + imgs.length) % imgs.length;
    const next = imgs[nextIdx];
    if (next) {
      setPreviewArtifactId(next.id);
    }
  };

  const handleDialogKeyDown = (ev: KeyboardEvent) => {
    const field = ev.target as HTMLElement | null;
    if (field?.tagName === "INPUT" || field?.tagName === "TEXTAREA") {
      if (ev.key === "Escape" && !ev.isComposing) {
        ev.preventDefault();
        ev.stopPropagation();
        field.blur();
      }
      return;
    }
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      stepPreview(-1);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      stepPreview(1);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      setPreviewArtifactId(null);
    }
  };

  return (
    <Show when={props.artifacts.length > 0}>
      <section
        data-media-gallery="true"
        aria-label={props.label ?? tr("Media attachments")}
        class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        <For each={props.artifacts}>
          {(artifact) => (
            <MediaGalleryItem
              artifact={artifact}
              mediaSession={props.mediaSession}
              mediaDeliveryMode={props.mediaDeliveryMode}
              onOpenPreview={(target) => {
                if (target.kind === "image") {
                  setPreviewArtifactId(target.id);
                }
              }}
            />
          )}
        </For>
      </section>

      <Dialog
        size="lg"
        open={previewIndex() >= 0}
        onClose={() => setPreviewArtifactId(null)}
        closeOnBackdrop={false}
        aria-label={tr("Media preview")}
        data-media-lightbox-open={previewIndex() >= 0 ? "true" : "false"}
        onKeyDown={handleDialogKeyDown}
      >
        <Show when={activePreviewArtifact()}>
          {(current) => (
            <div class="space-y-3">
              <div class="flex items-center justify-between gap-3">
                <span class="truncate">{artifactDisplayName(current())}</span>
                <div class="flex items-center gap-1.5">
                  <Show when={imageArtifacts().length > 1}>
                    <Button
                      type="button"
                      aria-label={tr("Previous image")}
                      onClick={() => stepPreview(-1)}
                      class="p-1"
                    >
                      <Icon name={ChevronLeft} size={16} />
                    </Button>
                    <Button
                      type="button"
                      aria-label={tr("Next image")}
                      onClick={() => stepPreview(1)}
                      class="p-1"
                    >
                      <Icon name={ChevronRight} size={16} />
                    </Button>
                  </Show>
                  <Button
                    type="button"
                    aria-label={tr("Close media preview")}
                    onClick={() => setPreviewArtifactId(null)}
                    class="p-1"
                  >
                    <Icon name={X} size={16} />
                  </Button>
                </div>
              </div>
              <MediaGalleryItem
                artifact={current()}
                mediaSession={props.mediaSession}
                mediaDeliveryMode={props.mediaDeliveryMode}
                lightbox
                closePreview={() => setPreviewArtifactId(null)}
              />
            </div>
          )}
        </Show>
      </Dialog>
    </Show>
  );
}
