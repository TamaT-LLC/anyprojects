import { X } from "lucide";
import { createUniqueId, type JSX, onCleanup, onMount } from "solid-js";
import { t as tr } from "../i18n/index.js";
import "../confirm-dialog.css";
import { Icon } from "./Icon.js";

export function ConfirmationDialog(props: {
  title: string;
  children: JSX.Element;
  onOpen?: () => void;
  onClose: () => void;
}) {
  let dialog!: HTMLDialogElement;
  const titleId = createUniqueId();
  onMount(() => {
    dialog.showModal();
    props.onOpen?.();
    onCleanup(() => dialog.close());
  });
  return (
    <dialog
      class="ap-confirm-dialog ap-scroll"
      aria-labelledby={titleId}
      ref={dialog}
      onCancel={(ev) => {
        ev.preventDefault();
        props.onClose();
      }}
    >
      <header>
        <h2 id={titleId}>{props.title}</h2>
        <button
          type="button"
          class="ap-icon"
          aria-label={tr("Close dialog")}
          onClick={props.onClose}
        >
          <Icon name={X} size={17} />
        </button>
      </header>
      {props.children}
    </dialog>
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
      <footer>
        <button type="button" class="ap-compare-button" onClick={props.onClose}>
          {tr("Cancel")}
        </button>
        <button
          type="button"
          class="ap-danger"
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
        </button>
      </footer>
    </ConfirmationDialog>
  );
}
