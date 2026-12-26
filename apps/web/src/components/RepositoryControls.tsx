import type { ClientCommandPayload, ProjectRepository, Thread } from "@anyprojects/contracts";
import { For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";

export type RepositoryAction =
  | Omit<Extract<ClientCommandPayload, { type: "AttachRepository" }>, "projectId">
  | { type: "SetFolderSharedWrite"; repoId: string; sharedWrite: boolean }
  | { type: "SetPrimaryRepository" | "DetachRepository"; repoId: string };

export type ChangeRepository = (action: RepositoryAction, settle: (error?: string) => void) => void;

export function repositoryName(repo: ProjectRepository, all: readonly ProjectRepository[]) {
  const name = repo.rootPath.split("/").at(-1) || repo.rootPath;
  return all.some((r) => r.id !== repo.id && r.rootPath.endsWith(`/${name}`))
    ? repo.rootPath
    : name;
}

export function threadTarget(thread: Thread, repos: readonly ProjectRepository[]) {
  if (thread.repoId === null) return tr("Workspace");
  const repo =
    thread.repoId === undefined
      ? repos.find((r) => r.isPrimary)
      : repos.find((r) => r.id === thread.repoId);
  return repo
    ? repositoryName(repo, repos)
    : thread.repoId
      ? tr("Disconnected repository")
      : tr("Workspace");
}

export function RepositorySelect(props: {
  repositories: readonly ProjectRepository[];
  value: string | null | undefined;
  onChange: (id: string | null) => void;
  gitOnly?: boolean;
  workspaceLabel?: string;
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
        <For each={props.repositories.filter((repo) => !props.gitOnly || repo.kind !== "folder")}>
          {(repo) => (
            <option value={repo.id} selected={selected() === repo.id} title={repo.rootPath}>
              {repositoryName(repo, props.repositories)}
              {repo.kind === "folder" ? ` · ${tr("Local folder")}` : ""}
              {repo.isPrimary ? ` · ${tr("Primary")}` : ""}
            </option>
          )}
        </For>
        <Show when={!props.gitOnly}>
          <option value="" selected={!selected()}>
            {props.workspaceLabel ?? tr("Workspace · No Git")}
          </option>
        </Show>
        <Show when={selected() && !props.repositories.some((r) => r.id === selected())}>
          <option disabled selected>
            {tr("Disconnected repository")}
          </option>
        </Show>
      </select>
    </label>
  );
}
