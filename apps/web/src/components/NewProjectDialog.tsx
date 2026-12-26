import {
  ALL_ENGINE_IDS,
  type EngineId,
  MAX_INITIAL_REPOSITORIES,
  type RepositoryDirectory,
} from "@anyprojects/contracts";
import { ChevronDown, FolderOpen, X } from "lucide";
import { batch, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { parentDirOf } from "../path-utils.js";
import type {
  PickRepositoryDirectoriesOptions,
  PickRepositoryDirectoriesResult,
} from "../ws-client.js";
import { ENGINE_META } from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import { Button, Dialog, FieldLabel, Input, Notice, Select } from "./ui/index.js";

export type ProjectFolder = Pick<RepositoryDirectory, "path" | "isRepository">;

export interface NewProjectDialogProps {
  readonly focusPath: boolean;
  readonly projectName: string;
  readonly paths: readonly ProjectFolder[];
  readonly listDirectory: (path: string) => Promise<RepositoryDirectory | null>;
  readonly pickDirectories?: (
    options?: PickRepositoryDirectoriesOptions,
  ) => Promise<PickRepositoryDirectoriesResult>;
  readonly baseBranch: string;
  readonly coordEngine: EngineId;
  readonly workerEngine: EngineId;
  readonly creatingProject: boolean;
  readonly projectCreateError: string | undefined;
  readonly isConnected: boolean;
  readonly canEdit: boolean;
  readonly inferName: (rootPath: string) => string;
  readonly onProjectNameInput: (value: string) => void;
  readonly onPathsChange: (value: readonly ProjectFolder[]) => void;
  readonly onBaseBranchInput: (value: string) => void;
  readonly onCoordEngineChange: (engine: EngineId) => void;
  readonly onWorkerEngineChange: (engine: EngineId) => void;
  readonly onSubmit: (ev: SubmitEvent) => void;
  readonly onClose: () => void;
}

export function NewProjectDialog(props: NewProjectDialogProps) {
  let projectNameInput: HTMLInputElement | undefined;
  let addRepoButton: HTMLButtonElement | undefined;
  const [picking, setPicking] = createSignal(false);
  const [nativePicking, setNativePicking] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [directory, setDirectory] = createSignal<RepositoryDirectory | null>(null);
  const [path, setPath] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const [pickError, setPickError] = createSignal<string | undefined>(undefined);
  const atLimit = () => props.paths.length >= MAX_INITIAL_REPOSITORIES;
  const hasGit = () => props.paths.some((p) => p.isRepository);
  let request = 0;
  let mounted = true;
  async function browse(target: string) {
    const id = ++request;
    batch(() => {
      setPickError(undefined);
      setPicking(true);
      setPath(target);
      setLoading(true);
      setFailed(false);
      setDirectory(null);
    });
    const result = await props.listDirectory(target);
    if (id !== request) return null;
    batch(() => {
      setLoading(false);
      setDirectory(result);
      setFailed(!result);
      if (result) setPath(result.path);
    });
    return result;
  }
  async function pickWithNativeDialog() {
    if (!props.pickDirectories) {
      void browse(directory()?.parent ?? "");
      return;
    }
    const remaining = MAX_INITIAL_REPOSITORIES - props.paths.length;
    if (remaining <= 0) return;
    setPickError(undefined);
    setNativePicking(true);
    let fallbackToBrowse = false;
    try {
      const defaultPath = directory()?.parent ?? parentDirOf(props.paths.at(-1)?.path);
      let result: PickRepositoryDirectoriesResult;
      try {
        result = await props.pickDirectories({
          ...(defaultPath ? { defaultPath } : {}),
          multiple: remaining > 1,
          title:
            remaining > 1
              ? tr("Select repositories or folders")
              : tr("Select repository or folder"),
        });
      } catch {
        result = { supported: false, cancelled: true, paths: [] };
      }
      if (!mounted) return;
      if (!result.supported) {
        if (result.reason === "busy") {
          setPickError(tr("Another folder picker is already open."));
          return;
        }
        fallbackToBrowse = true;
        return;
      }
      if (result.cancelled || result.paths.length === 0) {
        return;
      }
      const uniqueRaw: string[] = [];
      for (const rawPath of result.paths) {
        const normalized = rawPath.trimStart();
        if (normalized && !uniqueRaw.includes(normalized)) {
          uniqueRaw.push(normalized);
        }
      }
      if (uniqueRaw.length === 0) {
        return;
      }
      const checked = await Promise.all(
        uniqueRaw.map(async (candidate) => ({
          candidate,
          dir: await props.listDirectory(candidate),
        })),
      );
      if (!mounted) return;
      const current = new Set(props.paths.map((p) => p.path));
      const room = Math.max(0, MAX_INITIAL_REPOSITORIES - props.paths.length);
      const accepted: ProjectFolder[] = [];
      const rejected: string[] = [];
      let skippedDuplicate = false;
      let truncatedByLimit = false;
      for (const { candidate, dir } of checked) {
        if (!dir) {
          rejected.push(candidate);
          continue;
        }
        if (current.has(dir.path)) {
          skippedDuplicate = true;
          continue;
        }
        if (accepted.length >= room) {
          truncatedByLimit = true;
          continue;
        }
        current.add(dir.path);
        accepted.push({ path: dir.path, isRepository: dir.isRepository });
      }
      if (accepted.length > 0) {
        props.onPathsChange([...props.paths, ...accepted]);
      }
      const messages: string[] = [];
      if (rejected.length > 0) {
        const names = rejected.map((p) => props.inferName(p) || p).join(", ");
        messages.push(tr("Cannot open folder: {p0}", { p0: names }));
      }
      if (truncatedByLimit) {
        messages.push(
          accepted.length > 0
            ? tr(
                accepted.length === 1
                  ? "Added {count} repository (maximum {limit})."
                  : "Added {count} repositories (maximum {limit}).",
                {
                  count: accepted.length,
                  limit: MAX_INITIAL_REPOSITORIES,
                },
              )
            : tr("Maximum {p0} repositories reached.", { p0: MAX_INITIAL_REPOSITORIES }),
        );
      }
      if (messages.length === 0 && accepted.length === 0 && skippedDuplicate) {
        messages.push(tr("Already selected."));
      }
      if (messages.length > 0) {
        setPickError(messages.join(" "));
      }
    } finally {
      if (mounted) {
        setNativePicking(false);
        if (fallbackToBrowse) {
          void browse(directory()?.parent ?? "");
        }
      }
    }
  }
  function closePicker() {
    request++;
    setDirectory(null);
    setPicking(false);
  }
  const duplicate = () => props.paths.some((p) => p.path === path().trimStart());
  async function add() {
    const value = path().trimStart();
    if (!value || atLimit() || duplicate()) return;
    const dir = directory() ?? (await browse(value));
    if (!mounted || !dir || duplicate() || atLimit()) return;
    props.onPathsChange([...props.paths, { path: dir.path, isRepository: dir.isRepository }]);
    closePicker();
  }

  onMount(() => {
    queueMicrotask(() => {
      if (!mounted) return;
      if (props.focusPath && !atLimit()) {
        if (props.pickDirectories) addRepoButton?.focus();
        else void browse("");
      } else {
        projectNameInput?.focus();
      }
    });
    onCleanup(() => {
      mounted = false;
      request++;
    });
  });

  return (
    <Dialog
      open
      onClose={props.onClose}
      closeOnBackdrop={false}
      class="ap-project-dialog ap-scroll"
      aria-labelledby="new-project-title"
    >
      <form onSubmit={props.onSubmit} aria-busy={props.creatingProject}>
        <div class="flex items-center gap-3">
          <Icon name={FolderOpen} size={21} />
          <h2
            id="new-project-title"
            style={{ "font-size": "var(--text-lg)", "font-weight": "var(--weight-semibold)" }}
          >
            {tr("New project")}
          </h2>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            class="ml-auto"
            aria-label={tr("Close new project")}
            onClick={props.onClose}
          >
            <Icon name={X} size={18} />
          </Button>
        </div>
        <fieldset disabled={props.creatingProject}>
          <FieldLabel for="repo-name">{tr("Project name")}</FieldLabel>
          <Input
            ref={projectNameInput}
            id="repo-name"
            type="text"
            placeholder={tr("What are you working on?")}
            value={props.projectName}
            onInput={(ev) => props.onProjectNameInput(ev.currentTarget.value)}
          />
          <section aria-label={tr("Repositories")} class="mt-5 grid min-w-0 gap-2">
            <div>
              {tr("Repositories and local folders")} <span>{tr("(optional)")}</span>
            </div>
            <For each={props.paths}>
              {(repo) => (
                <div class="flex min-w-0 items-center gap-2 p-2">
                  <Icon name={FolderOpen} size={17} />
                  <div class="min-w-0 flex-1">
                    <div class="truncate">{props.inferName(repo.path)}</div>
                    <div class="truncate" title={repo.path}>
                      {repo.path}
                    </div>
                  </div>
                  <Show when={!repo.isRepository}>
                    <span>{tr("Local folder")}</span>
                  </Show>
                  <Show
                    when={repo === props.paths[0]}
                    fallback={
                      <Button
                        type="button"
                        size="sm"
                        onClick={() =>
                          props.onPathsChange([repo, ...props.paths.filter((p) => p !== repo)])
                        }
                      >
                        {tr("Make primary")}
                      </Button>
                    }
                  >
                    <span>{tr("Primary")}</span>
                  </Show>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={tr("Remove {p0}", { p0: repo.path })}
                    onClick={() => props.onPathsChange(props.paths.filter((p) => p !== repo))}
                  >
                    <Icon name={X} size={15} />
                  </Button>
                </div>
              )}
            </For>
            <div class="flex items-center gap-2">
              <Button
                ref={addRepoButton}
                type="button"
                class="flex flex-1 items-center justify-center gap-1.5 py-2"
                aria-expanded={picking()}
                disabled={
                  atLimit() || picking() || nativePicking() || !props.isConnected || !props.canEdit
                }
                onClick={() => void pickWithNativeDialog()}
              >
                <Icon name={FolderOpen} size={15} />
                <span>{nativePicking() ? tr("Choosing folder…") : tr("+ Add repository")}</span>
              </Button>
              <Show when={props.pickDirectories && !picking() && !atLimit()}>
                <Button
                  type="button"
                  size="sm"
                  class="shrink-0"
                  disabled={nativePicking() || !props.isConnected || !props.canEdit}
                  onClick={() => void browse(directory()?.parent ?? "")}
                >
                  {tr("Enter path")}
                </Button>
              </Show>
            </div>
            <Show when={pickError()}>
              {(message) => <Notice tone="danger">{message()}</Notice>}
            </Show>
            <Show when={atLimit()}>
              <p>{tr("Add more repositories in Settings after creating the project.")}</p>
            </Show>
            <Show when={picking()}>
              <div class="min-w-0 px-3 pb-3">
                <FieldLabel for="repo-path">{tr("Folder on daemon host")}</FieldLabel>
                <div class="flex gap-2">
                  <Input
                    class="min-w-0"
                    id="repo-path"
                    placeholder="/path/to/repository"
                    spellcheck={false}
                    autocomplete="off"
                    value={path()}
                    onInput={(e) => {
                      request++;
                      const value = e.currentTarget.value;
                      batch(() => {
                        setLoading(false);
                        setFailed(false);
                        setDirectory(null);
                        setPath(value);
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void browse(path());
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="sm"
                    class="shrink-0"
                    onClick={() => void browse(path())}
                  >
                    {tr("Open")}
                  </Button>
                </div>
                <Show when={loading()}>
                  <p role="status">{tr("Loading folders…")}</p>
                </Show>
                <Show when={failed()}>
                  <Notice tone="danger">
                    {tr("Cannot list folders. Check the path or enter it manually.")}
                  </Notice>
                </Show>
                <Show when={directory()}>
                  {(dir) => (
                    <>
                      <p class="flex items-center gap-2">
                        <span class="min-w-0 truncate" title={dir().path}>
                          {props.inferName(dir().path) || dir().path}
                        </span>
                        <span class="shrink-0">
                          {dir().isRepository ? tr("Git repository") : tr("Local folder")}
                        </span>
                      </p>
                      <div class="ap-scroll mt-2 max-h-44 overflow-y-auto">
                        <Show when={dir().parent}>
                          {(parent) => (
                            <Button
                              type="button"
                              class="w-full p-1.5 justify-start text-left"
                              onClick={() => void browse(parent())}
                            >
                              {tr("↑ Parent folder")}
                            </Button>
                          )}
                        </Show>
                        <For each={dir().folders}>
                          {(folder) => (
                            <Button
                              type="button"
                              class="flex w-full items-center gap-2 p-1.5 justify-start text-left"
                              onClick={() => void browse(folder.path)}
                            >
                              <Icon name={FolderOpen} size={15} />
                              <span class="truncate">{folder.name}</span>
                            </Button>
                          )}
                        </For>
                      </div>
                    </>
                  )}
                </Show>
                <Show when={duplicate()}>
                  <Notice tone="danger">{tr("Already selected.")}</Notice>
                </Show>
                <div class="mt-3 flex justify-end gap-2">
                  <Button type="button" size="sm" onClick={closePicker}>
                    {tr("Back")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!path().trim() || atLimit() || loading() || duplicate() || failed()}
                    onClick={add}
                  >
                    {tr("Add this folder")}
                  </Button>
                </div>
              </div>
            </Show>
            <Show when={!props.paths.length && !picking()}>
              <p>
                {tr("Choose Git repositories or local folders, or start in a private workspace.")}
              </p>
            </Show>
          </section>
          <details>
            <summary>
              <span>{hasGit() ? tr("Engines and base branch") : tr("Engines")}</span>
              <span class="ml-auto min-w-0 truncate">
                {ENGINE_META[props.coordEngine].shortLabel} /{" "}
                {ENGINE_META[props.workerEngine].shortLabel}{" "}
                {hasGit() && `· ${props.baseBranch || "main"}`}
              </span>
              <Icon name={ChevronDown} size={15} />
            </summary>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <FieldLabel for="new-project-coordinator-engine">Coordinator</FieldLabel>
                <Select
                  id="new-project-coordinator-engine"
                  value={props.coordEngine}
                  onChange={(ev) => props.onCoordEngineChange(ev.currentTarget.value as EngineId)}
                >
                  <For each={ALL_ENGINE_IDS}>
                    {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                  </For>
                </Select>
              </div>
              <div>
                <FieldLabel for="new-project-worker-engine">Worker</FieldLabel>
                <Select
                  id="new-project-worker-engine"
                  value={props.workerEngine}
                  onChange={(ev) => props.onWorkerEngineChange(ev.currentTarget.value as EngineId)}
                >
                  <For each={ALL_ENGINE_IDS}>
                    {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                  </For>
                </Select>
              </div>
            </div>
            <Show when={hasGit()}>
              <FieldLabel for="new-project-branch">
                {props.paths.filter((p) => p.isRepository).length > 1
                  ? tr("Base branch for all repositories")
                  : tr("Base branch")}
              </FieldLabel>
              <Input
                type="text"
                id="new-project-branch"
                placeholder="main"
                value={props.baseBranch}
                onInput={(ev) => props.onBaseBranchInput(ev.currentTarget.value)}
              />
            </Show>
          </details>
        </fieldset>
        <Show when={props.projectCreateError}>
          {(error) => <Notice tone="danger">{error()}</Notice>}
        </Show>
        <Show when={!props.isConnected}>
          <p role="status">{tr("Waiting for connection…")}</p>
        </Show>
        <div class="mt-5 flex items-center justify-end gap-3">
          <Button type="button" size="sm" onClick={props.onClose}>
            {props.creatingProject ? tr("Close") : tr("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={
              picking() ||
              nativePicking() ||
              props.creatingProject ||
              !props.isConnected ||
              !props.canEdit ||
              !(props.projectName.trim() || props.inferName(props.paths[0]?.path ?? ""))
            }
          >
            {props.creatingProject ? tr("Creating…") : tr("Create Project")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
