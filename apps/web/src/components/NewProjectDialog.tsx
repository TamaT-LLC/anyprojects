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
  let dialog!: HTMLDialogElement;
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
  const primary = () => props.paths.find((p) => p.isRepository)?.path ?? "";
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
    dialog.showModal();
    if (props.focusPath && !atLimit()) {
      if (props.pickDirectories) addRepoButton?.focus();
      else void browse("");
    } else {
      projectNameInput?.focus();
    }
    onCleanup(() => {
      mounted = false;
      request++;
      if (dialog.open) dialog.close();
    });
  });

  return (
    <dialog
      ref={dialog}
      class="ap-project-dialog ap-scroll"
      aria-labelledby="new-project-title"
      onCancel={(ev) => {
        ev.preventDefault();
        props.onClose();
      }}
    >
      <form onSubmit={props.onSubmit} aria-busy={props.creatingProject}>
        <div class="flex items-center gap-3">
          <Icon name={FolderOpen} size={21} class="text-sky-300" />
          <h2 id="new-project-title" class="text-lg font-semibold">
            {tr("New project")}
          </h2>
          <button
            type="button"
            class="ap-icon ml-auto"
            aria-label={tr("Close new project")}
            onClick={props.onClose}
          >
            <Icon name={X} size={18} />
          </button>
        </div>
        <fieldset disabled={props.creatingProject}>
          <label for="repo-name">{tr("Project name")}</label>
          <input
            ref={projectNameInput}
            id="repo-name"
            type="text"
            placeholder={tr("What are you working on?")}
            value={props.projectName}
            onInput={(ev) => props.onProjectNameInput(ev.currentTarget.value)}
          />
          <section aria-label={tr("Repositories")} class="mt-5 grid min-w-0 gap-2 text-sm">
            <div>
              {tr("Repositories")} <span class="text-zinc-400">{tr("(optional)")}</span>
            </div>
            <For each={props.paths}>
              {(repo) => (
                <div class="flex min-w-0 items-center gap-2 rounded-lg border border-white/10 p-2">
                  <Icon name={FolderOpen} size={17} class="text-sky-300" />
                  <div class="min-w-0 flex-1">
                    <div class="truncate">{props.inferName(repo.path)}</div>
                    <div class="truncate text-xs text-zinc-400" title={repo.path}>
                      {repo.path}
                    </div>
                  </div>
                  <Show
                    when={repo.isRepository}
                    fallback={
                      <span class="text-xs text-zinc-400">{tr("Reference (read-only)")}</span>
                    }
                  >
                    <Show
                      when={repo.path === primary()}
                      fallback={
                        <button
                          type="button"
                          class="ap-small"
                          onClick={() =>
                            props.onPathsChange([repo, ...props.paths.filter((p) => p !== repo)])
                          }
                        >
                          {tr("Make primary")}
                        </button>
                      }
                    >
                      <span class="text-xs text-sky-300">{tr("Primary")}</span>
                    </Show>
                  </Show>
                  <button
                    type="button"
                    class="ap-icon"
                    aria-label={tr("Remove {p0}", { p0: repo.path })}
                    onClick={() => props.onPathsChange(props.paths.filter((p) => p !== repo))}
                  >
                    <Icon name={X} size={15} />
                  </button>
                </div>
              )}
            </For>
            <div class="flex items-center gap-2">
              <button
                ref={addRepoButton}
                type="button"
                class="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/25 py-2 text-sky-300 hover:bg-white/5"
                aria-expanded={picking()}
                disabled={
                  atLimit() || picking() || nativePicking() || !props.isConnected || !props.canEdit
                }
                onClick={() => void pickWithNativeDialog()}
              >
                <Icon name={FolderOpen} size={15} />
                <span>{nativePicking() ? tr("Choosing folder…") : tr("+ Add repository")}</span>
              </button>
              <Show when={props.pickDirectories && !picking() && !atLimit()}>
                <button
                  type="button"
                  class="ap-small shrink-0"
                  disabled={nativePicking() || !props.isConnected || !props.canEdit}
                  onClick={() => void browse(directory()?.parent ?? "")}
                >
                  {tr("Enter path")}
                </button>
              </Show>
            </div>
            <Show when={pickError()}>{(message) => <p role="alert">{message()}</p>}</Show>
            <Show when={atLimit()}>
              <p>{tr("Add more repositories in Settings after creating the project.")}</p>
            </Show>
            <Show when={picking()}>
              <div class="min-w-0 rounded-xl border border-white/15 px-3 pb-3">
                <label for="repo-path">{tr("Folder on daemon host")}</label>
                <div class="flex gap-2">
                  <input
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
                  <button type="button" class="ap-small" onClick={() => void browse(path())}>
                    {tr("Open")}
                  </button>
                </div>
                <Show when={loading()}>
                  <p role="status">{tr("Loading folders…")}</p>
                </Show>
                <Show when={failed()}>
                  <p role="alert">
                    {tr("Cannot list folders. Check the path or enter it manually.")}
                  </p>
                </Show>
                <Show when={directory()}>
                  {(dir) => (
                    <>
                      <p class="flex items-center gap-2">
                        <span class="min-w-0 truncate font-medium text-zinc-100" title={dir().path}>
                          {props.inferName(dir().path) || dir().path}
                        </span>
                        <span class="shrink-0">
                          {dir().isRepository
                            ? tr("Git repository")
                            : tr("Reference folder (read-only)")}
                        </span>
                      </p>
                      <div class="ap-scroll mt-2 max-h-44 overflow-y-auto">
                        <Show when={dir().parent}>
                          {(parent) => (
                            <button
                              type="button"
                              class="block w-full rounded p-1.5 text-left text-zinc-400 hover:bg-white/10"
                              onClick={() => void browse(parent())}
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
                              onClick={() => void browse(folder.path)}
                            >
                              <Icon name={FolderOpen} size={15} class="text-sky-300" />
                              <span class="truncate">{folder.name}</span>
                            </button>
                          )}
                        </For>
                      </div>
                    </>
                  )}
                </Show>
                <Show when={duplicate()}>
                  <p role="alert">{tr("Already selected.")}</p>
                </Show>
                <div class="mt-3 flex justify-end gap-2">
                  <button type="button" class="ap-small" onClick={closePicker}>
                    {tr("Back")}
                  </button>
                  <button
                    type="button"
                    class="ap-small"
                    disabled={!path().trim() || atLimit() || loading() || duplicate() || failed()}
                    onClick={add}
                  >
                    {tr("Add this folder")}
                  </button>
                </div>
              </div>
            </Show>
            <Show when={!props.paths.length && !picking()}>
              <p>
                {tr(
                  "Choose Git repositories or read-only reference folders, or start in a private workspace.",
                )}
              </p>
            </Show>
          </section>
          <details>
            <summary>
              <span>{primary().trim() ? tr("Engines and base branch") : tr("Engines")}</span>
              <span class="ml-auto min-w-0 truncate text-xs text-zinc-400">
                {ENGINE_META[props.coordEngine].shortLabel} /{" "}
                {ENGINE_META[props.workerEngine].shortLabel}{" "}
                {primary().trim() && `· ${props.baseBranch || "main"}`}
              </span>
              <Icon name={ChevronDown} size={15} />
            </summary>
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label for="new-project-coordinator-engine">Coordinator</label>
                <select
                  id="new-project-coordinator-engine"
                  value={props.coordEngine}
                  onChange={(ev) => props.onCoordEngineChange(ev.currentTarget.value as EngineId)}
                >
                  <For each={ALL_ENGINE_IDS}>
                    {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                  </For>
                </select>
              </div>
              <div>
                <label for="new-project-worker-engine">Worker</label>
                <select
                  id="new-project-worker-engine"
                  value={props.workerEngine}
                  onChange={(ev) => props.onWorkerEngineChange(ev.currentTarget.value as EngineId)}
                >
                  <For each={ALL_ENGINE_IDS}>
                    {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                  </For>
                </select>
              </div>
            </div>
            <Show when={primary().trim()}>
              <label for="new-project-branch">
                {props.paths.filter((p) => p.isRepository).length > 1
                  ? tr("Base branch for all repositories")
                  : tr("Base branch")}
              </label>
              <input
                type="text"
                id="new-project-branch"
                placeholder="main"
                value={props.baseBranch}
                onInput={(ev) => props.onBaseBranchInput(ev.currentTarget.value)}
              />
            </Show>
          </details>
        </fieldset>
        <Show when={props.projectCreateError}>{(error) => <p role="alert">{error()}</p>}</Show>
        <Show when={!props.isConnected}>
          <p role="status">{tr("Waiting for connection…")}</p>
        </Show>
        <div class="mt-5 flex items-center justify-end gap-3">
          <button type="button" class="ap-small" onClick={props.onClose}>
            {props.creatingProject ? tr("Close") : tr("Cancel")}
          </button>
          <button
            type="submit"
            class="ap-primary"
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
          </button>
        </div>
      </form>
    </dialog>
  );
}
