import { createMemo, For, Show } from "solid-js";
import { locale, t as tr } from "../i18n/index.js";
import { type buildUiMap, localizedTitle } from "../ui-map.js";

export function UiMap(props: {
  map: ReturnType<typeof buildUiMap>;
  selected: string;
  choose: (name: string) => void;
  openDocument: (id: string) => void;
}) {
  const current = createMemo(() => props.map.screens.get(props.selected));
  let root!: HTMLDivElement;
  function choose(name: string) {
    props.choose(name);
    const heading = root.querySelector<HTMLElement>(name ? ".um-detail h3" : ".um-root");
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "nearest" });
  }
  function routes(name: string, side: "from" | "to") {
    const links = props.map.transitions.filter((t) => t[side] === name);
    return (
      <Show when={links.length}>
        <h4>{side === "from" ? tr("Next screens") : tr("Previous screens")}</h4>
        <For each={links}>
          {(t) => (
            <button
              type="button"
              class="um-route"
              onClick={() => choose(side === "from" ? t.to : t.from)}
            >
              <span classList={{ "um-target": side === "to" }}>{t.from}</span>
              <span class="um-action">{t.action}</span>
              <span classList={{ "um-target": side === "from" }}>{t.to}</span>
            </button>
          )}
        </For>
      </Show>
    );
  }
  return (
    <div ref={root} class="um" classList={{ "um-selected": !!current() }}>
      <div class="um-tree">
        <div class="um-key">
          <span>{tr("● Test defined")}</span>
          {tr("○ Unlinked")}
        </div>
        <div tabindex="-1" class="um-root">
          {tr("UI overview · {p0}", { p0: props.map.screens.size })}
        </div>
        <For each={props.map.groups}>
          {(group) => (
            <div class="um-group">
              <h4>{group}</h4>
              <div class="um-branches">
                <For each={[...props.map.screens.values()].filter((s) => s.group === group)}>
                  {(s) => (
                    <button
                      type="button"
                      aria-pressed={s.name === props.selected}
                      onClick={() => choose(s.name)}
                    >
                      <span
                        classList={{ "um-tested": !!s.property }}
                        role="img"
                        aria-label={s.property ? tr("Test defined") : tr("Unlinked")}
                      >
                        {s.property ? "●" : "○"}
                      </span>
                      {s.name}
                    </button>
                  )}
                </For>
              </div>
            </div>
          )}
        </For>
      </div>
      <Show
        when={current()}
        keyed
        fallback={
          <div class="um-hint">
            <p>{tr("Select a screen to see how to open it and where you can go.")}</p>
            <Show when={props.map.transitions[0]}>{(first) => routes(first().from, "from")}</Show>
          </div>
        }
      >
        {(s) => (
          <div class="um-detail" aria-live="polite">
            <button type="button" class="um-back" onClick={() => choose("")}>
              {tr("← Overview")}
            </button>
            <div class="um-key">{s.group}</div>
            <h3 tabindex="-1">{s.name}</h3>
            <p>{s.instruction}</p>
            <code>{s.selector}</code>
            <Show when={s.property}>
              {(property) => <span class="um-tested">● {property()}</span>}
            </Show>
            <Show when={s.document}>
              {(doc) => (
                <button type="button" onClick={() => props.openDocument(doc().id)}>
                  {tr("Open specification ↗")} {localizedTitle(doc(), locale())}
                </button>
              )}
            </Show>
            {routes(s.name, "from")}
            {routes(s.name, "to")}
          </div>
        )}
      </Show>
    </div>
  );
}
