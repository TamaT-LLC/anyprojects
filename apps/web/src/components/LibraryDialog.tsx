import {
  CHAT_SCOPE,
  LIBRARY_NAME_MAX_LENGTH,
  type LibraryAction,
  type LibraryItem,
  type LibraryTarget,
  type ManageLibraryItemCommand,
  type Project,
  TRASH_RETENTION_MS,
  type TrashArchivedWorkersCommand,
  type TrashPastArenasCommand,
} from "@anyprojects/contracts";
import { Archive, Blocks, Folder, GitCompare, MessageSquare, Trash2 } from "lucide";
import { createMemo, createSignal, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import type { MovableChat } from "./chat-move.js";
import { Icon } from "./Icon.js";
import { LibraryMenu } from "./LibraryMenu.js";
import { Button, FieldLabel, Input, Notice } from "./ui/index.js";

interface Selection {
  readonly projectId: string;
  readonly name: string;
  readonly target: LibraryTarget;
  readonly version: number;
}

export type LibraryView =
  | { kind: "list"; status: "archived" | "trashed" }
  | {
      kind: "menu";
      item: Selection;
      anchor: HTMLButtonElement;
      chat?: MovableChat;
      blocked: () => boolean;
    };

type Page = LibraryView | { kind: "delete" | "rename" | "trash"; item: Selection };
export type ManageLibrary = (
  command: ManageLibraryItemCommand | TrashArchivedWorkersCommand | TrashPastArenasCommand,
  settle: (error?: string) => void,
) => void;

const LIBRARY_DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
});

const formatDate = (timestamp: number) => LIBRARY_DATE_FORMATTER.format(timestamp);

function selection(item: LibraryItem): Selection {
  return {
    name: item.name,
    projectId: item.projectId,
    target: { ...item.target },
    version: item.library.version,
  };
}

export function LibraryDialog(props: {
  initial: LibraryView;
  items: readonly LibraryItem[];
  projects: readonly Project[];
  connected: boolean;
  onManage: ManageLibrary;
  onMove: (source: MovableChat) => void;
  onClose: () => void;
}) {
  const [page, setPage] = createSignal<Page>(props.initial);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const disabled = () => busy() || !props.connected;
  const message = () => (props.connected ? error() : tr("Reconnect to manage chats and projects."));
  const go = (next: Page) => {
    setError(undefined);
    setPage(next);
  };
  const back = () => {
    if (busy()) return;
    if (props.initial.kind === "list" && (page().kind === "trash" || page().kind === "delete"))
      go(props.initial);
    else props.onClose();
  };
  const submit = (item: Selection, action: LibraryAction) => {
    if (disabled()) return;
    setBusy(true);
    setError(undefined);
    props.onManage(
      {
        type: "ManageLibraryItem",
        target: item.target,
        projectId: item.projectId,
        expectedVersion: item.version,
        action,
      },
      (failure) => {
        setBusy(false);
        if (failure) setError(failure);
        else if (page().kind !== "list") back();
      },
    );
  };
  const notice = () => (
    <Show when={message()}>
      <Notice tone="danger">{message()}</Notice>
    </Show>
  );

  return (
    <Show when={page()} keyed>
      {(view) => {
        if (view.kind === "menu") {
          return (
            <LibraryMenu
              anchor={view.anchor}
              name={view.item.name}
              projectId={view.item.projectId}
              chat={!!view.chat}
              blocked={view.blocked()}
              disabled={disabled()}
              error={message()}
              onClose={back}
              onSelect={(kind) => {
                if (kind === "move") {
                  if (view.chat) {
                    props.onClose();
                    props.onMove(view.chat);
                  }
                } else if (kind === "archive") submit(view.item, { kind });
                else go({ kind, item: view.item });
              }}
            />
          );
        }
        if (view.kind === "list") {
          const trash = view.status === "trashed";
          const entries = createMemo(() =>
            props.items.filter((entry) => entry.library.status === view.status),
          );
          const projectNameById = createMemo(() => {
            const map = new Map<string, string>();
            for (const p of props.projects) {
              map.set(p.id, p.name);
            }
            return map;
          });
          const context = (entry: LibraryItem) => {
            if (entry.target.kind === "project") return tr("Project");
            if (entry.projectId === CHAT_SCOPE) return tr("Chat");
            if (entry.target.kind === "arena")
              return tr("{p0} · Comparison", {
                p0: projectNameById().get(entry.projectId) ?? tr("Project"),
              });
            if (entry.target.kind === "worker")
              return tr("{p0} · Worker", {
                p0: projectNameById().get(entry.projectId) ?? tr("Project"),
              });
            return projectNameById().get(entry.projectId) ?? tr("Chat");
          };
          return (
            <ConfirmationDialog title={trash ? tr("Trash") : tr("Archive")} onClose={back}>
              <Show when={trash}>
                <p>
                  {tr("Items can be restored for 30 days. Repositories and files stay on disk.")}
                </p>
              </Show>
              {notice()}
              <ul class="ap-library-list" aria-busy={busy()}>
                <For
                  each={entries()}
                  fallback={
                    <li class="grid place-items-center gap-3 py-6 text-center">
                      <Icon name={trash ? Trash2 : Archive} size={24} />
                      {trash ? tr("Trash is empty") : tr("No archived chats or projects")}
                    </li>
                  }
                >
                  {(entry) => (
                    <li class="flex items-center gap-2 py-3">
                      <Icon
                        name={
                          entry.target.kind === "project"
                            ? Folder
                            : entry.target.kind === "worker"
                              ? Blocks
                              : entry.target.kind === "arena"
                                ? GitCompare
                                : MessageSquare
                        }
                        size={17}
                      />
                      <div class="min-w-0 flex-1">
                        <div class="truncate" title={entry.name}>
                          {entry.name}
                        </div>
                        <small class="block mt-1">
                          <span class="block truncate" title={context(entry)}>
                            {context(entry)}
                          </span>
                          <span>
                            ·{" "}
                            {trash
                              ? tr("Until {p0}", {
                                  p0: formatDate(entry.library.changedAt + TRASH_RETENTION_MS),
                                })
                              : formatDate(entry.library.changedAt)}
                          </span>
                        </small>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        data-library-action="restore"
                        aria-label={tr("Restore {p0}", { p0: entry.name })}
                        disabled={disabled()}
                        onClick={() => submit(selection(entry), { kind: "restore" })}
                      >
                        {tr("Restore")}
                      </Button>
                      <Show when={trash}>
                        <Button
                          type="button"
                          variant="danger"
                          size="icon"
                          data-library-action="delete"
                          title={tr("Delete permanently")}
                          aria-label={tr("Delete {p0} permanently", { p0: entry.name })}
                          disabled={disabled()}
                          onClick={() => go({ kind: "delete", item: selection(entry) })}
                        >
                          <Icon name={Trash2} size={15} />
                        </Button>
                      </Show>
                      <Show when={!trash}>
                        <Button
                          type="button"
                          variant="danger"
                          size="icon"
                          title={tr("Move to trash")}
                          aria-label={tr("Move {p0} to trash", { p0: entry.name })}
                          disabled={disabled()}
                          onClick={() => go({ kind: "trash", item: selection(entry) })}
                        >
                          <Icon name={Trash2} size={15} />
                        </Button>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </ConfirmationDialog>
          );
        }

        const { item } = view;
        const project = item.target.kind === "project";
        if (view.kind === "delete")
          return (
            <ConfirmationDialog title={tr("Delete permanently")} onClose={back}>
              <p>{tr("Delete “{p0}” permanently? This cannot be undone.", { p0: item.name })}</p>
              {notice()}
              <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
                <Button type="button" disabled={busy()} onClick={back}>
                  {tr("Cancel")}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  disabled={disabled()}
                  data-library-action="confirm-delete"
                  onClick={() => submit(item, { kind: "delete" })}
                >
                  {tr("Delete permanently")}
                </Button>
              </footer>
            </ConfirmationDialog>
          );
        if (view.kind === "rename") {
          let input!: HTMLInputElement;
          const [name, setName] = createSignal(item.name);
          const invalid = () =>
            disabled() ||
            !name().trim() ||
            item.name === name().trim() ||
            name().trim().length > LIBRARY_NAME_MAX_LENGTH;
          return (
            <ConfirmationDialog
              title={project ? tr("Rename project") : tr("Rename chat")}
              onClose={back}
              onOpen={() => {
                input.focus();
                input.select();
              }}
            >
              <form
                class="ap-library-edit"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!invalid()) submit(item, { kind: "rename", name: name().trim() });
                }}
              >
                <FieldLabel>
                  {project ? tr("Project name") : tr("Chat name")}
                  <Input
                    type="text"
                    ref={input}
                    required
                    maxlength={LIBRARY_NAME_MAX_LENGTH}
                    value={name()}
                    disabled={busy()}
                    onInput={(event) => setName(event.currentTarget.value)}
                  />
                </FieldLabel>
                {notice()}
                <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
                  <Button type="button" disabled={busy()} onClick={back}>
                    {tr("Cancel")}
                  </Button>
                  <Button type="submit" variant="primary" disabled={invalid()}>
                    {busy() ? tr("Saving…") : tr("Save")}
                  </Button>
                </footer>
              </form>
            </ConfirmationDialog>
          );
        }
        const [chats, setChats] = createSignal<"keep" | "trash">("keep");
        return (
          <ConfirmationDialog
            title={project ? tr("Move project to trash?") : tr("Move chat to trash?")}
            onClose={back}
          >
            <p class="ap-library-explainer wrap-anywhere">
              {tr("You can restore")} <strong>{item.name}</strong> {tr("for 30 days.")}{" "}
              {project
                ? tr("Git repositories, worktrees and local files stay on disk.")
                : tr("Your local files stay on disk.")}
            </p>
            <Show when={project}>
              <fieldset class="grid min-w-0 gap-3" disabled={busy()}>
                <legend class="mb-2">{tr("Chats in this project")}</legend>
                <FieldLabel class="flex items-start gap-3 cursor-pointer">
                  <input
                    class="mt-1 shrink-0"
                    type="radio"
                    name="chats"
                    checked={chats() === "keep"}
                    onChange={() => setChats("keep")}
                  />
                  <span>
                    {tr("Keep chats")}
                    <small class="block mt-1">
                      {tr(
                        "Move chats out of this project. They’ll stay separate if you restore it.",
                      )}
                    </small>
                  </span>
                </FieldLabel>
                <FieldLabel class="flex items-start gap-3 cursor-pointer">
                  <input
                    class="mt-1 shrink-0"
                    type="radio"
                    name="chats"
                    checked={chats() === "trash"}
                    onChange={() => setChats("trash")}
                  />
                  <span>
                    {tr("Move chats to trash too")}
                    <small class="block mt-1">
                      {tr("Restore the project to bring its chats back with it.")}
                    </small>
                  </span>
                </FieldLabel>
              </fieldset>
            </Show>
            {notice()}
            <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
              <Button type="button" disabled={busy()} onClick={back}>
                {tr("Cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={disabled()}
                onClick={() =>
                  submit(item, project ? { kind: "trash", chats: chats() } : { kind: "trash" })
                }
              >
                {busy() ? tr("Moving…") : tr("Move to trash")}
              </Button>
            </footer>
          </ConfirmationDialog>
        );
      }}
    </Show>
  );
}
