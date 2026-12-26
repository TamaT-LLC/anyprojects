import { CHAT_SCOPE, type ChatDestination, type Project } from "@anyprojects/contracts";
import { Check, Folder, FolderPlus, MessageSquare } from "lucide";
import { createMemo, createSignal, For, Show } from "solid-js";
import { ulid } from "ulid";
import { t as tr } from "../i18n/index.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import type { MovableChat } from "./chat-move.js";
import { Icon } from "./Icon.js";
import { Button, FieldLabel, Input, Notice } from "./ui/index.js";

export { chatDraftKey, chatMoveBlockedReason, type MovableChat } from "./chat-move.js";

export function MoveChatDialog(props: {
  readonly source: MovableChat;
  readonly projects: readonly Project[];
  readonly busy: boolean;
  readonly connected: boolean;
  readonly error: string | undefined;
  readonly onClose: () => void;
  readonly onMove: (target: ChatDestination) => void;
}) {
  const standalone = props.source.projectId === CHAT_SCOPE;
  const targets = createMemo(() => props.projects.filter((p) => p.id !== props.source.projectId));
  const [selected, setSelected] = createSignal<string | null>(targets()[0]?.id ?? null);
  const [name, setName] = createSignal(props.source.title);
  const disabled = () => !props.connected || props.busy || (selected() === null && !name().trim());
  const submit = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (disabled()) return;
    const projectId = selected();
    props.onMove(
      projectId === null
        ? {
            kind: "new",
            projectId: ulid(),
            primaryThreadId: ulid(),
            name: name().trim(),
          }
        : projectId === CHAT_SCOPE
          ? { kind: "unfiled" }
          : { kind: "project", projectId },
    );
  };
  return (
    <ConfirmationDialog
      sheetOnMobile
      title={standalone ? tr("Add to project") : tr("Move chat")}
      onClose={props.onClose}
    >
      <form class="ap-move-chat space-y-3" onSubmit={submit}>
        <p class="truncate" title={props.source.title}>
          {props.source.title}
        </p>
        <div class="ap-destinations ap-scroll">
          <Button
            class="justify-start text-left"
            type="button"
            aria-pressed={selected() === null}
            onClick={() => setSelected(null)}
          >
            <Icon name={FolderPlus} size={16} />
            {tr("New project")}
            <Show when={selected() === null}>
              <Icon name={Check} size={16} class="ml-auto" />
            </Show>
          </Button>
          <For each={targets()}>
            {(p) => (
              <Button
                class="justify-start text-left"
                type="button"
                aria-pressed={selected() === p.id}
                title={p.name}
                onClick={() => setSelected(p.id)}
              >
                <Icon name={Folder} size={16} />
                <span class="truncate">{p.name}</span>
                <Show when={selected() === p.id}>
                  <Icon name={Check} size={16} class="ml-auto" />
                </Show>
              </Button>
            )}
          </For>
          <Show when={!standalone}>
            <Button
              class="justify-start text-left"
              type="button"
              aria-pressed={selected() === CHAT_SCOPE}
              onClick={() => setSelected(CHAT_SCOPE)}
            >
              <Icon name={MessageSquare} size={16} />
              {tr("Remove from project")}
              <Show when={selected() === CHAT_SCOPE}>
                <Icon name={Check} size={16} class="ml-auto" />
              </Show>
            </Button>
          </Show>
        </div>
        <Show when={selected() === null}>
          <FieldLabel>
            {tr("Project name")}
            <Input
              class="w-full"
              required
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          </FieldLabel>
        </Show>
        <p>
          {standalone
            ? tr(
                "Your chat keeps its history and files. New messages can use the project’s shared context.",
              )
            : tr(
                "Your history and files stay here. The assistant starts a fresh session without the previous project’s messages.",
              )}
        </p>
        <Show when={props.error}>
          <Notice tone="danger">{props.error}</Notice>
        </Show>
        <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
          <Button type="button" disabled={props.busy} onClick={props.onClose}>
            {tr("Cancel")}
          </Button>
          <Button variant="primary" type="submit" disabled={disabled()}>
            {props.busy
              ? tr("Moving…")
              : selected() === null
                ? tr("Create & move")
                : selected() === CHAT_SCOPE
                  ? tr("Remove")
                  : standalone
                    ? tr("Add chat")
                    : tr("Move chat")}
          </Button>
        </footer>
      </form>
    </ConfirmationDialog>
  );
}
