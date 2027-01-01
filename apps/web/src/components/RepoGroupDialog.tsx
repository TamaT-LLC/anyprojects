import { GLOBAL_SCOPE, LIBRARY_NAME_MAX_LENGTH } from "@anyprojects/contracts";
import { createSignal, For, Show } from "solid-js";
import { ulid } from "ulid";
import { t as tr } from "../i18n/index.js";
import {
  activeGroup,
  createDetails,
  createGroupSubmission,
  type GroupActions,
  type GroupDialogTarget,
} from "./group-actions.js";
import { Button, Dialog, FieldLabel, Input, Notice, Select } from "./ui/index.js";

export function RepoGroupDialog(props: {
  actions: GroupActions;
  target: GroupDialogTarget;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { target, actions } = props;
  const { state } = actions;
  const projectId = target.kind === "from" || target.kind === "assign" ? target.id : "";
  const project = () => state.projects[projectId];
  const original = project()?.repoGroupId ?? "";
  const details = projectId ? createDetails(actions, "project", projectId) : () => undefined;
  const group = target.kind === "edit" ? activeGroup(state, target.id) : undefined;
  const version = group?.version;
  const [name, setName] = createSignal(group?.name ?? project()?.name ?? "");
  const [limit, setLimit] = createSignal(group?.maxConcurrentWorkers ?? 4);
  const [selected, setSelected] = createSignal(original);
  const { error, busy, disabled, submit } = createGroupSubmission(actions);
  const assigning = target.kind === "assign";
  const title = () =>
    assigning
      ? tr("Change Group")
      : target.kind === "from"
        ? tr("Create Group from this Project")
        : target.kind === "edit"
          ? tr("Group settings")
          : tr("Create Group");
  const idle = () => {
    const current = details()?.project;
    if (!projectId) return true;
    if (!current || current.id !== projectId || (current.repoGroupId ?? "") !== original)
      return false;
    const b = current.blockers;
    return !b.threads && !b.intakes && !b.verifications && !b.plans;
  };
  const invalid = () =>
    disabled() ||
    !idle() ||
    (assigning
      ? selected() === original || (!!selected() && !activeGroup(state, selected()))
      : !name().trim() ||
        !Number.isInteger(limit()) ||
        limit() < 1 ||
        (target.kind === "edit" && (!group || version !== activeGroup(state, target.id)?.version)));
  const save = () => {
    if (invalid()) return;
    const input = { name: name().trim(), maxConcurrentWorkers: limit() };
    if (assigning) {
      const next = activeGroup(state, selected());
      submit(
        {
          type: "AssignProjectRepoGroup",
          projectId,
          repoGroupId: next?.id ?? null,
          ...(next ? { expectedGroupVersion: next.version } : {}),
        },
        props.onClose,
      );
    } else if (group && version !== undefined) {
      submit(
        {
          type: "UpdateRepoGroup",
          projectId: GLOBAL_SCOPE,
          repoGroupId: group.id,
          expectedVersion: version,
          ...input,
        },
        props.onClose,
      );
    } else {
      const repoGroupId = ulid();
      submit(
        projectId
          ? { type: "CreateRepoGroupFromProject", projectId, repoGroupId, name: input.name }
          : { type: "CreateRepoGroup", projectId: GLOBAL_SCOPE, repoGroupId, ...input },
        () => props.onCreated(repoGroupId),
      );
    }
  };
  return (
    <Dialog
      open
      sheetOnMobile
      title={title()}
      onClose={() => {
        if (!busy()) props.onClose();
      }}
    >
      <div class="grid gap-3">
        <Show when={project()}>{(p) => <strong>{p().name}</strong>}</Show>
        <Show
          when={assigning}
          fallback={
            <>
              <FieldLabel>
                {tr("Group name")}
                <Input
                  disabled={busy()}
                  class="w-full"
                  maxLength={LIBRARY_NAME_MAX_LENGTH}
                  value={name()}
                  onInput={(e) => setName(e.currentTarget.value)}
                />
              </FieldLabel>
              <Show when={!projectId}>
                <FieldLabel>
                  {tr("Concurrent Worker limit")}
                  <Input
                    disabled={busy()}
                    class="w-full"
                    type="number"
                    min={1}
                    value={limit()}
                    onInput={(e) => setLimit(e.currentTarget.valueAsNumber)}
                  />
                </FieldLabel>
              </Show>
              <Show when={projectId}>
                <Notice>{tr("Copy repositories, folders and defaults into a new Group.")}</Notice>
              </Show>
            </>
          }
        >
          <FieldLabel>
            {tr("Group")}
            <Select
              disabled={busy()}
              class="w-full"
              value={selected()}
              onChange={(e) => setSelected(e.currentTarget.value)}
            >
              <option value="">{tr("Ungrouped")}</option>
              <For each={Object.keys(state.repoGroups).filter((id) => activeGroup(state, id))}>
                {(id) => <option value={id}>{state.repoGroups[id]?.name}</option>}
              </For>
            </Select>
          </FieldLabel>
          <Notice>
            {tr(
              "Shared Context changes with the Group. Project repositories and settings stay as they are.",
            )}
          </Notice>
        </Show>
        <Show when={!idle()}>
          <Notice tone="caution">
            {details()
              ? tr("Finish active work and deliver pending requests first.")
              : tr("Loading…")}
          </Notice>
        </Show>
        <Show when={target.kind === "edit" && version !== activeGroup(state, target.id)?.version}>
          <Notice tone="caution">{tr("Group settings changed. Reopen to review.")}</Notice>
        </Show>
        <Show when={error()}>
          <Notice tone="danger">{error()}</Notice>
        </Show>
        <div class="flex justify-end gap-2">
          <Button disabled={busy()} onClick={props.onClose}>
            {tr("Cancel")}
          </Button>
          <Button variant="primary" disabled={invalid()} onClick={save}>
            {tr("Save")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
