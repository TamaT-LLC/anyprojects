import {
  MAX_SHARED_FILE_BYTES,
  type PairedDeviceRecord,
  type SharedFileContent,
  type SharedFileMetadata,
} from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import { createMessageSignal, t as tr } from "../i18n/index.js";
import {
  confirmSharedFileLease,
  interruptSharedFileLease,
  type SharedFileLease,
  sharedFileDeadline,
  startSharedFileLease,
} from "../shared-file-lease.js";

export interface SharedFilePreviewProps {
  readonly path: string;
  readonly line?: number | undefined;
  readonly projectId: string;
  readonly routeKey: string;
  readonly status: "offline" | "syncing" | "ready";
  readonly remoteMediaAllowed: boolean;
  readonly localDevices?: readonly PairedDeviceRecord[] | undefined;
  readonly revokedShareId?: string | undefined;
  readonly onList: (projectId: string) => Promise<readonly SharedFileMetadata[]>;
  readonly onRead: (id: string) => Promise<SharedFileContent | null>;
  readonly onShare: (
    projectId: string,
    path: string,
    deviceId: string,
    text: string,
  ) => Promise<SharedFileMetadata | "limit" | null>;
  readonly onRevoke: (id: string) => Promise<boolean>;
}

export function SharedFilePreview(props: SharedFilePreviewProps) {
  const [panel, setPanel] = createSignal(false);
  const [visible, setVisible] = createSignal<{
    file: SharedFileContent;
    lease: SharedFileLease;
  } | null>(null);
  const [shares, setShares] = createSignal<readonly SharedFileMetadata[]>([]);
  const [device, setDevice] = createSignal("");
  const [source, setSource] = createSignal<File | null>(null);
  const [message, setMessage] = createMessageSignal();
  const [busy, setBusy] = createSignal(false);
  let wanted: string | null = null;
  let serial = 0;
  let deadlineSignal: AbortSignal | undefined;
  let dialog: HTMLDialogElement | undefined;

  const name = () => props.path.split("/").at(-1) ?? "file";
  const isLocal = createMemo(() => props.localDevices !== undefined);
  const connected = () => props.status === "ready" && !document.hidden;
  const devices = () =>
    (props.localDevices ?? []).filter(
      (entry) =>
        entry.scope === "full" &&
        entry.authMethod === "e2ee_key" &&
        entry.revokedAt === null &&
        (entry.expiresAt === null || entry.expiresAt > Date.now()),
    );
  const close = () => {
    serial++;
    wanted = null;
    deadlineSignal?.removeEventListener("abort", close);
    setVisible(null);
    setSource(null);
    setDevice("");
    setShares([]);
    setMessage(null);
    setBusy(false);
    setPanel(false);
  };
  const arm = (file: SharedFileContent, lease: SharedFileLease) => {
    deadlineSignal?.removeEventListener("abort", close);
    const delay = Math.ceil(sharedFileDeadline(lease) - performance.now());
    if (delay <= 0) {
      close();
      return;
    }
    setVisible({ file, lease });
    deadlineSignal = AbortSignal.timeout(delay);
    deadlineSignal.addEventListener("abort", close, { once: true });
  };

  createEffect(
    on(
      () => [props.routeKey, props.projectId, props.path] as const,
      (next, previous) => {
        if (previous && next.some((value, i) => value !== previous[i])) close();
      },
    ),
  );
  createEffect(
    on(
      () => props.revokedShareId,
      (id) => {
        if (id && (id === wanted || id === visible()?.file.id)) close();
      },
    ),
  );
  createEffect(
    on(
      () => [props.status, props.remoteMediaAllowed, isLocal()] as const,
      ([status, allowed, local]) => {
        const current = visible();
        if (document.hidden || (!allowed && !local)) {
          close();
          return;
        }
        if (!current) {
          if (panel() && status !== "ready") close();
          return;
        }
        if (status !== "ready") {
          arm(current.file, interruptSharedFileLease(current.lease, performance.now()));
          return;
        }
        if (current.lease.graceUntil === null) return;
        const seq = ++serial;
        void props
          .onRead(current.file.id)
          .then((file) => {
            if (seq !== serial || props.status !== "ready" || document.hidden) return;
            const lease =
              file && file.id === current.file.id
                ? confirmSharedFileLease(current.lease, performance.now(), file.ttlMs)
                : null;
            if (!lease || !file) close();
            else arm(file, lease);
          })
          .catch(() => {
            // A transport error during reconnect does not extend the already armed deadline.
          });
      },
    ),
  );
  createEffect(() => {
    if (!panel()) return;
    queueMicrotask(() => {
      if (panel() && dialog?.isConnected && !dialog.open) dialog.showModal();
    });
  });
  onMount(() => {
    const hide = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", close);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", close);
    });
  });
  onCleanup(close);

  const refresh = async (seq: number) => {
    const all = await props.onList(props.projectId);
    if (seq !== serial || !connected()) return;
    setShares(
      all
        .filter((item) => item.projectId === props.projectId && item.path === props.path)
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt),
    );
  };
  const open = async () => {
    if (!connected() || (!isLocal() && !props.remoteMediaAllowed)) return;
    const seq = ++serial;
    setPanel(true);
    setBusy(true);
    try {
      await refresh(seq);
    } catch {
      if (seq === serial) setMessage(() => tr("Could not reach the Mac."));
    } finally {
      if (seq === serial) setBusy(false);
    }
  };
  const read = async (entry: SharedFileMetadata) => {
    if (!props.remoteMediaAllowed || !connected() || visible()) return;
    const seq = ++serial;
    wanted = entry.id;
    setBusy(true);
    try {
      const file = await props.onRead(entry.id);
      if (seq !== serial || !props.remoteMediaAllowed || !connected()) return;
      if (!file || file.id !== entry.id) {
        setMessage(() => tr("This snapshot is no longer available."));
        setShares([]);
        return;
      }
      arm(file, startSharedFileLease(performance.now(), file.ttlMs));
    } catch {
      if (seq === serial) setMessage(() => tr("Could not reach the Mac."));
    } finally {
      if (seq === serial) {
        wanted = null;
        setBusy(false);
      }
    }
  };
  const share = async () => {
    const file = source();
    const id = device();
    if (!file || !connected() || !isLocal() || !devices().some((d) => d.id === id)) return;
    if (file.name !== name() || file.size > MAX_SHARED_FILE_BYTES) {
      setMessage(() => tr("Choose the matching text file, up to 12 KB."));
      return;
    }
    const seq = ++serial;
    setBusy(true);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (seq !== serial || !connected()) return;
      const result = await props.onShare(props.projectId, props.path, id, text);
      if (seq !== serial) return;
      setMessage(() =>
        result === "limit"
          ? tr("Share limit reached. Revoke an older snapshot before sharing a new file.")
          : result
            ? tr("Snapshot shared for one hour.")
            : tr("This file or device cannot be shared."),
      );
      if (result && result !== "limit") await refresh(seq);
    } catch {
      if (seq === serial) setMessage(() => tr("Could not share this UTF-8 text file."));
    } finally {
      if (seq === serial) {
        setSource(null);
        setBusy(false);
      }
    }
  };
  const revoke = async (entry: SharedFileMetadata) => {
    if (!isLocal() || !connected()) return;
    const seq = ++serial;
    setBusy(true);
    try {
      const removed = await props.onRevoke(entry.id);
      if (seq !== serial) return;
      setMessage(() =>
        removed ? tr("Sharing removed.") : tr("This snapshot is already unavailable."),
      );
      await refresh(seq);
    } catch {
      if (seq === serial) setMessage(() => tr("Could not reach the Mac."));
    } finally {
      if (seq === serial) setBusy(false);
    }
  };

  return (
    <Show when={isLocal() || props.remoteMediaAllowed}>
      <button
        type="button"
        class="ap-md-file-path-toggle"
        disabled={props.status !== "ready"}
        onClick={() => void open()}
      >
        {isLocal() ? tr("Share snapshot") : tr("Preview shared file")}
      </button>
      <Show when={panel()}>
        <Portal>
          <dialog
            ref={dialog}
            aria-label={isLocal() ? tr("Share file snapshot") : tr("Shared file preview")}
            class="m-auto max-h-[80dvh] w-[min(92vw,44rem)] rounded-xl border border-zinc-700 bg-zinc-950 p-4 text-zinc-100 backdrop:bg-black/60"
            onCancel={(event) => {
              event.preventDefault();
              close();
            }}
          >
            <header class="mb-3 flex items-center justify-between gap-2">
              <strong class="min-w-0 break-all">{name()}</strong>
              <button type="button" class="ap-link min-h-8" onClick={close}>
                {tr("Close")}
              </button>
            </header>
            <Show when={isLocal()}>
              <p class="mb-3 text-sm text-zinc-300">
                {tr(
                  "Choose the file on this Mac and one paired device. Only this copy is shared, for one hour.",
                )}
              </p>
              <label class="block text-sm">
                {tr("Paired device")}
                <select
                  class="ml-2 border border-zinc-700 bg-zinc-950 p-1"
                  value={device()}
                  onChange={(event) => setDevice(event.currentTarget.value)}
                >
                  <option value="">{tr("Select a device")}</option>
                  <For each={devices()}>
                    {(entry) => <option value={entry.id}>{entry.deviceName}</option>}
                  </For>
                </select>
              </label>
              <Show
                when={source() === null}
                fallback={<p class="my-2 text-sm">{source()?.name}</p>}
              >
                <label class="my-2 block text-sm">
                  {tr("File to share")}
                  <input
                    type="file"
                    class="ml-2 max-w-full"
                    onChange={(event) => setSource(event.currentTarget.files?.[0] ?? null)}
                  />
                </label>
              </Show>
              <button
                type="button"
                class="ap-link min-h-9"
                disabled={!source() || !device() || busy()}
                onClick={() => void share()}
              >
                {tr("Share this snapshot")}
              </button>
              <Show when={source()}>
                <button
                  type="button"
                  class="ap-link ml-2"
                  disabled={busy()}
                  onClick={() => setSource(null)}
                >
                  {tr("Change file")}
                </button>
              </Show>
              <For each={shares()}>
                {(entry) => (
                  <div class="mt-2 flex flex-wrap items-center gap-2 text-sm">
                    <span>
                      {tr("Shared with {p0}", {
                        p0:
                          devices().find((d) => d.id === entry.deviceId)?.deviceName ??
                          tr("paired device"),
                      })}
                    </span>
                    <button
                      type="button"
                      class="ap-link"
                      disabled={busy()}
                      onClick={() => void revoke(entry)}
                    >
                      {tr("Revoke")}
                    </button>
                  </div>
                )}
              </For>
            </Show>
            <Show when={!isLocal()}>
              <Show
                when={visible()}
                fallback={
                  <Show
                    when={shares()[0]}
                    fallback={
                      <p class="text-sm">
                        {busy()
                          ? tr("Checking for a shared snapshot…")
                          : tr("No snapshot shared with this device. Share it from the Mac first.")}
                      </p>
                    }
                  >
                    {(entry) => (
                      <button
                        type="button"
                        class="ap-link min-h-9"
                        disabled={busy() || props.status !== "ready"}
                        onClick={() => void read(entry())}
                      >
                        {tr("Open read-only snapshot")}
                      </button>
                    )}
                  </Show>
                }
              >
                {(current) => {
                  const lines = () => current().file.text.split("\n");
                  const line = () => Math.min(Math.max(1, props.line ?? 1), lines().length);
                  const first = () => Math.max(0, line() - 7);
                  const itemText = () =>
                    lines()
                      .slice(first(), Math.min(lines().length, line() + 18))
                      .map(
                        (text, i) =>
                          `${first() + i + 1}${first() + i + 1 === line() ? " › " : "   "}${text}`,
                      )
                      .join("\n");
                  return (
                    <>
                      <p class="mb-2 text-sm text-zinc-400">
                        {current().lease.graceUntil === null
                          ? tr("Snapshot from {p0} · read-only", {
                              p0: new Date(current().file.createdAt).toLocaleTimeString(),
                            })
                          : tr("Snapshot from {p0} · read-only · reconnecting", {
                              p0: new Date(current().file.createdAt).toLocaleTimeString(),
                            })}
                      </p>
                      <pre class="max-h-[55dvh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-zinc-900 p-3 text-sm">
                        {itemText()}
                      </pre>
                    </>
                  );
                }}
              </Show>
            </Show>
            <Show when={message()}>
              <p role="status" class="mt-2 text-sm text-zinc-300">
                {message()}
              </p>
            </Show>
          </dialog>
        </Portal>
      </Show>
    </Show>
  );
}
