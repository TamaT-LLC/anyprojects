import type { SharedContextDoc, SharedContextSection } from "@anyprojects/contracts";
import { createEffect, createMemo, createUniqueId, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import {
  type RuleDestination,
  type RuleDraftState,
  resolveRuleSubmission,
} from "./shared-context-drafts.js";

export interface RuleDraftActions {
  readonly draft: RuleDraftState | undefined;
  readonly saving: boolean;
  /** 会話から開いた直後だけ `true`。フォーカスを移したら `onFocused` で戻す。 */
  readonly focus: boolean;
  readonly onFocused: () => void;
  readonly onChange: (projectId: string, next: RuleDraftState | null) => void;
  readonly onSave: (projectId: string) => boolean;
}

const EMPTY_SECTIONS: readonly SharedContextSection[] = [];

export function RuleDraftCard(props: {
  readonly projectId: string;
  readonly draft: RuleDraftState;
  readonly actions: RuleDraftActions;
  readonly architecture: SharedContextDoc | undefined;
  /** 手入力で編集中のセクション。後から保存すると追記を消すため、追記先に選べない。 */
  readonly editingSectionId: string | null;
  readonly isConnected: boolean;
  readonly onSaved: (destination: RuleDestination) => void;
}) {
  const id = createUniqueId();
  let card!: HTMLElement;
  const sections = () => props.architecture?.sections ?? EMPTY_SECTIONS;
  const appending = () => props.draft.destination === "architecture" && !!props.draft.sectionId;
  const missing = () =>
    appending() && !sections().some((section) => section.sectionId === props.draft.sectionId);
  const editing = () => appending() && props.draft.sectionId === props.editingSectionId;
  const submission = createMemo(() => resolveRuleSubmission(props.draft, props.architecture));
  const locked = () => !props.isConnected || props.actions.saving;
  const update = (patch: Partial<RuleDraftState>) =>
    props.actions.onChange(props.projectId, { ...props.draft, ...patch });

  createEffect(() => {
    if (!props.actions.focus) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest" });
    props.actions.onFocused();
  });

  const destinations = (): readonly { id: RuleDestination; label: string; hint: string }[] => [
    { id: "decisions", label: tr("Context decisions"), hint: tr("Adds one rule or decision") },
    { id: "architecture", label: tr("Architecture"), hint: tr("Adds to a lasting section") },
  ];

  return (
    <section
      ref={card}
      tabIndex={-1}
      data-rule-draft
      aria-labelledby={`${id}-title`}
      class="ap-rule-draft"
    >
      <h3 id={`${id}-title`}>{tr("New project rule")}</h3>
      <p>{tr("Edit the message into a rule. Every engine receives it from its next turn.")}</p>
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          if (locked() || editing() || !submission()) return;
          const { destination } = props.draft;
          if (props.actions.onSave(props.projectId)) props.onSaved(destination);
        }}
      >
        <fieldset disabled={locked()}>
          <legend class="sr-only">{tr("Save rule to")}</legend>
          <div class="ap-rule-destinations">
            <For each={destinations()}>
              {(item) => (
                <label>
                  <input
                    type="radio"
                    name={`${id}-destination`}
                    data-rule-destination={item.id}
                    checked={props.draft.destination === item.id}
                    onChange={() => update({ destination: item.id })}
                  />
                  <span>
                    <strong>{item.label}</strong>
                    <span>{item.hint}</span>
                  </span>
                </label>
              )}
            </For>
          </div>
          <Show when={props.draft.destination === "architecture"}>
            <label class="ap-rule-field">
              <span>{tr("Section")}</span>
              <select
                data-rule-section
                onChange={(ev) => update({ sectionId: ev.currentTarget.value })}
              >
                <option value="" selected={!props.draft.sectionId}>
                  {tr("Create a new section")}
                </option>
                <For each={sections()}>
                  {(section) => (
                    <option
                      value={section.sectionId}
                      selected={section.sectionId === props.draft.sectionId}
                    >
                      {section.heading}
                    </option>
                  )}
                </For>
                <Show when={missing()}>
                  <option value={props.draft.sectionId} selected disabled>
                    {tr("Removed section")}
                  </option>
                </Show>
              </select>
            </label>
          </Show>
          <Show
            when={!appending()}
            fallback={
              <p role="status">
                {missing()
                  ? tr("This section no longer exists. Choose another one.")
                  : editing()
                    ? tr("You are editing this section below. Save or cancel that edit first.")
                    : tr("The rule is added to the end of this section.")}
              </p>
            }
          >
            <label class="ap-rule-field">
              <span>{tr("Rule title")}</span>
              <input
                type="text"
                data-rule-title
                value={props.draft.title}
                onInput={(ev) => update({ title: ev.currentTarget.value })}
                required
              />
            </label>
          </Show>
          <label class="ap-rule-field">
            <span>{tr("Rule text")}</span>
            <textarea
              rows={5}
              data-rule-body
              value={props.draft.body}
              onInput={(ev) => update({ body: ev.currentTarget.value })}
              required
            />
          </label>
          <div class="ap-rule-actions">
            <button type="button" onClick={() => props.actions.onChange(props.projectId, null)}>
              {tr("Discard draft")}
            </button>
            <button type="submit" data-save-rule disabled={!submission() || editing()}>
              {props.actions.saving ? tr("Saving…") : tr("Save rule")}
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
