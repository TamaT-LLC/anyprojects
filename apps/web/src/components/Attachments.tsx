import {
  type AttachmentReply,
  type AttachmentRequest,
  MAX_E2EE_MEDIA_CHUNK_BYTES as chunk,
  isAttachmentImage,
  type PromptAttachment,
  validateAttachments,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { ulid } from "ulid";
import { t as tr } from "../i18n/index.js";

export type Transfer = (request: AttachmentRequest) => Promise<AttachmentReply>;
export interface Target {
  projectId: string;
  threadId: string;
}
interface Entry {
  file: File;
  preview?: string;
  item?: PromptAttachment;
}
const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${Math.ceil(n / 1024)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;
export async function upload(file: File, target: Target, transfer: Transfer) {
  const id = ulid();
  const send = (op: AttachmentRequest["op"], offset: number, data?: string) =>
    transfer({
      ...target,
      id,
      t: "attachment",
      op,
      requestId: ulid(),
      offset,
      ...(data ? { data } : {}),
      ...(op === "begin"
        ? { name: file.name, mimeType: file.type || "application/octet-stream" }
        : {}),
    });
  await send("begin", 0);
  for (let offset = 0; offset < file.size; offset += chunk) {
    const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
    await send("chunk", offset, btoa(String.fromCharCode(...bytes)));
  }
  const { item } = await send("finish", file.size);
  if (!item) throw new Error(tr("Upload failed"));
  return item;
}
export function createAttachments(
  target: () => Target | undefined,
  transfer: () => Transfer | undefined,
  enabled: () => boolean,
) {
  const [entries, setEntries] = createSignal<Entry[]>([]);
  const [error, setError] = createSignal("");
  const [over, setOver] = createSignal(false);
  let depth = 0;
  let queue = Promise.resolve();
  function remove(entry: Entry) {
    if (entry.preview) URL.revokeObjectURL(entry.preview);
    setEntries((all) => all.filter((e) => e !== entry));
    setError("");
  }
  function clear() {
    for (const entry of entries()) remove(entry);
    setError("");
    depth = 0;
    setOver(false);
  }
  const key = createMemo(() => JSON.stringify(target()));
  createEffect(on(key, clear, { defer: true }));
  onCleanup(clear);
  function add(files: File[]) {
    const scope = target(),
      send = transfer();
    if (!enabled() || !scope || !send || !files.length) return;
    try {
      validateAttachments(
        [...entries().map((e) => e.file), ...files].map((f) => ({
          byteLength: f.size,
          mimeType: f.type,
        })),
      );
    } catch (e) {
      setError(String(e));
      return;
    }
    setError("");
    for (const file of files) {
      const entry: Entry = {
        file,
        ...(isAttachmentImage(file.type) && !file.name.toLowerCase().endsWith(".svg")
          ? { preview: URL.createObjectURL(file) }
          : {}),
      };
      setEntries((all) => [...all, entry]);
      queue = queue.then(async () => {
        if (!entries().includes(entry)) return;
        try {
          entry.item = await upload(file, scope, send);
        } catch (e) {
          if (entries().includes(entry)) {
            remove(entry);
            setError(tr("Failed to transfer {p0}. {p1}", { p0: entry.file.name, p1: String(e) }));
          }
          return;
        }
        setEntries((all) => [...all]);
      });
    }
  }
  const files = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
  const drag = {
    onDragEnter(e: DragEvent) {
      if (files(e)) {
        e.preventDefault();
        if (enabled()) {
          depth++;
          setOver(true);
        }
      }
    },
    onDragOver(e: DragEvent) {
      if (files(e)) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = enabled() ? "copy" : "none";
      }
    },
    onDragLeave() {
      depth = Math.max(0, depth - 1);
      if (!depth) setOver(false);
    },
    onDrop(e: DragEvent) {
      depth = 0;
      setOver(false);
      if (files(e)) {
        e.preventDefault();
        add(Array.from(e.dataTransfer?.files ?? []));
      }
    },
  };
  function paste(e: ClipboardEvent) {
    if (!enabled()) return;
    const data = e.clipboardData;
    if (!data || data.getData("text/plain").length > 0) return;
    const incoming = data.files?.length
      ? Array.from(data.files)
      : Array.from(data.items ?? []).flatMap((i) =>
          i.kind === "file" ? (i.getAsFile() ?? []) : [],
        );
    if (incoming.length) {
      e.preventDefault();
      add(incoming);
    }
  }
  let input: HTMLInputElement | undefined;
  const Picker = () => (
    <>
      <input
        hidden
        type="file"
        multiple
        ref={input}
        onChange={(e) => {
          add(Array.from(e.currentTarget.files ?? []));
          e.currentTarget.value = "";
        }}
      />
      <button
        type="button"
        class="ap-icon shrink-0"
        style={{ "min-width": "40px", "min-height": "40px" }}
        aria-label={tr("Attach files")}
        title={tr("Attach images or files")}
        disabled={!enabled()}
        onClick={() => input?.click()}
      >
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          aria-hidden="true"
        >
          <path d="M21 11 12 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8" />
        </svg>
      </button>
    </>
  );
  const Tray = () => (
    <>
      <Show when={error()}>
        <div role="alert" class="text-sm text-rose-400">
          {error()}
        </div>
      </Show>
      <div class="flex flex-wrap gap-2 max-h-40 overflow-auto">
        <For each={entries()}>
          {(e) => (
            <div class="flex items-center gap-2 max-w-full rounded-lg border border-zinc-600 p-1 text-xs">
              <Show when={e.preview} fallback={<span>▤</span>}>
                {(url) => <img alt="" src={url()} class="size-10 rounded object-cover" />}
              </Show>
              <span class="truncate">{e.file.name}</span>
              <span class="shrink-0">{size(e.file.size)}</span>
              <Show when={!entries().find((x) => x === e)?.item}>
                <span role="status">{tr("Transferring…")}</span>
              </Show>
              <button
                type="button"
                aria-label={tr("Remove {p0}", { p0: e.file.name })}
                class="size-9 shrink-0"
                onClick={() => remove(e)}
              >
                ×
              </button>
            </div>
          )}
        </For>
      </div>
    </>
  );
  return {
    drag,
    paste,
    Picker,
    Tray,
    clear,
    over,
    items: () => entries().flatMap((e) => e.item ?? []),
    busy: () => entries().some((e) => !e.item),
  };
}
export function SentAttachment(props: {
  item: PromptAttachment;
  target: Target;
  transfer: Transfer;
}) {
  const [url, setUrl] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    if (url()) URL.revokeObjectURL(url());
  });
  function downloadFile(link: string) {
    const a = document.createElement("a");
    a.href = link;
    a.download = props.item.name;
    a.click();
  }
  async function load(download: boolean) {
    if (loading()) return;
    const existing = url();
    if (existing) {
      if (download) downloadFile(existing);
      return;
    }
    setFailed(false);
    setLoading(true);
    try {
      const item = props.item;
      const parts: BlobPart[] = [];
      for (let offset = 0; offset < item.byteLength; offset += chunk) {
        const { data } = await props.transfer({
          ...props.target,
          t: "attachment",
          op: "read",
          requestId: ulid(),
          id: item.id,
          offset,
        });
        if (disposed) return;
        if (!data) throw new Error();
        parts.push(Uint8Array.from(atob(data), (s) => s.charCodeAt(0)));
      }
      const blob = new Blob(parts, {
        type: item.kind === "image" ? item.mimeType : "application/octet-stream",
      });
      if (blob.size !== item.byteLength) throw new Error();
      const link = URL.createObjectURL(blob);
      setUrl(link);
      if (download) downloadFile(link);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  function observe(link: HTMLButtonElement) {
    if (props.item.kind !== "image" || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed || !entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void load(false);
      },
      { rootMargin: "160px" },
    );
    observer.observe(link);
    onCleanup(() => observer.disconnect());
  }
  return (
    <button
      type="button"
      ref={observe}
      class="my-1 flex max-w-full cursor-pointer items-center gap-2 rounded-lg border border-zinc-600 p-2 text-xs"
      aria-label={tr("Download {p0}", { p0: props.item.name })}
      onClick={() => void load(true)}
    >
      <Show when={url() && props.item.kind === "image"}>
        <img
          loading="lazy"
          src={url()}
          alt={props.item.name}
          class="size-16 rounded object-cover"
        />
      </Show>
      <span class="truncate">{props.item.name}</span>
      <span class="shrink-0">
        {size(props.item.byteLength)} {loading() ? "…" : failed() ? tr("Retry") : "↓"}
      </span>
    </button>
  );
}
