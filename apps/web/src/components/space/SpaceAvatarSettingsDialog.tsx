import {
  canAccessLocalSpaceAvatars,
  MAX_VRM_ASSET_BYTES,
  MAX_VRM_ASSET_COUNT,
  MAX_VRM_TOTAL_QUOTA_BYTES,
  SPACE_AVATAR_SLOTS,
  type UiLocale,
  validateVrmGlbBinary,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { SpaceAvatarState, SpaceAvatarTarget } from "../../space/vrm-stage-runtime.js";
import { Badge, Button, Card, Dialog, Input, Notice, Select } from "../ui/index.js";
import { formatSpaceSlotLabel } from "./space-meta.js";

export type { SpaceAvatarState, SpaceAvatarTarget };
export interface SpaceAvatarSettingsDialogProps {
  open: boolean;
  initialState?: SpaceAvatarState | null;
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
  const tr = (en: string, ja: string) => (p.locale === "ja" ? ja : en);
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
    if (connection)
      untrack(() => {
        if (p.initialState) setState(p.initialState);
        else void request();
      });
  });

  function message(code: string) {
    switch (code) {
      case "INVALID_VRM":
        return tr(
          "Choose a valid, self-contained VRM 1.0 or 0.x file. External resources are blocked.",
          "外部参照のない VRM 1.0 または 0.x の .vrm ファイルを選んでください。",
        );
      case "TOO_LARGE":
        return tr(
          "Each VRM file must be 50 MiB or smaller.",
          "VRM ファイルは1件 50 MiB 以下にしてください。",
        );
      case "QUOTA_EXCEEDED":
        return tr(
          "Storage is full. Remove an avatar and try again.",
          "保存上限に達しました。アバターを削除してから再度お試しください。",
        );
      default:
        return tr(
          "Could not update avatars. Reopen the dialog to reload.",
          "アバターを更新できませんでした。画面を開き直して再読み込みしてください。",
        );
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
    <Dialog
      open={p.open}
      onClose={p.onClose}
      size="lg"
      title={tr("Space avatars", "Space アバター")}
    >
      <Show
        when={local()}
        fallback={
          <Notice>
            {tr(
              "Custom VRM files stay on the host computer. Open Space locally to manage them.",
              "カスタム VRM はホスト端末内にのみ保存されます。設定はホスト端末で開いてください。",
            )}
          </Notice>
        }
      >
        <Show
          when={target()}
          fallback={
            <Notice>
              {tr(
                "Connect to the local host to manage avatars.",
                "アバターを設定するにはローカルホストに接続してください。",
              )}
            </Notice>
          }
        >
          <div class="grid min-w-0 gap-3" aria-busy={busy()}>
            <div class={row}>
              <strong>{tr("Drop a .vrm file on a slot", "各枠に .vrm をドロップ")}</strong>
              <Badge>
                {MAX_VRM_ASSET_BYTES / MiB} MiB {tr("per file", "/ 件")}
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
                  const title = formatSpaceSlotLabel(slot, p.locale);
                  const selected = () => state().slots[slot] ?? "";
                  return (
                    <Card
                      padding="sm"
                      data-space-slot={slot}
                      style={{
                        "border-color":
                          dragging() === slot ? "var(--accent-fg)" : "var(--border-strong)",
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragging(slot);
                      }}
                      onDragLeave={() => setDragging("")}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragging("");
                        upload(slot, e.dataTransfer?.files[0]);
                      }}
                    >
                      <div class="grid min-w-0 gap-2">
                        <div class={row}>
                          <strong>{title}</strong>
                          <Badge>{slot}</Badge>
                        </div>
                        <div class={row}>
                          {choices(
                            title,
                            selected,
                            (id) => void assign({ slot }, id),
                            tr("Bundled avatar", "同梱アバター"),
                          )}
                          <Button
                            size="sm"
                            disabled={busy() || !selected()}
                            onClick={() => assign({ slot }, "")}
                          >
                            {tr("Reset", "リセット")}
                          </Button>
                        </div>
                        <Input
                          type="file"
                          class="w-full"
                          aria-label={tr("Upload for ", "アップロード先 ") + title}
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
            <strong>{tr("Model overrides", "モデル別の割り当て")}</strong>
            <div class={row}>
              <Input
                class="flex-1"
                aria-label={tr("Model ID", "モデル ID")}
                value={model()}
                disabled={busy()}
                maxLength={256}
                placeholder="claude-opus-5-6"
                onInput={(e) => setModel(e.currentTarget.value)}
              />
              {choices(
                tr("Avatar for model", "モデル用アバター"),
                asset,
                setAsset,
                tr("Choose avatar…", "アバターを選択…"),
              )}
              <Button
                variant="primary"
                disabled={busy() || !model().trim() || !asset()}
                onClick={() => assign({ modelId: model().trim() }, asset())}
              >
                {tr("Assign", "割り当て")}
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
                    tr("Use family slot", "ファミリー枠を使用"),
                  )}
                  <Button size="sm" disabled={busy()} onClick={() => assign({ modelId }, "")}>
                    {tr("Remove", "解除")}
                  </Button>
                </div>
              )}
            </For>
            <strong>{tr("Avatar library", "アバターライブラリ")}</strong>
            <For
              each={state().assets}
              fallback={
                <small>
                  {tr(
                    "Upload an avatar to a slot to reuse it here.",
                    "枠に登録したアバターは他の枠やモデルでも使えます。",
                  )}
                </small>
              }
            >
              {(a) => (
                <div class={row} data-space-asset={a.id}>
                  <span class="min-w-0 flex-1" style={{ "overflow-wrap": "anywhere" }}>
                    {a.name}
                  </span>
                  <Badge>VRM {a.vrmVersion}</Badge>
                  <small>
                    {(a.byteLength / MiB).toFixed(2)} / {MAX_VRM_ASSET_BYTES / MiB} MiB
                  </small>
                  <Show
                    when={deleting() === a.id}
                    fallback={
                      <Button size="sm" disabled={busy()} onClick={() => setDeleting(a.id)}>
                        {tr("Delete", "削除")}
                      </Button>
                    }
                  >
                    <small>
                      {tr("Also clears all assignments.", "割り当てもすべて解除します。")}
                    </small>
                    <Button size="sm" disabled={busy()} onClick={() => setDeleting("")}>
                      {tr("Cancel", "キャンセル")}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy()}
                      onClick={() => request({ method: "DELETE", id: a.id })}
                    >
                      {tr("Delete file", "ファイルを削除")}
                    </Button>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
      <footer>
        <Button onClick={p.onClose}>{tr("Close", "閉じる")}</Button>
      </footer>
    </Dialog>
  );
}
