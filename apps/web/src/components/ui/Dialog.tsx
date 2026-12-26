import { createEffect, createUniqueId, type JSX, onCleanup, Show, splitProps } from "solid-js";
export interface DialogProps
  extends Omit<
    JSX.DialogHtmlAttributes<HTMLDialogElement>,
    "title" | "onClose" | "onCancel" | "size"
  > {
  open: boolean;
  onClose: () => void;
  size?: "sm" | "md" | "lg";
  sheetOnMobile?: boolean;
  title?: JSX.Element;
  ariaLabel?: string;
  closeOnBackdrop?: boolean;
}
export function Dialog(props: DialogProps) {
  const [p, rest] = splitProps(props, [
    "class",
    "open",
    "onClose",
    "size",
    "sheetOnMobile",
    "title",
    "ariaLabel",
    "closeOnBackdrop",
    "children",
    "ref",
    "aria-label",
    "aria-labelledby",
  ]);
  const titleId = createUniqueId();
  let dialog!: HTMLDialogElement;
  let disposed = false;
  let pressedBackdrop = false;
  function isBackdrop(event: MouseEvent) {
    if (event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX >= rect.right ||
      event.clientY < rect.top ||
      event.clientY >= rect.bottom
    );
  }
  onCleanup(() => {
    disposed = true;
    if (dialog?.open) dialog.close();
  });
  createEffect(() => {
    pressedBackdrop = false;
    if (p.open && !dialog.open) dialog.showModal();
    else if (!p.open && dialog.open) dialog.close();
  });
  return (
    <dialog
      {...rest}
      ref={(el) => {
        dialog = el;
        if (typeof p.ref === "function") p.ref(el);
      }}
      class={`ap-ui-dialog ${p.class ?? ""}`}
      data-size={p.size ?? "md"}
      data-sheet={p.sheetOnMobile}
      aria-label={p.ariaLabel ?? p["aria-label"]}
      aria-labelledby={
        p["aria-labelledby"] ?? (p.title && !p.ariaLabel && !p["aria-label"] ? titleId : undefined)
      }
      onCancel={(event) => {
        if (disposed || event.target !== dialog) return;
        event.preventDefault();
        p.onClose();
      }}
      onClose={(event) => {
        if (disposed || event.target !== dialog) return;
        if (p.open && !dialog.open) {
          p.onClose();
          if (!disposed && p.open && !dialog.open) dialog.showModal();
        }
      }}
      on:pointerdown={(event) => {
        pressedBackdrop = isBackdrop(event);
      }}
      on:click={(event) => {
        if (disposed) return;
        const startedOutside = pressedBackdrop;
        pressedBackdrop = false;
        if (startedOutside && p.closeOnBackdrop !== false && isBackdrop(event)) p.onClose();
      }}
    >
      <Show when={p.title}>{(title) => <h2 id={titleId}>{title()}</h2>}</Show>
      {p.children}
    </dialog>
  );
}
