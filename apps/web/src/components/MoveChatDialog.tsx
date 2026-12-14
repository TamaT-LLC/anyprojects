import {
  CHAT_SCOPE,
  type ChatDestination,
  type Project,
  type ThreadStatus,
} from "@anyprojects/contracts";
import { Check, Folder, FolderPlus, MessageSquare } from "lucide";
import { createSignal, For, Show } from "solid-js";
import { ulid } from "ulid";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { Icon } from "./Icon.js";

export function chatMoveBlockedReason(status: ThreadStatus | undefined) {
  if (status === "running" || status === "queued")
    return "Wait for this chat to finish before moving it.";
  if (status === "awaiting_permission") return "Resolve pending requests before moving this chat.";
  return undefined;
}

export interface MovableChat {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly revision?: number;
}

export function chatDraftKey(projectId: string) {
  return `@draft/${projectId}`;
}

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
  const targets = () => props.projects.filter((p) => p.id !== props.source.projectId);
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
    <ConfirmationDialog title={standalone ? "Add to project" : "Move chat"} onClose={props.onClose}>
      <form class="ap-move-chat" onSubmit={submit}>
        <p class="truncate font-medium text-zinc-200" title={props.source.title}>
          {props.source.title}
        </p>
        <div class="ap-destinations ap-scroll">
          <button
            type="button"
            aria-pressed={selected() === null}
            onClick={() => setSelected(null)}
          >
            <Icon name={FolderPlus} size={16} />
            New project
            <Show when={selected() === null}>
              <Icon name={Check} size={16} class="ml-auto" />
            </Show>
          </button>
          <For each={targets()}>
            {(p) => (
              <button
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
              </button>
            )}
          </For>
          <Show when={!standalone}>
            <button
              type="button"
              aria-pressed={selected() === CHAT_SCOPE}
              onClick={() => setSelected(CHAT_SCOPE)}
            >
              <Icon name={MessageSquare} size={16} />
              Remove from project
              <Show when={selected() === CHAT_SCOPE}>
                <Icon name={Check} size={16} class="ml-auto" />
              </Show>
            </button>
          </Show>
        </div>
        <Show when={selected() === null}>
          <label>
            Project name
            <input
              class="ap-input"
              required
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
            />
          </label>
        </Show>
        <p class="text-xs leading-relaxed text-zinc-400">
          {standalone
            ? "Your chat keeps its history and files. New messages can use the project’s shared context."
            : "Your history and files stay here. The assistant starts a fresh session without the previous project’s messages."}
        </p>
        <Show when={props.error}>
          <p role="alert" class="text-sm text-rose-300">
            {props.error}
          </p>
        </Show>
        <footer>
          <button
            class="ap-compare-button"
            type="button"
            disabled={props.busy}
            onClick={props.onClose}
          >
            Cancel
          </button>
          <button class="ap-primary" type="submit" disabled={disabled()}>
            {props.busy
              ? "Moving…"
              : selected() === null
                ? "Create & move"
                : selected() === CHAT_SCOPE
                  ? "Remove"
                  : standalone
                    ? "Add chat"
                    : "Move chat"}
          </button>
        </footer>
      </form>
    </ConfirmationDialog>
  );
}
