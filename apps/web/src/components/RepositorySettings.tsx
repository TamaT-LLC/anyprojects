import type { ProjectRepository, RepositoryDirectory } from "@anyprojects/contracts";
import { FolderOpen } from "lucide";
import { batch, createSignal, For, onCleanup, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { folderLabel, parentDirOf } from "../path-utils.js";
import type {
  PickRepositoryDirectoriesOptions,
  PickRepositoryDirectoriesResult,
} from "../ws-client.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { Icon } from "./Icon.js";
import {
  type ChangeRepository,
  type RepositoryAction,
  repositoryName,
} from "./RepositoryControls.js";

export function RepositorySettings(props: {
  projectId: string;
  repositories: readonly ProjectRepository[];
  editable: boolean;
  onChange: ChangeRepository;
  pickDirectory?: (
    options?: PickRepositoryDirectoriesOptions,
  ) => Promise<PickRepositoryDirectoriesResult>;
  listDirectory?: (path: string) => Promise<RepositoryDirectory | null>;
}) {
  const [path, setPath] = createSignal("");
  const [isFolder, setIsFolder] = createSignal(false);

  const [branch, setBranch] = createSignal("main");
  const [adding, setAdding] = createSignal(false);
  const [pending, setPending] = createSignal(false);
  const [pickingFolder, setPickingFolder] = createSignal(false);
  const [browsing, setBrowsing] = createSignal(false);
  const [loadingDirectory, setLoadingDirectory] = createSignal(false);
  const [browseFailed, setBrowseFailed] = createSignal(false);
  const [directory, setDirectory] = createSignal<RepositoryDirectory | null>(null);
  const [error, setError] = createSignal<string>();
  const [disconnectId, setDisconnectId] = createSignal<string>();
  let mounted = true;
  let browseRequest = 0;
  onCleanup(() => {
    mounted = false;
    browseRequest++;
  });
  const disabled = () => !props.editable || pending() || pickingFolder();
  const closeBrowser = () => {
    browseRequest++;
    batch(() => {
      setBrowsing(false);
      setLoadingDirectory(false);
      setBrowseFailed(false);
      setDirectory(null);
    });
  };
  const browseDirectory = async (target: string) => {
    if (!props.listDirectory) return;
    const id = ++browseRequest;
    batch(() => {
      setError(undefined);
      setBrowsing(true);
      setLoadingDirectory(true);
      setBrowseFailed(false);
      setDirectory(null);
    });
    const result = await props.listDirectory(target);
    if (!mounted || id !== browseRequest) return;
    batch(() => {
      setLoadingDirectory(false);
      setDirectory(result);
      setBrowseFailed(!result);
    });
  };
  const handleChooseFolder = async () => {
    if ((!props.pickDirectory && !props.listDirectory) || disabled()) return;
    setError(undefined);
    const defaultPath = path().trim() || parentDirOf(props.repositories[0]?.rootPath) || undefined;
    if (!props.pickDirectory) {
      void browseDirectory(defaultPath ?? "");
      return;
    }
    setPickingFolder(true);
    let result: PickRepositoryDirectoriesResult;
    try {
      result = await props.pickDirectory({
        ...(defaultPath ? { defaultPath } : {}),
        multiple: false,
        title: tr("Select repository or folder"),
      });
    } catch {
      result = { supported: false, cancelled: true, paths: [] };
    }
    if (!mounted) return;
    setPickingFolder(false);
    if (!result.supported) {
      if (result.reason === "busy") {
        setError(tr("Another folder picker is already open."));
      } else if (props.listDirectory) {
        void browseDirectory(defaultPath ?? "");
      } else {
        setError(tr("Folder picker is unavailable in this environment. Enter the path manually."));
      }
      return;
    }
    if (!result.cancelled && result.paths[0]) {
      setPickingFolder(true);
      const dir = await props.listDirectory?.(result.paths[0]).catch(() => null);
      if (!mounted) return;
      setPickingFolder(false);
      if (dir === null) {
        setError(tr("Cannot open folder: {p0}", { p0: result.paths[0] }));
        return;
      }
      if (dir) setIsFolder(!dir.isRepository);
      setPath(dir?.path ?? result.paths[0]);
      closeBrowser();
    }
  };
  const change = (action: RepositoryAction) => {
    if (disabled()) return;
    setError(undefined);
    setPending(true);
    props.onChange(action, (message) => {
      setPending(false);
      setError(message);
      if (!message && action.type === "AttachRepository") {
        setPath("");
        setIsFolder(false);

        setBranch("main");
        setAdding(false);
        closeBrowser();
      }
    });
  };
  return (
    <section
      data-project-id={props.projectId}
      aria-label={tr("Repositories")}
      class="space-y-3 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
    >
      <div class="flex items-center justify-between gap-2">
        <h3 class="text-sm font-semibold">{tr("Repositories and local folders")}</h3>
        <Show when={!adding()}>
          <button
            class="ap-small"
            type="button"
            disabled={disabled()}
            onClick={() => setAdding(true)}
          >
            {tr("Connect repository")}
          </button>
        </Show>
      </div>
      <p class="text-xs leading-relaxed text-zinc-400">
        {props.repositories.length
          ? tr(
              "New Workers use the primary target by default. Workers edit local folders directly.",
            )
          : tr(
              "This project uses a private workspace. Connect a local repository to use Git and compare changes.",
            )}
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
                <span class="text-xs text-sky-300">{tr("Primary")}</span>
              </Show>
            </div>
            <p class="break-all font-mono text-[11px] text-zinc-400">
              {repo.rootPath} ·{" "}
              {repo.kind === "folder" ? tr("Local folder") : repo.defaultBaseBranch}
            </p>
            <div class="flex flex-wrap gap-3 text-xs">
              <Show when={repo.kind === "folder"}>
                <label class="flex w-full items-center gap-2 text-zinc-300">
                  <input
                    type="checkbox"
                    data-folder-shared-write={repo.id}
                    checked={repo.sharedWrite === true}
                    disabled={disabled()}
                    onChange={(e) => {
                      const sharedWrite = e.currentTarget.checked;
                      e.currentTarget.checked = repo.sharedWrite === true;
                      change({ type: "SetFolderSharedWrite", repoId: repo.id, sharedWrite });
                    }}
                  />
                  {tr("Allow Workers and Chats in this project to write to this folder")}
                </label>
              </Show>
              <Show when={!repo.isPrimary}>
                <button
                  type="button"
                  class="text-sky-300 hover:underline"
                  disabled={disabled()}
                  onClick={() => change({ type: "SetPrimaryRepository", repoId: repo.id })}
                >
                  {tr("Make primary")}
                </button>
              </Show>
              <button
                type="button"
                class="text-zinc-400 hover:text-rose-300"
                disabled={disabled()}
                onClick={() => setDisconnectId(repo.id)}
              >
                {tr("Disconnect")}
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

                defaultBaseBranch: isFolder() ? "" : branch().trim() || "main",
              });
          }}
        >
          <label class="block text-xs text-zinc-300">
            {tr("Local repository or folder path")}
            <div class="mt-1 flex items-center gap-2">
              <input
                required
                disabled={disabled()}
                class="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 p-2"
                value={path()}
                spellcheck={false}
                placeholder="/path/to/repository"
                onInput={(ev) => {
                  setIsFolder(false);
                  setPath(ev.currentTarget.value);
                }}
              />
              <Show when={props.pickDirectory || props.listDirectory}>
                <button
                  type="button"
                  class="ap-small inline-flex shrink-0 items-center gap-1.5"
                  disabled={disabled()}
                  onClick={() => void handleChooseFolder()}
                >
                  <Icon name={FolderOpen} size={14} />
                  <span>{pickingFolder() ? tr("Choosing…") : tr("Choose folder…")}</span>
                </button>
              </Show>
            </div>
          </label>
          <Show when={browsing()}>
            <div class="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2.5 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-zinc-200">{tr("Folder on daemon host")}</span>
                <button type="button" class="ap-small" onClick={closeBrowser}>
                  {tr("Close")}
                </button>
              </div>
              <Show when={loadingDirectory()}>
                <p role="status" class="text-zinc-400">
                  {tr("Loading folders…")}
                </p>
              </Show>
              <Show when={browseFailed()}>
                <p role="alert" class="text-rose-300">
                  {tr("Cannot list folders. Check the path or enter it manually.")}
                </p>
              </Show>
              <Show when={directory()}>
                {(dir) => (
                  <>
                    <div class="flex items-center justify-between gap-2">
                      <span
                        class="min-w-0 truncate font-mono text-[11px] text-zinc-200"
                        title={dir().path}
                      >
                        {folderLabel(dir().path)}
                      </span>
                      <span class="shrink-0 text-[11px] text-zinc-400">
                        {dir().isRepository ? tr("Git repository") : tr("Local folder")}
                      </span>
                    </div>
                    <div class="ap-scroll max-h-40 overflow-y-auto">
                      <Show when={dir().parent}>
                        {(parent) => (
                          <button
                            type="button"
                            class="block w-full rounded p-1.5 text-left text-zinc-400 hover:bg-white/10"
                            onClick={() => void browseDirectory(parent())}
                          >
                            {tr("↑ Parent folder")}
                          </button>
                        )}
                      </Show>
                      <For each={dir().folders}>
                        {(folder) => (
                          <button
                            type="button"
                            class="flex w-full items-center gap-2 rounded p-1.5 text-left hover:bg-white/10"
                            onClick={() => void browseDirectory(folder.path)}
                          >
                            <Icon name={FolderOpen} size={14} class="shrink-0 text-sky-300" />
                            <span class="truncate">{folder.name}</span>
                          </button>
                        )}
                      </For>
                    </div>
                    <div class="flex justify-end">
                      <button
                        type="button"
                        class="ap-small"
                        disabled={disabled()}
                        onClick={() => {
                          setIsFolder(!dir().isRepository);
                          setPath(dir().path);
                          closeBrowser();
                        }}
                      >
                        {tr("Use this folder")}
                      </button>
                    </div>
                  </>
                )}
              </Show>
            </div>
          </Show>
          <Show when={isFolder()}>
            <p class="text-xs text-zinc-400">
              {tr(
                "Local folder — files are edited directly in place (no Git diff or pull requests).",
              )}
            </p>
          </Show>
          <Show when={!isFolder()}>
            <label class="block text-xs text-zinc-300">
              {tr("Base branch")}
              <input
                disabled={disabled()}
                class="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-950 p-2"
                value={branch()}
                placeholder="main"
                onInput={(ev) => setBranch(ev.currentTarget.value)}
              />
            </label>
          </Show>
          <div class="flex justify-end gap-2">
            <button
              type="button"
              class="ap-small"
              disabled={pending()}
              onClick={() => {
                setAdding(false);
                setError(undefined);
                closeBrowser();
              }}
            >
              {tr("Cancel")}
            </button>
            <button type="submit" class="ap-primary" disabled={disabled() || !path().trim()}>
              {tr("Connect")}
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
            title={tr("Disconnect repository?")}
            onClose={() => setDisconnectId(undefined)}
          >
            <p class="break-all">{repo().rootPath}</p>
            <p>
              {tr("Files and history stay on disk.")}{" "}
              {repo().kind === "folder"
                ? null
                : repo().checkoutIdentity
                  ? tr("Workers can resume when you reconnect the same checkout at the same path.")
                  : tr(
                      "This older connection has no checkout identity. Its Workers cannot resume after you disconnect it.",
                    )}
            </p>
            <footer>
              <button
                type="button"
                class="ap-compare-button"
                onClick={() => setDisconnectId(undefined)}
              >
                {tr("Cancel")}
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
                {tr("Disconnect repository")}
              </button>
            </footer>
          </ConfirmationDialog>
        )}
      </Show>
    </section>
  );
}
