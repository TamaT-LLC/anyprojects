import { CHAT_SCOPE } from "@anyprojects/contracts";
import { Archive, FolderInput, Pencil, Trash2 } from "lucide";
import { type JSX, onCleanup, onMount, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";
import { Button, Dialog, Notice } from "./ui/index.js";

export function LibraryMenu(props: {
  children?: JSX.Element;
  group?: boolean;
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
    if (window.matchMedia("(width < 640px)").matches) {
      dialog.style.removeProperty("left");
      dialog.style.removeProperty("top");
      return;
    }
    const rect = props.anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = dialog;
    const top =
      rect.bottom + 5 + height <= window.innerHeight - 8 ? rect.bottom + 5 : rect.top - height - 5;
    dialog.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    dialog.style.top = `${Math.max(8, top)}px`;
  };
  onMount(() => {
    position();
    const observer = new ResizeObserver(position);
    observer.observe(dialog);
    window.addEventListener("resize", position);
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", position);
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
    <Dialog
      open
      size="sm"
      sheetOnMobile
      onClose={props.onClose}
      ref={dialog}
      data-library-menu="true"
      class="ap-scroll sm:inset-auto sm:m-0 sm:max-w-56 sm:p-2"
      aria-label={tr("Actions for {p0}", { p0: props.name })}
      onKeyDown={navigate}
    >
      <div
        class="grid gap-1"
        role="menu"
        aria-label={
          props.group
            ? tr("Group actions")
            : props.chat
              ? tr("Chat actions")
              : tr("Project actions")
        }
      >
        <Button
          type="button"
          role="menuitem"
          class="w-full justify-start"
          variant="ghost"
          disabled={props.disabled}
          onClick={() => props.onSelect("rename")}
        >
          <Icon name={Pencil} size={15} />
          {tr("Rename")}
        </Button>
        {props.children}
        <Show when={props.chat}>
          <Button
            type="button"
            role="menuitem"
            class="w-full justify-start"
            variant="ghost"
            disabled={props.disabled || props.blocked}
            onClick={() => props.onSelect("move")}
          >
            <Icon name={FolderInput} size={15} />
            {props.projectId === CHAT_SCOPE ? tr("Add to project") : tr("Move chat")}
          </Button>
        </Show>
        <Button
          type="button"
          role="menuitem"
          class="w-full justify-start"
          variant="ghost"
          disabled={props.disabled || props.blocked}
          onClick={() => props.onSelect("archive")}
        >
          <Icon name={Archive} size={15} />
          {tr("Archive")}
        </Button>
        <Button
          type="button"
          role="menuitem"
          class="ap-library-delete w-full justify-start"
          variant="danger"
          disabled={props.disabled || props.blocked}
          onClick={() => props.onSelect("trash")}
        >
          <Icon name={Trash2} size={15} />
          {tr("Move to trash")}
        </Button>
      </div>
      <Show when={props.blocked}>
        <p>{tr("Finish running work and resolve pending requests first.")}</p>
      </Show>
      <Show when={props.error}>
        <Notice tone="danger">{props.error}</Notice>
      </Show>
    </Dialog>
  );
}
