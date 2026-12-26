import type { EngineCircuitStatus, EngineId, ProjectRepository } from "@anyprojects/contracts";
import { isPermissionMode, type PermissionMode } from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { parseSlashCommand } from "../slash-commands.js";
import type { ArenaSlashSubmitInput } from "./ChatTimeline.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { ENGINE_META } from "./EngineBadge.js";
import { permissionModeDescriptions } from "./inspector-helpers.js";
import { RepositorySelect } from "./RepositoryControls.js";
import { resolveEffectiveCircuitState } from "./RightInspector.js";
import { Button, FieldLabel, Notice, Select, Textarea } from "./ui/index.js";

const engines = Object.keys(ENGINE_META) as EngineId[];

export function CompareDialog(props: {
  draft: string;
  repositories: readonly ProjectRepository[];
  initialRepoId: string | undefined;
  onClose: () => void;
  blocked: boolean;
  circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  now: number | undefined;
  pending: boolean;
  error: string | undefined;
  onStart: (input: ArenaSlashSubmitInput, onSettled: (ok: boolean) => void) => void;
}) {
  const parsed = parseSlashCommand(props.draft.trim());
  const [mode, setMode] = createSignal<PermissionMode | null>("auto_trusted");
  const [prompt, setPrompt] = createSignal(
    parsed.kind === "arena" ? parsed.prompt : parsed.kind === "prompt" ? props.draft : "",
  );
  const state = (id: EngineId) => resolveEffectiveCircuitState(props.circuits[id], props.now);
  const available = engines.filter((id) => state(id) === "closed");
  const [selected, setSelected] = createSignal<readonly EngineId[]>(
    parsed.kind === "arena"
      ? parsed.engines
      : [...available, ...engines.filter((id) => !available.includes(id))].slice(0, 2),
  );
  const [repoId, setRepoId] = createSignal(
    props.initialRepoId ??
      props.repositories.find((r) => r.isPrimary)?.id ??
      props.repositories[0]?.id ??
      "",
  );
  const [failed, setFailed] = createSignal(false);
  const [preview, setPreview] = createSignal(true);
  const disabled = createMemo(
    () =>
      props.blocked ||
      (!!repoId() && !props.repositories.some((r) => r.kind !== "folder" && r.id === repoId())) ||
      !prompt().trim() ||
      selected().length < 2,
  );
  return (
    <ConfirmationDialog title={tr("Compare approaches")} onClose={props.onClose}>
      <form
        class="space-y-4"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (disabled()) return;
          setFailed(false);
          props.onStart(
            {
              repoId: repoId() || null,
              engines: selected(),
              permissionMode: mode(),
              prompt: prompt().trim(),
              requestPreview: preview(),
            },
            (ok) => {
              if (ok) props.onClose();
              else setFailed(true);
            },
          );
        }}
      >
        <p>
          {tr(
            "Each engine works on the same task in a separate workspace. Try the results before choosing one.",
          )}
        </p>
        <RepositorySelect
          repositories={props.repositories}
          value={repoId()}
          label={tr("Comparison repository")}
          workspaceLabel={tr("Isolated Workspace (Non-Git)")}
          disabled={props.pending}
          onChange={(id) => setRepoId(id ?? "")}
        />
        <FieldLabel>
          {tr("Permission mode")}
          <Select
            disabled={props.pending}
            aria-label={tr("Permission mode")}
            value={mode() ?? ""}
            onChange={(e) => {
              const next = e.currentTarget.value;
              setMode(isPermissionMode(next) ? next : null);
            }}
          >
            <option value="auto_trusted">{tr("Auto: all permitted tools (Recommended)")}</option>
            <option value="auto_worktree">{tr("Auto: local commands")}</option>
            <option value="standard">{tr("Standard: ask as needed")}</option>
            <option value="">{tr("Project default")}</option>
          </Select>
          <small class="block mt-1">
            {mode()
              ? permissionModeDescriptions[mode() ?? "standard"]
              : tr("Use the project’s permission mode.")}
          </small>
        </FieldLabel>
        <FieldLabel>
          {tr("What should they work on?")}
          <Textarea
            disabled={props.pending}
            name="comparison-prompt"
            rows={3}
            required
            placeholder={tr("Describe the result you want…")}
            value={prompt()}
            onInput={(ev) => setPrompt(ev.currentTarget.value)}
            ref={(field) => queueMicrotask(() => field.focus())}
          />
        </FieldLabel>
        <fieldset class="grid min-w-0 gap-3 sm:grid-cols-2" disabled={props.pending}>
          <legend class="mb-2">
            {tr("Engines")}
            <span class="ml-2">{tr("Choose 2 to 4")}</span>
          </legend>
          <For each={engines}>
            {(id) => (
              <FieldLabel class="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={selected().includes(id)}
                  onChange={(ev) => {
                    const checked = ev.currentTarget.checked;
                    setSelected((prev) =>
                      checked ? [...prev, id] : prev.filter((engine) => engine !== id),
                    );
                  }}
                />
                <span>
                  {ENGINE_META[id].label}
                  <Show when={state(id) !== "closed"}>
                    <small class="block mt-1">
                      {state(id) === "open" ? tr("Usage limit") : tr("Ready to retry")}
                    </small>
                  </Show>
                </span>
              </FieldLabel>
            )}
          </For>
        </fieldset>
        <FieldLabel class="flex items-start gap-2">
          <input
            type="checkbox"
            disabled={props.pending}
            checked={preview()}
            onChange={(ev) => setPreview(ev.currentTarget.checked)}
          />
          <span>
            {tr("Request a preview for web changes")}
            <small class="block mt-1">
              {tr("Ask for a static build or screenshot and a summary of checks.")}
            </small>
          </span>
        </FieldLabel>
        <Show when={failed()}>
          <Notice tone="danger">
            {props.error ||
              tr("Couldn’t confirm the comparison. Check the list before trying again.")}
          </Notice>
        </Show>
        <footer class="mt-5 flex flex-wrap items-center justify-end gap-2">
          <Button type="button" onClick={props.onClose}>
            {props.pending ? tr("Close") : tr("Cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={disabled()}>
            {props.pending ? tr("Starting…") : tr("Start comparison")}
          </Button>
        </footer>
      </form>
    </ConfirmationDialog>
  );
}
