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
import { Badge, Button, Card, FieldLabel, Input, Notice } from "./ui/index.js";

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
    <section data-project-id={props.projectId} aria-label={tr("Repositories")}>
      <Card padding="sm">
        <div class="space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3>{tr("Repositories and local folders")}</h3>
            <Show when={!adding()}>
              <Button size="sm" type="button" disabled={disabled()} onClick={() => setAdding(true)}>
                {tr("Connect repository")}
              </Button>
            </Show>
          </div>
          <p>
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
                class="space-y-1.5 pt-2"
              >
                <div class="flex items-center gap-2">
                  <strong class="truncate" title={repo.rootPath}>
                    {repositoryName(repo, props.repositories)}
                  </strong>
                  <Show when={repo.isPrimary}>
                    <Badge tone="accent">{tr("Primary")}</Badge>
                  </Show>
                </div>
                <p class="break-all">
                  {repo.rootPath} ·{" "}
                  {repo.kind === "folder" ? tr("Local folder") : repo.defaultBaseBranch}
                </p>
                <div class="flex flex-wrap gap-3">
                  <Show when={repo.kind === "folder"}>
                    <FieldLabel class="flex w-full items-center gap-2">
                      <Input
                        type="checkbox"
                        role="switch"
                        aria-label={tr(
                          "Allow Workers and Chats in this project to write to this folder",
                        )}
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
                    </FieldLabel>
                  </Show>
                  <Show when={!repo.isPrimary}>
                    <Button
                      size="sm"
                      type="button"
                      disabled={disabled()}
                      onClick={() => change({ type: "SetPrimaryRepository", repoId: repo.id })}
                    >
                      {tr("Make primary")}
                    </Button>
                  </Show>
                  <Button
                    size="sm"
                    variant="danger"
                    type="button"
                    disabled={disabled()}
                    onClick={() => setDisconnectId(repo.id)}
                  >
                    {tr("Disconnect")}
                  </Button>
                </div>
              </div>
            )}
          </For>
          <Show when={adding()}>
            <form
              class="space-y-2 pt-2"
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
              <FieldLabel class="block">
                {tr("Local repository or folder path")}
                <div class="mt-1 flex items-center gap-2">
                  <Input
                    required
                    disabled={disabled()}
                    class="min-w-0 flex-1"
                    value={path()}
                    spellcheck={false}
                    placeholder="/path/to/repository"
                    onInput={(ev) => {
                      setIsFolder(false);
                      setPath(ev.currentTarget.value);
                    }}
                  />
                  <Show when={props.pickDirectory || props.listDirectory}>
                    <Button
                      size="sm"
                      type="button"
                      class="inline-flex shrink-0 items-center gap-1.5"
                      disabled={disabled()}
                      onClick={() => void handleChooseFolder()}
                    >
                      <Icon name={FolderOpen} size={14} />
                      <span>{pickingFolder() ? tr("Choosing…") : tr("Choose folder…")}</span>
                    </Button>
                  </Show>
                </div>
              </FieldLabel>
              <Show when={browsing()}>
                <Card padding="sm" tone="inset">
                  <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <span>{tr("Folder on daemon host")}</span>
                      <Button size="sm" type="button" onClick={closeBrowser}>
                        {tr("Close")}
                      </Button>
                    </div>
                    <Show when={loadingDirectory()}>
                      <p role="status">{tr("Loading folders…")}</p>
                    </Show>
                    <Show when={browseFailed()}>
                      <Notice tone="danger" role="alert">
                        {tr("Cannot list folders. Check the path or enter it manually.")}
                      </Notice>
                    </Show>
                    <Show when={directory()}>
                      {(dir) => (
                        <>
                          <div class="flex items-center justify-between gap-2">
                            <span class="min-w-0 truncate" title={dir().path}>
                              {folderLabel(dir().path)}
                            </span>
                            <span class="shrink-0">
                              {dir().isRepository ? tr("Git repository") : tr("Local folder")}
                            </span>
                          </div>
                          <div class="ap-scroll max-h-40 overflow-y-auto">
                            <Show when={dir().parent}>
                              {(parent) => (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  type="button"
                                  class="block w-full text-left"
                                  onClick={() => void browseDirectory(parent())}
                                >
                                  {tr("↑ Parent folder")}
                                </Button>
                              )}
                            </Show>
                            <For each={dir().folders}>
                              {(folder) => (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  type="button"
                                  class="flex w-full items-center gap-2 text-left"
                                  onClick={() => void browseDirectory(folder.path)}
                                >
                                  <Icon name={FolderOpen} size={14} class="shrink-0" />
                                  <span class="truncate">{folder.name}</span>
                                </Button>
                              )}
                            </For>
                          </div>
                          <div class="flex justify-end">
                            <Button
                              size="sm"
                              type="button"
                              disabled={disabled()}
                              onClick={() => {
                                setIsFolder(!dir().isRepository);
                                setPath(dir().path);
                                closeBrowser();
                              }}
                            >
                              {tr("Use this folder")}
                            </Button>
                          </div>
                        </>
                      )}
                    </Show>
                  </div>
                </Card>
              </Show>
              <Show when={isFolder()}>
                <p>
                  {tr(
                    "Local folder — files are edited directly in place (no Git diff or pull requests).",
                  )}
                </p>
              </Show>
              <Show when={!isFolder()}>
                <FieldLabel class="block">
                  {tr("Base branch")}
                  <Input
                    disabled={disabled()}
                    class="mt-1 w-full"
                    value={branch()}
                    placeholder="main"
                    onInput={(ev) => setBranch(ev.currentTarget.value)}
                  />
                </FieldLabel>
              </Show>
              <div class="flex justify-end gap-2">
                <Button
                  size="sm"
                  type="button"
                  disabled={pending()}
                  onClick={() => {
                    setAdding(false);
                    setError(undefined);
                    closeBrowser();
                  }}
                >
                  {tr("Cancel")}
                </Button>
                <Button
                  size="sm"
                  type="submit"
                  variant="primary"
                  disabled={disabled() || !path().trim()}
                >
                  {tr("Connect")}
                </Button>
              </div>
            </form>
          </Show>
          <Show when={error()}>
            {(message) => (
              <Notice tone="danger" role="alert">
                {message()}
              </Notice>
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
                      ? tr(
                          "Workers can resume when you reconnect the same checkout at the same path.",
                        )
                      : tr(
                          "This older connection has no checkout identity. Its Workers cannot resume after you disconnect it.",
                        )}
                </p>
                <footer>
                  <Button size="sm" type="button" onClick={() => setDisconnectId(undefined)}>
                    {tr("Cancel")}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    variant="danger"
                    disabled={disabled()}
                    onClick={() => {
                      change({ type: "DetachRepository", repoId: repo().id });
                      setDisconnectId(undefined);
                    }}
                  >
                    {tr("Disconnect repository")}
                  </Button>
                </footer>
              </ConfirmationDialog>
            )}
          </Show>
        </div>
      </Card>
    </section>
  );
}
