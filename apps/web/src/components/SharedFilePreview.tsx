import type {
  FilePreviewAction,
  FilePreviewResult,
  FilePreviewUnavailableReason,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, Index, onCleanup, onMount, Show } from "solid-js";
import type { FilePreviewTarget } from "../file-references.js";
import { t as tr } from "../i18n/index.js";

import { MediaGalleryItem } from "./MediaGallery.js";
export interface SharedFilePreviewProps {
  readonly target: FilePreviewTarget;
  readonly projectId: string;
  readonly status: "offline" | "syncing" | "ready";
  readonly onOpen: (
    action: Extract<FilePreviewAction, { kind: "open" }>,
  ) => Promise<FilePreviewResult>;
  readonly onClose: () => void;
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
  const [line, endLine] = props.target.line
    .slice(1)
    .split("-L")
    .map((value) => {
      const number = Number(value);
      return Number.isSafeInteger(number) && number > 0 ? number : undefined;
    });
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
    void props
      .onOpen({
        kind: "open",
        projectId: props.projectId,
        path: props.target.path,
        ...(line ? { line } : {}),
        ...(endLine ? { endLine } : {}),
      })
      .then((value) => {
        if (active) setResult(value);
      })
      .catch(() => {
        if (active) setResult({ kind: "unavailable" });
      });
  });
  createEffect(() => {
    if (file() && line)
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
  return (
    <dialog
      ref={dialog}
      data-file-preview=""
      aria-label={tr("File preview")}
      class="m-auto max-h-[85dvh] w-[min(94vw,64rem)] overflow-hidden rounded-xl border border-zinc-700 bg-zinc-950 p-0 text-zinc-100 shadow-2xl backdrop:bg-black/60"
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      <div class="flex max-h-[85dvh] flex-col">
        <header class="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 p-4">
          <div class="min-w-0 flex-1 basis-56">
            <strong class="break-all">{props.target.path.split("/").at(-1)}</strong>
            <Show when={props.target.line}>
              <code class="ml-2 rounded bg-blue-400/15 px-1.5 py-0.5 text-xs text-blue-200">
                #{props.target.line}
              </code>
            </Show>
            <p
              class="mt-1 line-clamp-2 select-text break-all text-xs text-zinc-400"
              title={props.target.path}
            >
              {copy() === "Select the path to copy it"
                ? props.target.path
                : (file()?.relativePath ?? media()?.artifact.relativePath ?? props.target.path)}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-4 text-sm">
            <button type="button" class="ap-link min-h-9" onClick={() => void copyPath()}>
              {tr(copy())}
            </button>
            <Show when={props.target.githubUrl}>
              {(url) => (
                <a class="ap-link" href={url()} target="_blank" rel="noopener noreferrer">
                  GitHub ↗
                </a>
              )}
            </Show>
            <button
              type="button"
              class="min-h-9 rounded-md bg-zinc-800 px-3"
              onClick={props.onClose}
            >
              {tr("Close")}
            </button>
          </div>
        </header>
        <Show
          when={file()}
          fallback={
            <Show
              when={media()}
              keyed
              fallback={
                <p role="status" class="p-5 text-sm text-zinc-300">
                  {message()}
                </p>
              }
            >
              {(item) => (
                <div class="min-h-0 overflow-auto overscroll-contain p-3">
                  <MediaGalleryItem
                    lightbox
                    artifact={item.artifact}
                    openTarget={item.target ?? { kind: "artifact", artifactId: item.artifact.id }}
                  />
                </div>
              )}
            </Show>
          }
        >
          {(current) => (
            <>
              <Show when={current().truncated}>
                <p class="border-b border-zinc-800 bg-zinc-900 px-4 py-2 text-xs text-zinc-400">
                  {tr("Showing lines {p1}–{p2} of {p0}", {
                    p0: current().totalLines,
                    p1: current().startLine,
                    p2: current().startLine + lines().length - 1,
                  })}
                </p>
              </Show>
              <pre class="min-h-0 overflow-auto overscroll-contain py-3 font-mono text-xs leading-5">
                <Index each={lines()}>
                  {(text, index) => {
                    const number = current().startLine + index;
                    const highlighted =
                      line !== undefined && number >= line && number <= (endLine ?? line);
                    return (
                      <span
                        data-highlighted-line={highlighted ? "true" : undefined}
                        class={`flex w-max min-w-full border-l-2 pr-4 ${highlighted ? "border-blue-400 bg-blue-400/15" : "border-transparent"}`}
                      >
                        <span class="mr-4 inline-block w-14 shrink-0 select-none text-right text-zinc-500">
                          {number}
                        </span>
                        {text()}
                      </span>
                    );
                  }}
                </Index>
              </pre>
            </>
          )}
        </Show>
      </div>
    </dialog>
  );
}
