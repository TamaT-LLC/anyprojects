import { ALL_ENGINE_IDS, type EngineId } from "@anyprojects/contracts";
import { ChevronDown, FolderOpen, X } from "lucide";
import { For, onCleanup, onMount, Show } from "solid-js";
import { ENGINE_META } from "./EngineBadge.js";
import { Icon } from "./Icon.js";

export interface NewProjectDialogProps {
  readonly focusPath: boolean;
  readonly projectName: string;
  readonly projectPath: string;
  readonly baseBranch: string;
  readonly coordEngine: EngineId;
  readonly workerEngine: EngineId;
  readonly creatingProject: boolean;
  readonly projectCreateError: string | undefined;
  readonly isConnected: boolean;
  readonly canEdit: boolean;
  readonly inferName: (rootPath: string) => string;
  readonly onProjectNameInput: (value: string) => void;
  readonly onProjectPathInput: (value: string) => void;
  readonly onBaseBranchInput: (value: string) => void;
  readonly onCoordEngineChange: (engine: EngineId) => void;
  readonly onWorkerEngineChange: (engine: EngineId) => void;
  readonly onSubmit: (ev: SubmitEvent) => void;
  readonly onClose: () => void;
}

export function NewProjectDialog(props: NewProjectDialogProps) {
  let dialog!: HTMLDialogElement;
  let projectNameInput: HTMLInputElement | undefined;
  let projectPathInput: HTMLInputElement | undefined;

  onMount(() => {
    dialog.showModal();
    (props.focusPath ? projectPathInput : projectNameInput)?.focus();
    onCleanup(() => {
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
            New project
          </h2>
          <button
            type="button"
            class="ap-icon ml-auto"
            aria-label="Close new project"
            onClick={props.onClose}
          >
            <Icon name={X} size={18} />
          </button>
        </div>
        <fieldset disabled={props.creatingProject}>
          <label for="repo-name">Project name</label>
          <input
            ref={projectNameInput}
            id="repo-name"
            type="text"
            placeholder="What are you working on?"
            value={props.projectName}
            onInput={(ev) => props.onProjectNameInput(ev.currentTarget.value)}
          />
          <label for="repo-path">
            Local repository path <span class="font-normal text-zinc-400">(optional)</span>
          </label>
          <input
            ref={projectPathInput}
            type="text"
            id="repo-path"
            placeholder="/path/to/repository"
            spellcheck={false}
            autocomplete="off"
            value={props.projectPath}
            aria-describedby="repo-path-help"
            onInput={(ev) => props.onProjectPathInput(ev.currentTarget.value)}
          />
          <p id="repo-path-help">
            Leave blank to start in a private workspace. You can connect repositories later in
            Settings.
          </p>
          <details>
            <summary>
              <span>{props.projectPath.trim() ? "Engines and base branch" : "Engines"}</span>
              <span class="ml-auto min-w-0 truncate text-xs text-zinc-400">
                {ENGINE_META[props.coordEngine].shortLabel} /{" "}
                {ENGINE_META[props.workerEngine].shortLabel}{" "}
                {props.projectPath.trim() && `· ${props.baseBranch || "main"}`}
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
            <Show when={props.projectPath.trim()}>
              <label for="new-project-branch">Base branch</label>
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
          <p role="status">Waiting for connection…</p>
        </Show>
        <div class="mt-5 flex items-center justify-end gap-3">
          <button type="button" class="ap-small" onClick={props.onClose}>
            {props.creatingProject ? "Close" : "Cancel"}
          </button>
          <button
            type="submit"
            class="ap-primary"
            disabled={
              props.creatingProject ||
              !props.isConnected ||
              !props.canEdit ||
              !(props.projectName.trim() || props.inferName(props.projectPath))
            }
          >
            {props.creatingProject ? "Creating…" : "Create Project"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
