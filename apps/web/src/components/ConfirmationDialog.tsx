import { X } from "lucide";
import { type JSX, onMount } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";
import { Button, Dialog } from "./ui/index.js";

export function ConfirmationDialog(props: {
  title: string;
  children: JSX.Element;
  onOpen?: () => void;
  sheetOnMobile?: boolean;
  onClose: () => void;
}) {
  let dialog!: HTMLDialogElement;
  onMount(() =>
    queueMicrotask(() => {
      if (dialog.open) props.onOpen?.();
    }),
  );
  return (
    <Dialog
      ref={dialog}
      open
      sheetOnMobile={props.sheetOnMobile ?? false}
      closeOnBackdrop={false}
      onClose={props.onClose}
      title={<span class="block pr-10 wrap-anywhere">{props.title}</span>}
      class="ap-confirm-dialog ap-scroll space-y-4 wrap-anywhere"
    >
      <Button
        type="button"
        size="icon"
        variant="ghost"
        class="absolute right-3 top-3"
        aria-label={tr("Close dialog")}
        onClick={props.onClose}
      >
        <Icon name={X} size={17} />
      </Button>

      {props.children}
    </Dialog>
  );
}

export function ConfirmAction(props: {
  title: string;
  description: string;
  action: string;
  disabled: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ConfirmationDialog title={props.title} onClose={props.onClose}>
      <p>{props.description}</p>
      <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
        <Button type="button" onClick={props.onClose}>
          {tr("Cancel")}
        </Button>
        <Button
          type="button"
          variant="danger"
          data-confirm-action="true"
          disabled={props.disabled}
          onClick={() => {
            if (!props.disabled) {
              props.onConfirm();
              props.onClose();
            }
          }}
        >
          {props.action}
        </Button>
      </footer>
    </ConfirmationDialog>
  );
}
