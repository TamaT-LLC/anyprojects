import { batch, createEffect, createMemo, createSignal, Index, onCleanup, Show } from "solid-js";
import { t } from "../i18n/index.js";
import {
  drawnImage,
  emptyImageDraft,
  type ImageFeedbackActions,
  type ImageTarget,
  imageKey,
  imagePin,
  imagePoint,
  imagePrompt,
  type Pin,
} from "../image-feedback.js";
import { Badge, Button, Input, Textarea } from "./ui/index.js";

export function createImageFeedback(
  actions: () => ImageFeedbackActions | undefined,
  target: () => ImageTarget | undefined,
  close?: () => void,
) {
  const [loaded, setLoaded] = createSignal<HTMLImageElement>();
  const [editing, setEditing] = createSignal(false);
  const key = createMemo(() => {
    const image = target();
    return image && imageKey(image);
  });
  const draft = () => actions()?.drafts.get(key() ?? "") ?? emptyImageDraft;
  const change = (items: readonly Pin[], note = draft().note) => {
    const id = key();
    if (id) actions()?.drafts.change(id, { items, note });
  };
  const size = () => ({
    width: loaded()?.naturalWidth || target()?.width || 0,
    height: loaded()?.naturalHeight || target()?.height || 0,
  });
  const canInsert = () => !!close && actions()?.canInsert(target()?.threadId ?? "");
  const delivery = () => actions()?.delivery(target()?.threadId ?? "");
  const available = () => loaded() && target() && (canInsert() || delivery());
  const active = () => editing() && !!available();
  function submit(insert: boolean) {
    const image = target();
    const api = actions();
    if (!image || !api || !draft().items.length) return;
    const text = imagePrompt(image, draft(), size());
    if (insert && canInsert()) {
      batch(() => {
        close?.();
        api.insert(image.threadId, text);
      });
    } else if (!insert && delivery()) api.send(image, text);
  }
  function Toggle() {
    return (
      <Show when={available()}>
        <Button
          size="sm"
          data-image-annotate
          variant={editing() ? "primary" : "secondary"}
          aria-pressed={editing()}
          onClick={() => setEditing((v) => !v)}
        >
          {t("Annotate")}
        </Button>
      </Show>
    );
  }
  function Overlay() {
    const [box, setBox] = createSignal({ left: 0, top: 0, width: 0, height: 0 });
    const [pending, setPending] = createSignal<Pin>();
    let drag: { id: number; start: { x: number; y: number } } | undefined;
    const cancel = () => {
      drag = undefined;
      setPending(undefined);
    };
    createEffect(() => {
      const img = loaded();
      if (!img || !active()) return;
      const measure = () => {
        const { width, height } = img.getBoundingClientRect();
        setBox(
          drawnImage(
            { left: 0, top: 0, width, height },
            size(),
            getComputedStyle(img).objectFit === "contain",
          ),
        );
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(img);
      const cancelDrag = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape" || !drag) return;
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      };
      window.addEventListener("keydown", cancelDrag, true);
      onCleanup(() => {
        observer.disconnect();
        window.removeEventListener("keydown", cancelDrag, true);
        cancel();
      });
    });
    function move(ev: PointerEvent & { currentTarget: HTMLDivElement }, finish: boolean) {
      if (!drag || ev.pointerId !== drag.id) return;
      const bounds = ev.currentTarget.getBoundingClientRect();
      const end = imagePoint(bounds, { x: ev.clientX, y: ev.clientY }, true);
      if (end) {
        const pin = imagePin(drag.start, end, bounds);
        if (finish) change([...draft().items, pin]);
        else setPending(pin);
      }
      if (finish) cancel();
    }
    const pins = () => {
      const pin = pending();
      return pin ? [...draft().items, pin] : draft().items;
    };
    return (
      <Show when={active()}>
        <div
          data-image-layer
          class="absolute cursor-crosshair select-none"
          style={{
            left: `${box().left}px`,
            top: `${box().top}px`,
            width: `${box().width}px`,
            height: `${box().height}px`,
            "touch-action": "none",
          }}
          onPointerDown={(ev) => {
            if (drag || ev.button !== 0 || !ev.isPrimary) return;
            const start = imagePoint(ev.currentTarget.getBoundingClientRect(), {
              x: ev.clientX,
              y: ev.clientY,
            });
            if (!start) return;
            ev.preventDefault();
            ev.currentTarget.setPointerCapture(ev.pointerId);
            drag = { id: ev.pointerId, start };
            setPending({ ...start, kind: "point", text: "" });
          }}
          onPointerMove={(ev) => move(ev, false)}
          onPointerUp={(ev) => move(ev, true)}
          onLostPointerCapture={(ev) => {
            if (drag?.id === ev.pointerId) cancel();
          }}
          onPointerCancel={(ev) => {
            if (drag?.id === ev.pointerId) cancel();
          }}
        >
          <Index each={pins()}>
            {(pin, i) => {
              const rect = () => {
                const item = pin();
                return item.kind === "rect" ? item : undefined;
              };
              return (
                <div
                  data-image-pin={i + 1}
                  class="pointer-events-none absolute"
                  style={{
                    left: `${pin().x * 100}%`,
                    top: `${pin().y * 100}%`,
                    width: `${(rect()?.width ?? 0) * 100}%`,
                    height: `${(rect()?.height ?? 0) * 100}%`,
                    outline: rect() ? "2px solid var(--accent-fg)" : undefined,
                    "box-shadow": rect() ? "inset 0 0 0 2px var(--bg-panel)" : undefined,
                  }}
                >
                  <Badge
                    tone="accent"
                    class="absolute"
                    style={{
                      transform: "translate(-50%, -50%)",
                      background: "var(--bg-panel)",
                      outline: "2px solid var(--accent-fg)",
                    }}
                  >
                    #{i + 1}
                  </Badge>
                </div>
              );
            }}
          </Index>
        </div>
      </Show>
    );
  }
  function Panel() {
    return (
      <Show when={active()}>
        <div
          data-image-feedback
          class="ap-scroll flex shrink-0 flex-col gap-2 overflow-auto p-2"
          style={{ "max-height": "32dvh" }}
        >
          <p>{t("Click to pin or drag to mark an area.")}</p>
          <Index each={draft().items}>
            {(pin, i) => (
              <div class="flex items-center gap-2">
                <Badge tone="accent">#{i + 1}</Badge>
                <Input
                  class="min-w-0 flex-1"
                  maxlength={500}
                  aria-label={t("Comment on pin #{p0}", { p0: i + 1 })}
                  value={pin().text}
                  onInput={(ev) =>
                    change(
                      draft().items.map((item, j) =>
                        i === j ? { ...item, text: ev.currentTarget.value } : item,
                      ),
                    )
                  }
                />
                <Button
                  size="sm"
                  data-image-remove={i + 1}
                  aria-label={t("Remove pin #{p0}", { p0: i + 1 })}
                  onClick={() => change(draft().items.filter((_, j) => j !== i))}
                >
                  {t("Remove")}
                </Button>
              </div>
            )}
          </Index>
          <Textarea
            rows={1}
            maxlength={2000}
            aria-label={t("Additional notes")}
            placeholder={t("Additional notes")}
            value={draft().note}
            onInput={(ev) => change(draft().items, ev.currentTarget.value)}
          />
          <div class="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => change([], "")}
              disabled={!draft().items.length && !draft().note}
            >
              {t("Clear annotations")}
            </Button>
            <Show when={canInsert()}>
              <Button
                size="sm"
                data-image-insert
                disabled={!draft().items.length}
                onClick={() => submit(true)}
              >
                {t("Insert into composer")}
              </Button>
            </Show>
            <Show when={delivery()}>
              <Button
                size="sm"
                data-image-send
                variant="primary"
                disabled={!draft().items.length}
                onClick={() => submit(false)}
              >
                {delivery() === "next" ? t("Send next") : t("Send to Worker")}
              </Button>
            </Show>
          </div>
        </div>
      </Show>
    );
  }
  return { Toggle, Overlay, Panel, setLoaded, active };
}
