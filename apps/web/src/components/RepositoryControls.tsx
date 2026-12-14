import type { ClientCommandPayload, ProjectRepository, Thread } from "@anyprojects/contracts";
import { createSignal, For, Show } from "solid-js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";

export type RepositoryAction =
  | Omit<Extract<ClientCommandPayload, { type: "AttachRepository" }>, "projectId">
  | { type: "SetPrimaryRepository" | "DetachRepository"; repoId: string };

export type ChangeRepository = (action: RepositoryAction, settle: (error?: string) => void) => void;

export function repositoryName(repo: ProjectRepository, all: readonly ProjectRepository[]) {
  const name = repo.rootPath.split("/").at(-1) || repo.rootPath;
  return all.some((r) => r.id !== repo.id && r.rootPath.endsWith(`/${name}`))
    ? repo.rootPath
    : name;
}

export function threadTarget(thread: Thread, repos: readonly ProjectRepository[]) {
  if (thread.repoId === null) return "Workspace";
  const repo =
    thread.repoId === undefined
      ? repos.find((r) => r.isPrimary)
      : repos.find((r) => r.id === thread.repoId);
  return repo
    ? repositoryName(repo, repos)
    : thread.repoId
      ? "Disconnected repository"
      : "Workspace";
}

export function RepositorySelect(props: {
  repositories: readonly ProjectRepository[];
  value: string | null | undefined;
  onChange: (id: string | null) => void;
  gitOnly?: boolean;
  disabled?: boolean;
  label: string;
}) {
  const selected = () =>
    props.value === undefined ? props.repositories.find((r) => r.isPrimary)?.id : props.value;
  return (
    <label class="flex min-w-0 flex-col gap-1 text-xs text-zinc-400">
      {props.label}
      <select
        class="w-full min-w-0 rounded-md border border-zinc-700/80 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200"
        aria-label={props.label}
        disabled={props.disabled}
        onChange={(ev) => props.onChange(ev.currentTarget.value || null)}
      >
        <For each={props.repositories}>
          {(repo) => (
            <option value={repo.id} selected={selected() === repo.id} title={repo.rootPath}>
              {repositoryName(repo, props.repositories)}
              {repo.isPrimary ? " · Primary" : ""}
            </option>
          )}
        </For>
        <Show when={!props.gitOnly}>
          <option value="" selected={!selected()}>
            Workspace · No Git
          </option>
        </Show>
        <Show when={selected() && !props.repositories.some((r) => r.id === selected())}>
          <option disabled selected>
            Disconnected repository
          </option>
        </Show>
      </select>
    </label>
  );
}

export function RepositorySettings(props: {
  projectId: string;
  repositories: readonly ProjectRepository[];
  editable: boolean;
  onChange: ChangeRepository;
}) {
  const [path, setPath] = createSignal("");
  const [branch, setBranch] = createSignal("main");
  const [adding, setAdding] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [disconnectId, setDisconnectId] = createSignal<string>();
  const disabled = () => !props.editable || pending();
  const change = (action: RepositoryAction) => {
    if (disabled()) return;
    setError(undefined);
    setPending(true);
    props.onChange(action, (message) => {
      setPending(false);
      setError(message);
      if (!message && action.type === "AttachRepository") {
        setPath("");
        setBranch("main");
        setAdding(false);
      }
    });
  };
  return (
    <section
      data-project-id={props.projectId}
      aria-label="Repositories"
      class="space-y-3 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
    >
      <div class="flex items-center justify-between gap-2">
        <h3 class="text-sm font-semibold">Repositories</h3>
        <Show when={!adding()}>
          <button
            class="ap-small"
            type="button"
            disabled={disabled()}
            onClick={() => setAdding(true)}
          >
            Connect repository
          </button>
        </Show>
      </div>
      <p class="text-xs leading-relaxed text-zinc-400">
        {props.repositories.length
          ? "Main chat and new Workers use the primary repository by default. Existing Workers keep their target."
          : "This project uses a private workspace. Connect a local repository to use Git and compare changes."}
      </p>
      <For each={props.repositories}>
        {(repo) => (
          <div
            data-repository-id={repo.id}
            data-repository-primary={String(repo.isPrimary)}
            class="space-y-1.5 border-t border-zinc-800 pt-2"
          >
            <div class="flex items-center gap-2">
              <strong class="truncate text-sm" title={repo.rootPath}>
                {repositoryName(repo, props.repositories)}
              </strong>
              <Show when={repo.isPrimary}>
                <span class="text-xs text-sky-300">Primary</span>
              </Show>
            </div>
            <p class="break-all font-mono text-[11px] text-zinc-400">
              {repo.rootPath} · {repo.defaultBaseBranch}
            </p>
            <div class="flex flex-wrap gap-3 text-xs">
              <Show when={!repo.isPrimary}>
                <button
                  type="button"
                  class="text-sky-300 hover:underline"
                  disabled={disabled()}
                  onClick={() => change({ type: "SetPrimaryRepository", repoId: repo.id })}
                >
                  Make primary
                </button>
              </Show>
              <button
                type="button"
                class="text-zinc-400 hover:text-rose-300"
                disabled={disabled()}
                onClick={() => setDisconnectId(repo.id)}
              >
                Disconnect
              </button>
            </div>
          </div>
        )}
      </For>
      <Show when={adding()}>
        <form
          class="space-y-2 border-t border-zinc-800 pt-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (path().trim())
              change({
                type: "AttachRepository",
                rootPath: path().trimStart(),
                defaultBaseBranch: branch().trim() || "main",
              });
          }}
        >
          <label class="block text-xs text-zinc-300">
            Local repository path
            <input
              required
              disabled={disabled()}
              class="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-950 p-2"
              value={path()}
              spellcheck={false}
              placeholder="/path/to/repository"
              onInput={(ev) => setPath(ev.currentTarget.value)}
            />
          </label>
          <label class="block text-xs text-zinc-300">
            Base branch
            <input
              disabled={disabled()}
              class="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-950 p-2"
              value={branch()}
              placeholder="main"
              onInput={(ev) => setBranch(ev.currentTarget.value)}
            />
          </label>
          <div class="flex justify-end gap-2">
            <button
              type="button"
              class="ap-small"
              disabled={pending()}
              onClick={() => {
                setAdding(false);
                setError(undefined);
              }}
            >
              Cancel
            </button>
            <button type="submit" class="ap-primary" disabled={disabled() || !path().trim()}>
              Connect
            </button>
          </div>
        </form>
      </Show>
      <Show when={error()}>
        {(message) => (
          <p role="alert" class="text-xs text-rose-300">
            {message()}
          </p>
        )}
      </Show>
      <Show when={props.repositories.find((r) => r.id === disconnectId())}>
        {(repo) => (
          <ConfirmationDialog
            title="Disconnect repository?"
            onClose={() => setDisconnectId(undefined)}
          >
            <p class="break-all">{repo().rootPath}</p>
            <p>
              Files and history stay on disk.{" "}
              {repo().checkoutIdentity
                ? "Workers can resume when you reconnect the same checkout at the same path."
                : "This older connection has no checkout identity. Its Workers cannot resume after you disconnect it."}
            </p>
            <footer>
              <button
                type="button"
                class="ap-compare-button"
                onClick={() => setDisconnectId(undefined)}
              >
                Cancel
              </button>
              <button
                type="button"
                class="ap-primary"
                disabled={disabled()}
                onClick={() => {
                  change({ type: "DetachRepository", repoId: repo().id });
                  setDisconnectId(undefined);
                }}
              >
                Disconnect repository
              </button>
            </footer>
          </ConfirmationDialog>
        )}
      </Show>
    </section>
  );
}
