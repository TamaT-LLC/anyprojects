import { CHAT_SCOPE } from "@anyprojects/contracts";
import { Archive, FolderInput, Pencil, Trash2 } from "lucide";
import { onCleanup, onMount, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";

export function LibraryMenu(props: {
  anchor: HTMLButtonElement;
  name: string;
  projectId: string;
  chat: boolean;
  blocked: boolean;
  disabled: boolean;
  error: string | undefined;
  onSelect: (action: "rename" | "move" | "archive" | "trash") => void;
  onClose: () => void;
}) {
  let dialog!: HTMLDialogElement;
  const position = () => {
    const rect = props.anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = dialog;
    const top =
      rect.bottom + 5 + height <= window.innerHeight - 8 ? rect.bottom + 5 : rect.top - height - 5;
    dialog.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    dialog.style.top = `${Math.max(8, top)}px`;
  };
  onMount(() => {
    dialog.showModal();
    position();
    const observer = new ResizeObserver(position);
    observer.observe(dialog);
    window.addEventListener("resize", position);
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      dialog.close();
    });
  });

  const navigate = (event: KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button:enabled"));
    if (!buttons.length) return;
    event.preventDefault();
    const active = document.activeElement;
    const index = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <dialog
      ref={dialog}
      class="ap-library-menu ap-scroll"
      aria-label={tr("Actions for {p0}", { p0: props.name })}
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
      onKeyDown={navigate}
      onPointerDown={(event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        ) {
          event.preventDefault();
          props.onClose();
        }
      }}
    >
      <div role="menu" aria-label={props.chat ? tr("Chat actions") : tr("Project actions")}>
        <button
          type="button"
          role="menuitem"
          disabled={props.disabled}
          onClick={() => props.onSelect("rename")}
        >
          <Icon name={Pencil} size={15} />
          {tr("Rename")}
        </button>
        <Show when={props.chat}>
          <button
            type="button"
            role="menuitem"
            disabled={props.disabled || props.blocked}
            onClick={() => props.onSelect("move")}
          >
            <Icon name={FolderInput} size={15} />
            {props.projectId === CHAT_SCOPE ? tr("Add to project") : tr("Move chat")}
          </button>
        </Show>
        <button
          type="button"
          role="menuitem"
          disabled={props.disabled || props.blocked}
          onClick={() => props.onSelect("archive")}
        >
          <Icon name={Archive} size={15} />
          {tr("Archive")}
        </button>
        <button
          type="button"
          role="menuitem"
          class="ap-library-delete"
          disabled={props.disabled || props.blocked}
          onClick={() => props.onSelect("trash")}
        >
          <Icon name={Trash2} size={15} />
          {tr("Move to trash")}
        </button>
      </div>
      <Show when={props.blocked}>
        <p>{tr("Finish running work and resolve pending requests first.")}</p>
      </Show>
      <Show when={props.error}>
        <p role="alert">{props.error}</p>
      </Show>
    </dialog>
  );
}
