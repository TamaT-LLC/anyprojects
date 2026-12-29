import type {
  FilePreviewAction,
  FilePreviewResult,
  FilePreviewUnavailableReason,
} from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  Index,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import type { FilePreviewTarget } from "../file-references.js";
import { t as tr } from "../i18n/index.js";
import { encodeSvgDataUrl } from "../svg-preview.js";
import {
  PreviewData,
  PreviewDiagram,
  PreviewImage,
  PreviewTable,
} from "./ArenaPreviewRenderers.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { MediaGalleryItem } from "./MediaGallery.js";
import { textOnlyPreview } from "./TextOnlyPreview.js";
import { Button, Card, CodeWell } from "./ui/index.js";

export interface SharedFilePreviewProps {
  readonly target: FilePreviewTarget;
  readonly projectId: string;
  readonly status: "offline" | "syncing" | "ready";
  readonly onOpen: (
    action: Extract<FilePreviewAction, { kind: "open" }>,
  ) => Promise<FilePreviewResult>;
  readonly onClose: () => void;
}

type RichPreviewSpec =
  | { readonly kind: "markdown" }
  | { readonly kind: "diagram" }
  | { readonly kind: "table"; readonly format: "csv" | "tsv" }
  | { readonly kind: "json" }
  | { readonly kind: "svg"; readonly dataUrl: string };

function fileExtension(path: string): string {
  const name = path.split(/[/\\]/).at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function classifyRichPreview(relativePath: string, text: string): RichPreviewSpec | null {
  switch (fileExtension(relativePath)) {
    case ".md":
    case ".markdown":
      return { kind: "markdown" };
    case ".mmd":
    case ".mermaid":
      return { kind: "diagram" };
    case ".csv":
      return { kind: "table", format: "csv" };
    case ".tsv":
      return { kind: "table", format: "tsv" };
    case ".json":
      return { kind: "json" };
    case ".svg": {
      if (textOnlyPreview()) return null;
      const dataUrl = encodeSvgDataUrl(text);
      return dataUrl ? { kind: "svg", dataUrl } : null;
    }
    default:
      return null;
  }
}

function unavailable(reason?: FilePreviewUnavailableReason) {
  switch (reason) {
    case "outside_project":
      return tr("This file is outside the project folder and cannot be previewed remotely.");
    case "protected":
      return tr("This file is protected and cannot be previewed.");
    case "binary_or_large":
      return tr("This file is binary or too large to preview.");
    case "not_found":
      return tr("File not found.");
    default:
      return tr("File preview is unavailable on this connection.");
  }
}

export function SharedFilePreview(props: SharedFilePreviewProps) {
  const [result, setResult] = createSignal<FilePreviewResult>();
  const [copy, setCopy] = createSignal<"Copy path" | "Copied" | "Select the path to copy it">(
    "Copy path",
  );
  const file = createMemo(() => {
    const current = result();
    return current?.kind === "direct" ? current.file : null;
  });
  const media = createMemo(() => {
    const current = result();
    return current?.kind === "media" ? current : null;
  });
  const lines = createMemo(() => file()?.text.split(/\r?\n/) ?? []);
  const lineRange = createMemo(() =>
    props.target.line
      .slice(1)
      .split("-L")
      .map((value) => {
        const number = Number(value);
        return Number.isSafeInteger(number) && number > 0 ? number : undefined;
      }),
  );
  const line = () => lineRange()[0];
  const endLine = () => lineRange()[1];
  const richPreview = createMemo<RichPreviewSpec | null>(() => {
    const current = file();
    if (!current || current.truncated) return null;
    return classifyRichPreview(current.relativePath, current.text);
  });
  const [viewMode, setViewMode] = createSignal<"preview" | "source">(
    line() !== undefined ? "source" : "preview",
  );
  createEffect(() => {
    void props.target.path;
    setViewMode(line() !== undefined ? "source" : "preview");
  });
  const showingRichPreview = createMemo(() => richPreview() !== null && viewMode() === "preview");
  let dialog: HTMLDialogElement | undefined;
  onMount(() => {
    dialog?.showModal();
    const hide = () => {
      if (document.hidden) props.onClose();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", props.onClose);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", props.onClose);
    });
  });
  createEffect(() => {
    setResult(undefined);
    if (props.status !== "ready") return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    const requestedLine = line();
    const requestedEndLine = endLine();
    void props
      .onOpen({
        kind: "open",
        projectId: props.projectId,
        path: props.target.path,
        ...(requestedLine ? { line: requestedLine } : {}),
        ...(requestedEndLine ? { endLine: requestedEndLine } : {}),
      })
      .then((value) => {
        if (active) setResult(value);
      })
      .catch(() => {
        if (active) setResult({ kind: "unavailable" });
      });
  });
  createEffect(() => {
    if (file() && line() && !showingRichPreview())
      queueMicrotask(() =>
        dialog
          ?.querySelector('[data-highlighted-line="true"]')
          ?.scrollIntoView({ block: "center" }),
      );
  });
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(props.target.path);
      setCopy("Copied");
    } catch {
      setCopy("Select the path to copy it");
    }
  };
  const message = () => {
    if (props.status !== "ready") return tr("Waiting for sync…");
    const current = result();
    if (!current) return tr("Loading file…");
    return unavailable(current.kind === "unavailable" ? current.reason : undefined);
  };
  const fileName = () => props.target.path.split("/").at(-1) ?? props.target.path;
  return (
    <dialog
      style={{ "max-height": "85dvh", width: "min(94vw, 64rem)" }}
      ref={dialog}
      data-file-preview=""
      aria-label={tr("File preview")}
      class="m-auto overflow-hidden rounded-xl border ap-line-strong ap-fill-well p-0 ap-ink-default shadow-2xl"
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      <div class="flex flex-col" style={{ "max-height": "85dvh" }}>
        <header class="flex flex-wrap items-center justify-between gap-3 border-b ap-line-subtle ap-fill-panel p-4">
          <div class="min-w-0 flex-1 basis-56">
            <strong class="break-all">{fileName()}</strong>
            <Show when={props.target.line}>
              <code class="ml-2 rounded ap-fill-accent-surface px-1.5 py-0.5 text-xs ap-ink-accent">
                #{props.target.line}
              </code>
            </Show>
            <p
              class="mt-1 line-clamp-2 select-text break-all text-xs ap-ink-muted"
              title={props.target.path}
            >
              {copy() === "Select the path to copy it"
                ? props.target.path
                : (file()?.relativePath ?? media()?.artifact.relativePath ?? props.target.path)}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-3 text-sm">
            <Show when={richPreview()}>
              <Button
                size="sm"
                type="button"
                variant="secondary"
                data-file-preview-mode-toggle=""
                aria-pressed={viewMode() === "preview"}
                class="min-w-0 h-auto py-1.5 whitespace-normal text-left min-h-9"
                onClick={() => setViewMode((prev) => (prev === "preview" ? "source" : "preview"))}
              >
                {viewMode() === "preview" ? tr("Source") : tr("Preview")}
              </Button>
            </Show>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-link min-h-9"
              onClick={() => void copyPath()}
            >
              {tr(copy())}
            </Button>
            <Show when={props.target.githubUrl}>
              {(url) => (
                <a class="ap-link" href={url()} target="_blank" rel="noopener noreferrer">
                  GitHub ↗
                </a>
              )}
            </Show>
            <Button
              size="sm"
              type="button"
              class="min-w-0 h-auto py-1.5 whitespace-normal text-left min-h-9"
              onClick={props.onClose}
            >
              {tr("Close")}
            </Button>
          </div>
        </header>
        <Show
          when={file()}
          fallback={
            <Show
              when={media()}
              keyed
              fallback={
                <p role="status" class="p-5 text-sm text-(--fg-default)">
                  {message()}
                </p>
              }
            >
              {(item) => (
                <div
                  class={
                    item.artifact.kind === "audio"
                      ? "min-h-0 overflow-auto overscroll-contain p-5"
                      : "min-h-0 overflow-auto overscroll-contain p-3"
                  }
                >
                  <Show
                    when={item.artifact.kind === "audio"}
                    fallback={
                      <MediaGalleryItem
                        lightbox
                        artifact={item.artifact}
                        openTarget={
                          item.target ?? { kind: "artifact", artifactId: item.artifact.id }
                        }
                      />
                    }
                  >
                    <Card class="mx-auto w-full max-w-xl">
                      <MediaGalleryItem
                        lightbox
                        artifact={item.artifact}
                        openTarget={
                          item.target ?? { kind: "artifact", artifactId: item.artifact.id }
                        }
                      />
                    </Card>
                  </Show>
                </div>
              )}
            </Show>
          }
        >
          {(current) => (
            <Show
              when={showingRichPreview() && richPreview()}
              fallback={
                <>
                  <Show when={current().truncated}>
                    <p class="border-b border-(--border-subtle) bg-(--bg-canvas) px-4 py-2 text-xs text-(--fg-muted)">
                      {tr("Showing lines {p1}–{p2} of {p0}", {
                        p0: current().totalLines,
                        p1: current().startLine,
                        p2: current().startLine + lines().length - 1,
                      })}
                    </p>
                  </Show>
                  <CodeWell class="min-h-0 overflow-auto overscroll-contain py-3 font-mono text-xs leading-5">
                    <Index each={lines()}>
                      {(text, index) => {
                        const number = current().startLine + index;
                        const currentLine = line();
                        const highlighted =
                          currentLine !== undefined &&
                          number >= currentLine &&
                          number <= (endLine() ?? currentLine);
                        return (
                          <span
                            data-highlighted-line={highlighted ? "true" : undefined}
                            class={`flex w-max min-w-full border-l-2 pr-4 ${highlighted ? "border-(--accent-border) bg-(--accent-surface)" : "border-transparent"}`}
                          >
                            <span class="mr-4 inline-block w-14 shrink-0 select-none text-right text-(--fg-muted)">
                              {number}
                            </span>
                            {text()}
                          </span>
                        );
                      }}
                    </Index>
                  </CodeWell>
                </>
              }
            >
              {(rich) => (
                <div
                  class="flex min-h-0 flex-1 flex-col overflow-hidden"
                  data-file-preview-rich={rich().kind}
                >
                  <Switch>
                    <Match when={rich().kind === "markdown"}>
                      <div class="ap-scroll min-h-0 flex-1 overflow-auto p-5 ap-fill-panel ap-ink-default">
                        <MarkdownRenderer text={current().text} />
                      </div>
                    </Match>
                    <Match when={rich().kind === "diagram"}>
                      <PreviewDiagram text={current().text} />
                    </Match>
                    <Match when={rich().kind === "table" ? rich() : false}>
                      {(tbl) => (
                        <PreviewTable
                          format={
                            tbl().kind === "table"
                              ? (tbl() as Extract<RichPreviewSpec, { kind: "table" }>).format
                              : "csv"
                          }
                          text={current().text}
                        />
                      )}
                    </Match>
                    <Match when={rich().kind === "json"}>
                      <PreviewData language="json" text={current().text} />
                    </Match>
                    <Match when={rich().kind === "svg" ? rich() : false}>
                      {(svg) => (
                        <PreviewImage
                          url={
                            svg().kind === "svg"
                              ? (svg() as Extract<RichPreviewSpec, { kind: "svg" }>).dataUrl
                              : ""
                          }
                          label={fileName()}
                          onRetry={() => setViewMode("source")}
                        />
                      )}
                    </Match>
                  </Switch>
                </div>
              )}
            </Show>
          )}
        </Show>
      </div>
    </dialog>
  );
}
