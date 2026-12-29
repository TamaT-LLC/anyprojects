import {
  type AttachmentReply,
  type AttachmentRequest,
  MAX_E2EE_MEDIA_CHUNK_BYTES as chunk,
  classifyMediaMimeType,
  isAttachmentImage,
  type PromptAttachment,
  validateAttachments,
} from "@anyprojects/contracts";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import { ulid } from "ulid";
import { t as tr } from "../i18n/index.js";
import { TextOnlyPreview, textOnlyPreview } from "./TextOnlyPreview.js";

export type Transfer = (request: AttachmentRequest) => Promise<AttachmentReply>;
export interface AttachmentHttpConfig {
  readonly endpointUrl: string;
  readonly headers: Readonly<Record<string, string>>;
}
export interface AttachmentHttpTransport {
  readonly getConfig: () => AttachmentHttpConfig | null;
  readonly markUnavailable?: ((endpointUrl: string) => void) | undefined;
  readonly fetch?: typeof fetch | undefined;
}
export const AttachmentHttpContext = createContext<AttachmentHttpTransport | undefined>(undefined);
export interface Target {
  projectId: string;
  threadId: string;
}
interface Entry {
  scopeKey: string;
  file?: File;
  preview?: string;
  item?: PromptAttachment;
  failed?: boolean;
}
const imageExtension = /\.(png|jpe?g|webp|gif|avif)$/i;
function validationMimeType(file: File) {
  if (file.type) return file.type;
  const extension = imageExtension.exec(file.name)?.[1]?.toLowerCase();
  return extension ? `image/${extension === "jpg" ? "jpeg" : extension}` : "";
}
const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${Math.ceil(n / 1024)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;
function buildAttachmentHttpUrl(
  endpointUrl: string,
  params: Readonly<Record<string, string>>,
): string {
  const url = new URL(endpointUrl);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}
function isPromptAttachment(value: unknown): value is PromptAttachment {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<PromptAttachment>;
  return (
    typeof obj.id === "string" &&
    typeof obj.name === "string" &&
    typeof obj.sha256 === "string" &&
    typeof obj.mimeType === "string" &&
    typeof obj.byteLength === "number" &&
    (obj.kind === "image" || obj.kind === "file") &&
    (obj.verifiedMediaKind === undefined ||
      obj.verifiedMediaKind === "audio" ||
      obj.verifiedMediaKind === "video")
  );
}
async function uploadViaWs(file: File, target: Target, transfer: Transfer) {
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
export async function upload(
  file: File,
  target: Target,
  transfer: Transfer,
  httpTransport?: AttachmentHttpTransport,
  signal?: AbortSignal,
) {
  const httpConfig = httpTransport?.getConfig();
  const fetchFn = httpTransport?.fetch ?? (typeof fetch === "function" ? fetch : undefined);
  if (httpConfig && fetchFn) {
    const mimeType = file.type || "application/octet-stream";
    const endpoint = buildAttachmentHttpUrl(httpConfig.endpointUrl, {
      projectId: target.projectId,
      threadId: target.threadId,
      filename: file.name,
      mimeType,
    });
    let shouldFallbackToWs = false;
    try {
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          ...httpConfig.headers,
          "content-type": mimeType,
        },
        body: file,
        ...(signal ? { signal } : {}),
      });
      if (response.ok) {
        const parsed: unknown = await response.json();
        if (!isPromptAttachment(parsed)) throw new Error(tr("Upload failed"));
        return parsed;
      }
      if (response.status === 401 || response.status === 403) {
        shouldFallbackToWs = true;
      } else {
        const detail = await response.text().catch(() => "");
        throw new Error(detail.trim() || tr("Upload failed"));
      }
    } catch (error) {
      if (error instanceof TypeError) {
        shouldFallbackToWs = true;
      } else {
        throw error;
      }
    }
    if (shouldFallbackToWs) {
      signal?.throwIfAborted();
      const item = await uploadViaWs(file, target, transfer);
      httpTransport?.markUnavailable?.(httpConfig.endpointUrl);
      return item;
    }
  }
  return uploadViaWs(file, target, transfer);
}
export function createAttachments(
  target: () => Target | undefined,
  transfer: () => Transfer | undefined,
  enabled: () => boolean,
  ready: () => boolean = enabled,
  http?: () => AttachmentHttpTransport | undefined,
) {
  const contextHttp = useContext(AttachmentHttpContext);
  return createAttachmentView(
    createAttachmentState({ target, transfer, ready, http: () => http?.() ?? contextHttp }),
    enabled,
  );
}

export function createAttachmentState({
  target,
  transfer,
  ready,
  http: resolveHttp,
  retainFailed = false,
}: {
  target: () => Target | undefined;
  transfer: () => Transfer | undefined;
  ready: () => boolean;
  http: () => AttachmentHttpTransport | undefined;
  retainFailed?: boolean;
}) {
  const [entries, setEntries] = createSignal<Entry[]>([]);
  const [error, setError] = createSignal("");

  let pumping = false;
  function remove(entry: Entry) {
    if (entry.preview) URL.revokeObjectURL(entry.preview);
    setEntries((all) => all.filter((e) => e !== entry));
    setError("");
  }
  function clear() {
    for (const entry of entries()) {
      if (entry.preview) URL.revokeObjectURL(entry.preview);
    }
    setEntries([]);
    setError("");
  }
  const key = createMemo(() => JSON.stringify(target()));
  createEffect(on(key, clear, { defer: true }));
  // 接続先の変更で runtime を破棄した後は、HTTP の続行や WS への再送を許さない。
  const lifetime = new AbortController();
  onCleanup(() => {
    lifetime.abort();
    clear();
  });
  // サーバーが同じ接続で保持できるアップロードは1件だけ。
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (ready()) {
        const entry = entries().find((e) => !e.item && !e.failed);
        if (!entry?.file) break;
        const scope = target();
        const send = transfer();
        if (!scope || !send) break;
        const scopeKey = JSON.stringify(scope);
        // 同じバッチで同期完了とスレッド切替が起きると clear より先にここへ来る。
        if (entry.scopeKey !== scopeKey) break;
        const current = () => entries().includes(entry) && key() === scopeKey;
        try {
          const uploaded = await upload(entry.file, scope, send, resolveHttp(), lifetime.signal);
          if (!current()) continue;
          entry.item = uploaded;
          setEntries((all) => [...all]);
        } catch (e) {
          if (!current()) continue;
          // 同期復帰後、新しい ID で begin からやり直す。
          if (!ready()) break;
          if (retainFailed) {
            entry.failed = true;
            setEntries((all) => [...all]);
          } else remove(entry);
          setError(
            tr("Failed to transfer {p0}. {p1}", {
              p0: entry.file.name,
              p1: e instanceof Error ? e.message : String(e),
            }),
          );
        }
      }
    } finally {
      pumping = false;
    }
  }
  createEffect(() => {
    if (ready() && entries().some((e) => !e.item)) void pump();
  });
  function add(files: File[]) {
    const scope = target(),
      send = transfer();
    if (!scope || !send || !files.length) return;
    try {
      validateAttachments([
        ...entries().flatMap((e) => (e.item ? [e.item] : [])),
        ...[...entries().flatMap((e) => (!e.item && e.file ? [e.file] : [])), ...files].map(
          (f) => ({
            byteLength: f.size,
            // MIME が空でも画像の上限を適用する。実際の形式はサーバーが判定する。
            mimeType: validationMimeType(f),
          }),
        ),
      ]);
    } catch (e) {
      setError(String(e));
      return;
    }
    setError("");
    const scopeKey = JSON.stringify(scope);
    for (const file of files) {
      const entry: Entry = {
        scopeKey,
        file,
        ...(!textOnlyPreview() &&
        (isAttachmentImage(file.type) || imageExtension.test(file.name)) &&
        !file.name.toLowerCase().endsWith(".svg")
          ? { preview: URL.createObjectURL(file) }
          : {}),
      };
      setEntries((all) => [...all, entry]);
    }
    void pump();
  }
  return {
    entries,
    error,
    ready,
    remove,
    retry(entry: Entry) {
      if (!entries().includes(entry) || !entry.failed) return;
      entry.failed = false;
      setError("");
      setEntries((all) => [...all]);
    },
    add,
    restore(items: readonly PromptAttachment[]) {
      setEntries(items.map((item) => ({ item, scopeKey: key() })));
    },
    clear,
    items: () => entries().flatMap((e) => e.item ?? []),
    busy: () => entries().some((e) => !e.item),
    hasEntries: () => entries().length > 0,
  };
}
export type AttachmentState = ReturnType<typeof createAttachmentState>;
export function createAttachmentView(state: AttachmentState, enabled: () => boolean) {
  const { entries, error, ready, remove } = state;
  const add = (files: File[]) => {
    if (enabled()) state.add(files);
  };
  const [over, setOver] = createSignal(false);
  let depth = 0;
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
          <path d="M4 12h16M12 4v16" stroke-linecap="round" />
        </svg>
      </button>
    </>
  );
  const Tray = () => (
    <>
      <Show when={error()}>
        <div role="alert" class="text-sm ap-ink-danger">
          {error()}
        </div>
      </Show>
      <div class="flex flex-wrap gap-2 max-h-40 overflow-auto">
        <For each={entries()}>
          {(e) => (
            <div class="flex items-center gap-2 max-w-full rounded-lg border ap-line-strong p-1 text-xs">
              <Show when={e.preview} fallback={<span>▤</span>}>
                {(url) => <img alt="" src={url()} class="size-10 rounded object-cover" />}
              </Show>
              <span class="truncate">{e.item?.name ?? e.file?.name ?? ""}</span>
              <span class="shrink-0">{size(e.item?.byteLength ?? e.file?.size ?? 0)}</span>
              <Show when={!entries().find((x) => x === e)?.item}>
                <Show
                  when={entries().find((x) => x === e)?.failed}
                  fallback={
                    <span role="status">
                      {ready() ? tr("Transferring…") : tr("Waiting for sync…")}
                    </span>
                  }
                >
                  <button type="button" disabled={!ready()} onClick={() => state.retry(e)}>
                    {tr("Retry")}
                  </button>
                </Show>
              </Show>
              <button
                type="button"
                aria-label={tr("Remove {p0}", { p0: e.item?.name ?? e.file?.name ?? "" })}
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
    over,
    clear: state.clear,
    restore: state.restore,
    items: state.items,
    busy: state.busy,
    hasEntries: state.hasEntries,
  };
}
export function SentAttachment(props: {
  item: PromptAttachment;
  target: Target;
  transfer: Transfer;
  http?: AttachmentHttpTransport | undefined;
}) {
  if (textOnlyPreview()) return <TextOnlyPreview path={props.item.name} />;
  const contextHttp = useContext(AttachmentHttpContext);
  const [url, setUrl] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const mediaKind = () => {
    const verified = props.item.verifiedMediaKind;
    if (verified !== "audio" && verified !== "video") return null;
    return classifyMediaMimeType(props.item.mimeType) === verified ? verified : null;
  };
  const isPlayableMedia = () => mediaKind() !== null;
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
  async function loadViaWs(item: PromptAttachment, expectedType: string): Promise<Blob | null> {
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
      if (disposed) return null;
      if (!data) throw new Error();
      parts.push(Uint8Array.from(atob(data), (s) => s.charCodeAt(0)));
    }
    const blob = new Blob(parts, { type: expectedType });
    if (blob.size !== item.byteLength) throw new Error();
    return blob;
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
      const expectedType =
        item.kind === "image" || isPlayableMedia() ? item.mimeType : "application/octet-stream";
      const httpTransport = props.http ?? contextHttp;
      const httpConfig = httpTransport?.getConfig();
      const fetchFn = httpTransport?.fetch ?? (typeof fetch === "function" ? fetch : undefined);
      let blob: Blob | null = null;
      if (httpConfig && fetchFn) {
        const endpoint = buildAttachmentHttpUrl(httpConfig.endpointUrl, {
          projectId: props.target.projectId,
          threadId: props.target.threadId,
          id: item.id,
        });
        let shouldFallbackToWs = false;
        try {
          const response = await fetchFn(endpoint, {
            method: "GET",
            headers: { ...httpConfig.headers },
          });
          if (disposed) return;
          if (response.ok) {
            const rawBlob = await response.blob();
            if (disposed) return;
            if (rawBlob.size !== item.byteLength) throw new Error();
            blob =
              rawBlob.type === expectedType
                ? rawBlob
                : rawBlob.slice(0, rawBlob.size, expectedType);
          } else if (response.status === 401 || response.status === 403) {
            shouldFallbackToWs = true;
          } else {
            throw new Error();
          }
        } catch (error) {
          if (error instanceof TypeError) {
            shouldFallbackToWs = true;
          } else {
            throw error;
          }
        }
        if (shouldFallbackToWs) {
          blob = await loadViaWs(item, expectedType);
          if (blob) httpTransport?.markUnavailable?.(httpConfig.endpointUrl);
        }
      } else {
        blob = await loadViaWs(item, expectedType);
      }
      if (!blob || disposed) return;
      const link = URL.createObjectURL(blob);
      if (disposed) {
        URL.revokeObjectURL(link);
        return;
      }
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
    <Show
      when={isPlayableMedia()}
      fallback={
        <button
          type="button"
          ref={observe}
          class="my-1 flex max-w-full cursor-pointer items-center gap-2 rounded-lg border ap-line-strong p-2 text-xs"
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
      }
    >
      <div
        class="my-1 flex max-w-full flex-col gap-2 rounded-lg border ap-line-strong p-2 text-xs"
        data-sent-media-kind={mediaKind() ?? undefined}
      >
        <div class="flex min-w-0 items-center gap-2">
          <span class="min-w-0 flex-1 truncate">{props.item.name}</span>
          <span class="shrink-0 ap-ink-muted">{size(props.item.byteLength)}</span>
          <Show when={!url()}>
            <button
              type="button"
              data-attachment-play="true"
              class="shrink-0 cursor-pointer rounded border ap-line-strong px-2 py-0.5 text-xs"
              aria-label={tr("Play {p0}", { p0: props.item.name })}
              disabled={loading()}
              onClick={() => void load(false)}
            >
              {loading() ? "…" : failed() ? tr("Retry") : tr("Play")}
            </button>
          </Show>
          <button
            type="button"
            data-attachment-download="true"
            class="shrink-0 cursor-pointer rounded border ap-line-strong px-2 py-0.5 text-xs"
            aria-label={tr("Download {p0}", { p0: props.item.name })}
            disabled={loading()}
            onClick={() => void load(true)}
          >
            {loading() ? "…" : failed() ? tr("Retry") : "↓"}
          </button>
        </div>
        <Show when={url()}>
          {(src) => (
            <Show
              when={mediaKind() === "audio"}
              fallback={
                <video
                  controls
                  playsinline
                  preload="metadata"
                  src={src()}
                  class="max-h-64 w-full rounded"
                >
                  <track kind="captions" />
                </video>
              }
            >
              <audio controls preload="metadata" src={src()} class="w-full">
                <track kind="captions" />
              </audio>
            </Show>
          )}
        </Show>
      </div>
    </Show>
  );
}
