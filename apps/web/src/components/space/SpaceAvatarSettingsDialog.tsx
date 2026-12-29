import {
  canAccessLocalSpaceAvatars,
  MAX_VRM_ASSET_BYTES,
  MAX_VRM_ASSET_COUNT,
  MAX_VRM_TOTAL_QUOTA_BYTES,
  SPACE_AVATAR_SLOTS,
  type UiLocale,
  validateVrmGlbBinary,
} from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { en, ja } from "../../i18n/index.js";
import type { SpaceAvatarState, SpaceAvatarTarget } from "../../space/vrm-stage-runtime.js";
import { Badge, Button, Card, Dialog, Input, Notice, Select } from "../ui/index.js";
import { formatSpaceSlotLabel, spaceText } from "./space-meta.js";

export type { SpaceAvatarState, SpaceAvatarTarget };
export interface SpaceAvatarSettingsDialogProps {
  modelSuggestions?: readonly string[];
  open: boolean;
  onClose: () => void;
  locale: UiLocale;
  authContext: { mode: string };
  avatarTarget?: SpaceAvatarTarget | null;
  onStateChange?: (state: SpaceAvatarState) => void;
}

const MiB = 1024 * 1024;
const row = "flex min-w-0 flex-wrap items-center gap-2";
type Assignment = { slot: string } | { modelId: string };
type Change =
  | { method: "POST"; file: File; slot: string }
  | { method: "PUT"; assignment: Assignment; assetId: string | null }
  | { method: "DELETE"; id: string };
const empty: SpaceAvatarState = { slots: {}, variants: {}, assets: [] };

export function SpaceAvatarSettingsDialog(p: SpaceAvatarSettingsDialogProps) {
  const tr = (key: Parameters<typeof spaceText>[1]) => spaceText(p.locale, key);
  const format = (
    key: "Upload .vrm for {p0}" | "Upload for {p0}" | "Clear assignments for {p0}?",
    value: string,
  ) => (p.locale === "ja" ? ja : en)[key].replace("{p0}", () => value);
  const listId = createUniqueId();
  function usages(id: string) {
    return [
      ...SPACE_AVATAR_SLOTS.filter((slot) => state().slots[slot] === id).map((slot) =>
        formatSpaceSlotLabel(slot, p.locale),
      ),
      ...Object.keys(state().variants).filter((model) => state().variants[model] === id),
    ];
  }
  const local = () => canAccessLocalSpaceAvatars(p.authContext);
  const target = createMemo(() => (p.open && local() ? (p.avatarTarget ?? null) : null), null, {
    equals: (a, b) =>
      a?.url === b?.url && JSON.stringify(a?.headers) === JSON.stringify(b?.headers),
  });
  const [state, setState] = createSignal(empty);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [model, setModel] = createSignal("");
  const [asset, setAsset] = createSignal("");
  const [dragging, setDragging] = createSignal("");
  const [deleting, setDeleting] = createSignal("");
  const used = createMemo(() => state().assets.reduce((sum, a) => sum + a.byteLength, 0));
  let controller: AbortController | undefined;
  createEffect(() => {
    const connection = target();
    controller = new AbortController();
    const current = controller;
    onCleanup(() => current.abort());
    setState(empty);
    setModel("");
    setAsset("");
    setDeleting("");
    setDragging("");
    setBusy(false);
    setError("");
    if (connection) untrack(() => void request());
  });

  function message(code: string) {
    switch (code) {
      case "INVALID_VRM":
        return tr(
          "Choose a valid, self-contained VRM 1.0 or 0.x file. External resources are blocked.",
        );
      case "TOO_LARGE":
        return tr("Each VRM file must be 50 MiB or smaller.");
      case "QUOTA_EXCEEDED":
        return tr("Storage is full. Remove an avatar and try again.");
      default:
        return tr("Could not update avatars. Reopen the dialog to reload.");
    }
  }
  async function request(change?: Change) {
    const endpoint = target();
    const signal = controller?.signal;
    if (!endpoint || !local() || !signal || signal.aborted || busy()) return;
    setBusy(true);
    setError("");
    try {
      const url = new URL(endpoint.url);
      const headers = new Headers(endpoint.headers);
      const init: RequestInit = {
        headers,
        method: change?.method ?? "GET",
        signal,
        redirect: "error",
        cache: "no-store",
      };
      if (change?.method === "POST") {
        const { file, slot } = change;
        if (file.size > MAX_VRM_ASSET_BYTES) throw new Error("TOO_LARGE");
        if (!/\.vrm$/i.test(file.name)) throw new Error("INVALID_VRM");
        const bytes = await file.arrayBuffer();
        if (!validateVrmGlbBinary(new Uint8Array(bytes))) throw new Error("INVALID_VRM");
        url.searchParams.set("slot", slot);
        url.searchParams.set("name", file.name);
        headers.set("Content-Type", "application/octet-stream");
        init.body = bytes;
      } else if (change?.method === "PUT") {
        headers.set("Content-Type", "application/json");
        init.body = JSON.stringify({ ...change.assignment, assetId: change.assetId });
      } else if (change?.method === "DELETE") url.searchParams.set("id", change.id);
      if (signal.aborted || target() !== endpoint || !local()) return;
      const response = await fetch(url, init);
      const result = await response.json();
      if (signal.aborted || target() !== endpoint || !local()) return;
      if (!response.ok || !result.ok) throw new Error(result.error);
      const { assets, slots, variants }: SpaceAvatarState = change ? result.state : result;
      const next = { assets, slots, variants };
      setState(next);
      setDeleting("");
      if (!assets.some((a) => a.id === asset())) setAsset("");
      if (change?.method === "PUT" && "modelId" in change.assignment) setModel("");
      p.onStateChange?.(next);
    } catch (e) {
      if (!signal.aborted) setError(message(e instanceof Error ? e.message : ""));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  function upload(slot: string, file?: File) {
    if (file) void request({ method: "POST", slot, file });
  }
  function assign(assignment: Assignment, id: string) {
    return request({ method: "PUT", assignment, assetId: id || null });
  }
  function choices(
    label: string,
    value: () => string,
    change: (id: string) => void,
    placeholder: string,
  ) {
    return (
      <Select
        class="min-w-0 flex-1"
        disabled={busy()}
        aria-label={label}
        value={value()}
        onChange={(e) => change(e.currentTarget.value)}
      >
        <option value="">{placeholder}</option>
        <For each={state().assets}>{(a) => <option value={a.id}>{a.name}</option>}</For>
      </Select>
    );
  }
  return (
    <Dialog open={p.open} onClose={p.onClose} size="lg" title={tr("Space avatars")}>
      <Show
        when={local()}
        fallback={
          <Notice>
            {tr("Custom VRM files stay on the host computer. Open Space locally to manage them.")}
          </Notice>
        }
      >
        <Show
          when={target()}
          fallback={<Notice>{tr("Connect to the local host to manage avatars.")}</Notice>}
        >
          <div class="grid min-w-0 gap-3" aria-busy={busy()}>
            <div class={row}>
              <strong>{tr("Drop a .vrm file on a slot")}</strong>
              <Badge>
                {MAX_VRM_ASSET_BYTES / MiB} MiB {tr("per file")}
              </Badge>
              <Badge>
                {(used() / MiB).toFixed(2)} / {MAX_VRM_TOTAL_QUOTA_BYTES / MiB} MiB
              </Badge>
              <Badge>
                {state().assets.length} / {MAX_VRM_ASSET_COUNT}
              </Badge>
            </div>
            <Show when={error()}>
              <Notice tone="danger">{error()}</Notice>
            </Show>
            <div
              class="grid min-w-0 gap-2"
              style={{ "grid-template-columns": "repeat(auto-fit,minmax(min(100%,20rem),1fr))" }}
            >
              <For each={SPACE_AVATAR_SLOTS}>
                {(slot) => {
                  let file!: HTMLInputElement;
                  const title = formatSpaceSlotLabel(slot, p.locale);
                  const selected = () => state().slots[slot] ?? "";
                  return (
                    <Card
                      padding="sm"
                      data-space-slot={slot}
                      style={{
                        background: dragging() === slot ? "var(--accent-surface)" : undefined,
                        "border-color":
                          dragging() === slot ? "var(--accent-fg)" : "var(--border-strong)",
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragging(slot);
                      }}
                      onDragLeave={(e) => {
                        if (
                          e.relatedTarget instanceof Node &&
                          e.currentTarget.contains(e.relatedTarget)
                        )
                          return;
                        setDragging("");
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragging("");
                        upload(slot, e.dataTransfer?.files[0]);
                      }}
                    >
                      <div class="grid min-w-0 gap-2">
                        <div class={row}>
                          <strong>{title}</strong>
                          <Badge class="max-w-full shrink whitespace-normal wrap-anywhere">
                            {state().assets.find((a) => a.id === selected())?.name ??
                              tr("Bundled avatar")}
                          </Badge>
                        </div>
                        <div class={row}>
                          {choices(
                            title,
                            selected,
                            (id) => void assign({ slot }, id),
                            tr("Bundled avatar"),
                          )}
                          <Button
                            size="sm"
                            disabled={busy() || !selected()}
                            onClick={() => assign({ slot }, "")}
                          >
                            {tr("Reset")}
                          </Button>
                        </div>
                        <Button
                          size="sm"
                          disabled={busy()}
                          aria-label={format("Upload .vrm for {p0}", title)}
                          onClick={() => file.click()}
                        >
                          {tr("Upload .vrm…")}
                        </Button>
                        <input
                          ref={file}
                          type="file"
                          tabIndex={-1}
                          class="sr-only"
                          aria-label={format("Upload for {p0}", title)}
                          disabled={busy()}
                          accept=".vrm"
                          onChange={(e) => {
                            upload(slot, e.currentTarget.files?.[0]);
                            e.currentTarget.value = "";
                          }}
                        />
                      </div>
                    </Card>
                  );
                }}
              </For>
            </div>
            <strong>{tr("Model overrides")}</strong>
            <div class={row}>
              <Input
                class="flex-1"
                aria-label={tr("Model ID")}
                value={model()}
                disabled={busy()}
                maxLength={256}
                list={listId}
                placeholder={p.modelSuggestions?.[0] ?? tr("Model ID")}
                onInput={(e) => setModel(e.currentTarget.value)}
              />
              <datalist id={listId}>
                <For each={p.modelSuggestions}>{(id) => <option value={id} />}</For>
              </datalist>
              {choices(tr("Avatar for model"), asset, setAsset, tr("Choose avatar…"))}
              <Button
                variant="primary"
                disabled={busy() || !model().trim() || !asset()}
                onClick={() => assign({ modelId: model().trim() }, asset())}
              >
                {tr("Assign")}
              </Button>
            </div>
            <For each={Object.keys(state().variants)}>
              {(modelId) => (
                <div class={row} data-space-variant={modelId}>
                  <span class="min-w-0 flex-1" style={{ "overflow-wrap": "anywhere" }}>
                    {modelId}
                  </span>
                  {choices(
                    modelId,
                    () => state().variants[modelId] ?? "",
                    (id) => void assign({ modelId }, id),
                    tr("Use family slot"),
                  )}
                  <Button size="sm" disabled={busy()} onClick={() => assign({ modelId }, "")}>
                    {tr("Unassign")}
                  </Button>
                </div>
              )}
            </For>
            <strong>{tr("Avatar library")}</strong>
            <For
              each={state().assets}
              fallback={<small>{tr("Upload an avatar to a slot to reuse it here.")}</small>}
            >
              {(a) => (
                <div class={row} data-space-asset={a.id}>
                  <span class="min-w-0 flex-1" style={{ "overflow-wrap": "anywhere" }}>
                    {a.name}
                  </span>
                  <For each={usages(a.id)} fallback={<Badge>{tr("Unused")}</Badge>}>
                    {(label) => (
                      <Badge class="max-w-full shrink whitespace-normal wrap-anywhere">
                        {label}
                      </Badge>
                    )}
                  </For>
                  <Badge>VRM {a.vrmVersion}</Badge>
                  <small>
                    {(a.byteLength / MiB).toFixed(2)} / {MAX_VRM_ASSET_BYTES / MiB} MiB
                  </small>
                  <Show
                    when={deleting() === a.id}
                    fallback={
                      <Button size="sm" disabled={busy()} onClick={() => setDeleting(a.id)}>
                        {tr("Delete")}
                      </Button>
                    }
                  >
                    <small>
                      {usages(a.id).length
                        ? format("Clear assignments for {p0}?", usages(a.id).join(", "))
                        : tr("Delete this file?")}
                    </small>
                    <Button size="sm" disabled={busy()} onClick={() => setDeleting("")}>
                      {tr("Cancel")}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy()}
                      onClick={() => request({ method: "DELETE", id: a.id })}
                    >
                      {tr("Delete file")}
                    </Button>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
      <footer>
        <Button onClick={p.onClose}>{tr("Close")}</Button>
      </footer>
    </Dialog>
  );
}
