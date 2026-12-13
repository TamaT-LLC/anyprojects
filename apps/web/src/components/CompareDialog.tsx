import type { EngineCircuitStatus, EngineId } from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { parseSlashCommand } from "../slash-commands.js";
import type { ArenaSlashSubmitInput } from "./ChatTimeline.js";
import { ConfirmationDialog } from "./ConfirmationDialog.js";
import { ENGINE_META } from "./EngineBadge.js";
import { resolveEffectiveCircuitState } from "./RightInspector.js";

const engines = Object.keys(ENGINE_META) as EngineId[];

export function CompareDialog(props: {
  draft: string;
  onClose: () => void;
  blocked: boolean;
  circuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  now: number | undefined;
  pending: boolean;
  error: string | undefined;
  onStart: (input: ArenaSlashSubmitInput, onSettled: (ok: boolean) => void) => void;
}) {
  const parsed = parseSlashCommand(props.draft.trim());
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
  const [failed, setFailed] = createSignal(false);
  const [preview, setPreview] = createSignal(true);
  const disabled = createMemo(() => props.blocked || !prompt().trim() || selected().length < 2);
  return (
    <ConfirmationDialog title="Compare approaches" onClose={props.onClose}>
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          if (disabled()) return;
          setFailed(false);
          props.onStart(
            {
              engines: selected(),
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
          Each engine works on the same task in a separate workspace. Try the results before
          choosing one.
        </p>
        <label>
          What should they work on?
          <textarea
            disabled={props.pending}
            name="comparison-prompt"
            rows={3}
            required
            placeholder="Describe the result you want…"
            value={prompt()}
            onInput={(ev) => setPrompt(ev.currentTarget.value)}
            ref={(field) => queueMicrotask(() => field.focus())}
          />
        </label>
        <fieldset class="ap-compare-engines" disabled={props.pending}>
          <legend>
            Engines <span>Choose 2 to 4</span>
          </legend>
          <For each={engines}>
            {(id) => (
              <label>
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
                    <small>{state(id) === "open" ? "Usage limit" : "Ready to retry"}</small>
                  </Show>
                </span>
              </label>
            )}
          </For>
        </fieldset>
        <label class="ap-request-preview">
          <input
            type="checkbox"
            disabled={props.pending}
            checked={preview()}
            onChange={(ev) => setPreview(ev.currentTarget.checked)}
          />
          <span>
            Request a preview for web changes
            <small>Ask for a static build or screenshot and a summary of checks.</small>
          </span>
        </label>
        <Show when={failed()}>
          <p role="alert">
            {props.error || "Couldn’t confirm the comparison. Check the list before trying again."}
          </p>
        </Show>
        <footer>
          <button type="button" class="ap-compare-button" onClick={props.onClose}>
            {props.pending ? "Close" : "Cancel"}
          </button>
          <button type="submit" class="ap-choose" disabled={disabled()}>
            {props.pending ? "Starting…" : "Start comparison"}
          </button>
        </footer>
      </form>
    </ConfirmationDialog>
  );
}
