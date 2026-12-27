import {
  ALL_ENGINE_IDS,
  type EngineCircuitStatus,
  type EngineId,
  type EngineUsageSnapshot,
  type ModelCatalog,
} from "@anyprojects/contracts";
import { ArrowLeft, Check, ChevronDown, Clock3, Gauge, Pencil, Search, X } from "lucide";
import {
  createEffect,
  createMemo,
  createSelector,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  findModelSpecificMeter,
  findMostConstrainedMeter,
  formatModelPickerEngineSummary,
  formatPercentLeft,
  resolveEngineTone,
} from "../engine-usage.js";
import { t as tr } from "../i18n/index.js";
import {
  choicesFor,
  defaultModelLabel,
  effortName,
  effortsFor,
  type ModelChoice,
  type ModelHistory,
  type ModelRow,
  mergeModelCatalog,
  modelChoice,
  modelRows,
  modelVariant,
  SHORT_NAMES,
  variantsFor,
} from "../model-options.js";
import { ENGINE_META, ProviderIcon } from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import { Button, FieldLabel, Input } from "./ui/index.js";

interface PickerProps {
  value: ModelChoice;
  history: ModelHistory;
  scope: string;
  threadId?: string | undefined;
  disabled: boolean;
  onChoose: (next: ModelChoice) => void;
  remembered: (engine: EngineId) => { model: string | null; effort: string | null } | undefined;
  draft?: (engine: EngineId) => string | undefined;
  onDraft?: (engine: EngineId, value: string | null) => void;
  engineUsage?: EngineUsageSnapshot | null | undefined;
  engineCircuits?: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>> | undefined;
  usageNowMs?: number | undefined;
}

const EMPTY_MODEL_ROWS: readonly ModelRow[] = [];
const MAX_CACHED_LABELS = 256;
const EMBEDDED_EFFORT_LABEL_RE = /\s+\((none|low|medium|high|xhigh|max)\)$/i;

function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

function modelRowKey(engine: EngineId, id: string | null): string {
  return id === null ? `${engine}:0` : `${engine}:1:${id}`;
}

function areModelChoicesEqual(a: ModelChoice, b: ModelChoice): boolean {
  return a.engine === b.engine && a.model === b.model && a.effort === b.effort;
}

function PickerDialog(props: {
  anchor: HTMLButtonElement;
  title: string;
  close: () => void;
  children: JSX.Element;
}) {
  let dialog!: HTMLDialogElement;
  onMount(() => {
    const place = () => {
      const viewport = window.visualViewport;
      const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
      dialog.style.setProperty("--picker-viewport", `${viewport?.height ?? window.innerHeight}px`);
      dialog.style.setProperty("--picker-inset", `${Math.max(0, window.innerHeight - bottom)}px`);
      const anchor = props.anchor.getBoundingClientRect();
      const above = anchor.top > window.innerHeight - anchor.bottom;
      const room = above ? anchor.top : window.innerHeight - anchor.bottom;
      dialog.style.setProperty("--picker-room", `${Math.max(180, room - 20)}px`);
      dialog.style.setProperty(
        "--picker-left",
        `${Math.max(10, Math.min(anchor.left, window.innerWidth - dialog.offsetWidth - 10))}px`,
      );
      dialog.style.setProperty("--picker-top", above ? "auto" : `${anchor.bottom + 6}px`);
      dialog.style.setProperty(
        "--picker-bottom",
        above ? `${window.innerHeight - anchor.top + 6}px` : "auto",
      );
    };
    // タッチ操作では検索をタップしてからキーボードを表示する。
    const touch = isCoarsePointer();
    const focus =
      (touch && dialog.querySelector<HTMLElement>("[aria-pressed=true]")) ||
      dialog.querySelector<HTMLElement>("[data-initial]");
    if (focus) focus.autofocus = true;
    dialog.showModal();
    place();
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    focus?.focus({ preventScroll: true });
    focus?.scrollIntoView({ block: "nearest" });
    onCleanup(() => {
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      dialog.close();
    });
  });
  return (
    <dialog
      class="ap-model-dialog"
      ref={dialog}
      aria-label={props.title}
      onCancel={(ev) => {
        ev.preventDefault();
        props.close();
      }}
      onPointerDown={(ev) => {
        if (ev.target !== dialog) return;
        ev.preventDefault();
        const rect = dialog.getBoundingClientRect();
        if (
          ev.clientX < rect.left ||
          ev.clientX > rect.right ||
          ev.clientY < rect.top ||
          ev.clientY > rect.bottom
        )
          props.close();
      }}
    >
      {props.children}
    </dialog>
  );
}

export function ModelPicker(props: PickerProps) {
  const id = createUniqueId();
  const [menu, setMenu] = createSignal<"model" | "effort" | null>(null);
  const [engine, setEngine] = createSignal<EngineId>(props.value.engine);
  const [query, setQuery] = createSignal("");
  const [custom, setCustom] = createSignal<string | null>(null);
  const [highlight, setHighlight] = createSignal<string>();
  const rowKey = (row: ModelRow) => modelRowKey(row.engine, row.id);
  const [catalog, setCatalog] = createSignal<ModelCatalog>({});
  const [pending, setPending] = createSignal<EngineId[]>([]);
  const requested = new Set<EngineId>();
  const hasQuery = createMemo(() => query().trim().length > 0);
  const loading = () => (hasQuery() ? pending().length > 0 : pending().includes(engine()));
  const threadId = createMemo(() => props.threadId);
  const scope = createMemo(() => props.scope);
  let trigger!: HTMLButtonElement;

  let search: HTMLInputElement | undefined;
  let request = 0;
  const current = createMemo(() => props.value, undefined, { equals: areModelChoicesEqual });
  // 会話を移ったら候補一覧は破棄し、選択したモデルの表示名だけを再利用する。
  const labels = new Map<string, string>();
  const labelKey = () => modelRowKey(current().engine, current().model);
  const selectedLabel = createMemo(() => {
    const cur = current();
    const item = choicesFor(catalog(), cur.engine).find((m) => m.id === cur.model);
    return item?.label ?? labels.get(modelRowKey(cur.engine, cur.model)) ?? cur.model;
  });
  createEffect(() => {
    const value = selectedLabel();
    const cur = current();
    if (value && value !== cur.model) {
      const key = labelKey();
      if (!labels.has(key) && labels.size >= MAX_CACHED_LABELS) {
        const oldest = labels.keys().next().value;
        if (oldest !== undefined) labels.delete(oldest);
      }
      labels.set(key, value);
    }
  });
  const variants = createMemo(() => variantsFor(catalog(), current()));
  const embedded = createMemo(() => {
    const cur = current();
    const matched = variants().find((v) => v.model.id === cur.model);
    if (matched) return matched.effort;
    return !cur.effort ? modelVariant(cur.engine, cur.model)?.effort : undefined;
  });
  const effort = () => embedded() ?? current().effort;
  const name = createMemo(() => {
    const labelText = selectedLabel();
    return embedded() ? labelText?.replace(EMBEDDED_EFFORT_LABEL_RE, "") : labelText;
  });
  const label = () =>
    `${ENGINE_META[current().engine].label} · ${name() ?? defaultModelLabel(catalog(), current().engine)}`;
  const rows = createMemo<readonly ModelRow[]>(() => {
    if (menu() !== "model") return EMPTY_MODEL_ROWS;
    const activeEngine = engine();
    return modelRows(
      catalog(),
      activeEngine,
      query(),
      current(),
      props.history.recent,
      props.remembered(activeEngine)?.model,
    );
  });
  const index = createMemo(() => {
    if (menu() !== "model") return 0;
    const list = rows();
    const active = highlight();
    if (active) {
      const i = list.findIndex((row) => rowKey(row) === active);
      if (i >= 0) return i;
    }
    if (hasQuery()) return 0;
    const activeEngine = engine();
    const cur = current();
    const targetModel = activeEngine === cur.engine ? cur.model : null;
    return Math.max(
      0,
      list.findIndex((row) => row.engine === activeEngine && row.id === targetModel),
    );
  });
  const isHighlightedIndex = createSelector(index);
  const levels = createMemo(() => {
    if (embedded()) return variants().map((item) => item.effort);
    const offered = effortsFor(catalog(), current().engine, current().model);
    const active = effort();
    return [null, ...offered, ...(active && !offered.includes(active) ? [active] : [])];
  });
  const close = () => setMenu(null);
  createEffect(
    on(
      scope,
      () => {
        request++;
        close();
        requested.clear();
        setPending([]);
        setCatalog({});
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    if (props.disabled) close();
    else if (props.history.connected && current().model && !catalog()[current().engine])
      load(current().engine);
  });
  createEffect(
    on(
      () => props.history.connected,
      (connected) => {
        if (!connected) {
          request++;
          requested.clear();
          setPending([]);
          return;
        }
        if (props.disabled) return;
        if (menu() && query().trim()) for (const id of ALL_ENGINE_IDS) load(id);
        else if (menu()) load(engine());
        else if (current().model) load(current().engine);
      },
      { defer: true },
    ),
  );
  onCleanup(() => request++);

  function open(type: "model" | "effort") {
    if (props.disabled) return;
    setEngine(current().engine);
    setCustom(null);
    setQuery("");
    setHighlight(undefined);
    setMenu(type);
    request++;
    requested.clear();
    setPending([]);
    load(engine());
  }

  function load(target: EngineId, forceRefresh = false) {
    if (!props.history.connected || (!forceRefresh && requested.has(target))) return;
    requested.add(target);
    const sequence = request;
    setPending((prev) => [...prev, target]);
    void props.history
      .load(target, threadId(), forceRefresh)
      .catch((): ModelCatalog => ({ [target]: { models: [], fetchFailed: true } }))
      .then((result) => {
        if (sequence !== request) return;
        setCatalog((prev) => mergeModelCatalog(prev, target, result));
        setPending((prev) => prev.filter((item) => item !== target));
      });
  }
  const unavailable = (target: EngineId) =>
    catalog()[target]?.fetchFailed || !choicesFor(catalog(), target).length;
  function catalogStatus(target: EngineId) {
    return (
      <Show when={pending().includes(target) || unavailable(target)}>
        <div role="status" class="ap-model-note">
          <Show when={hasQuery()}>{SHORT_NAMES[target]} · </Show>
          <Show when={!pending().includes(target)} fallback={tr("Loading models…")}>
            {catalog()[target]?.fetchFailed
              ? tr("Could not load models.")
              : tr("No list available. Use the default or enter a model ID.")}
            <Button
              variant="ghost"
              size="sm"
              class="ml-2 underline"
              disabled={!props.history.connected}
              onClick={() => load(target, true)}
            >
              {tr("Retry")}
            </Button>
          </Show>
        </div>
      </Show>
    );
  }
  function choose(next: ModelChoice) {
    if (props.disabled) return;
    close();
    const prev = current();
    if (next.engine !== prev.engine || next.model !== prev.model || next.effort !== prev.effort)
      props.onChoose(next);
  }
  function select(row: ModelRow) {
    const saved = row.engine === current().engine ? current() : props.remembered(row.engine);
    const level =
      saved?.model === row.id
        ? saved.effort
        : row.recent
          ? row.recent.effort
          : (saved?.effort ?? null);
    if (row.engine === current().engine && row.id === current().model) {
      close();
      return;
    }
    choose(modelChoice(catalog(), row.engine, row.id, level));
  }
  function applyCustom() {
    const model = custom()?.trim();
    if (!model || props.disabled) return;
    select({ engine: engine(), id: model, label: model });
    props.onDraft?.(engine(), null);
  }
  function key(ev: KeyboardEvent) {
    if (ev.isComposing) return;
    if (ev.key === "Enter") {
      ev.preventDefault();
      const row = rows()[index()];
      if (row) select(row);
      return;
    }
    if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
    ev.preventDefault();
    const n = rows().length;
    if (!n) return;
    const row = rows()[(index() + (ev.key === "ArrowDown" ? 1 : n - 1)) % n];
    if (row) setHighlight(rowKey(row));
    document.getElementById(`${id}-${index()}`)?.scrollIntoView({ block: "nearest" });
  }
  function updateSearch(text: string) {
    setQuery(text);
    if (text.trim()) for (const target of ALL_ENGINE_IDS) load(target);
    setHighlight(undefined);
    document.getElementById(id)?.scrollTo(0, 0);
  }
  function back() {
    setCustom(null);
    search?.focus();
  }
  const selected = (row: ModelRow) => row.engine === current().engine && current().model === row.id;
  return (
    <div class="ap-model-picker">
      <Button
        variant="ghost"
        size="sm"
        ref={trigger}
        class="ap-model-trigger"
        aria-label={tr("Choose model, {p0}", { p0: label() })}
        data-engine={current().engine}
        data-model={current().model ?? ""}
        title={label()}
        aria-haspopup="dialog"
        aria-expanded={menu() === "model"}
        disabled={props.disabled}
        onClick={() => open("model")}
      >
        <ProviderIcon engine={current().engine} />
        <Show
          when={name()}
          fallback={
            <>
              <span class="truncate">{ENGINE_META[current().engine].label}</span>
              <span class="ap-model-detail">{tr("Default")}</span>
            </>
          }
        >
          <span class="ap-model-detail">{SHORT_NAMES[current().engine]}</span>
          <span class="truncate">{name()}</span>
        </Show>
        <Icon name={ChevronDown} size={14} />
      </Button>
      <Show when={menu() === "model"}>
        <PickerDialog anchor={trigger} title={tr("Choose model")} close={close}>
          <Show
            when={custom() === null}
            fallback={
              <div class="ap-custom-model">
                <header>
                  <Button
                    variant="ghost"
                    size="sm"
                    class="ap-icon"
                    aria-label={tr("Back to models")}
                    onClick={back}
                  >
                    <Icon name={ArrowLeft} size={16} />
                  </Button>
                  <strong>
                    {ENGINE_META[engine()].label} {tr("· Custom model")}
                  </strong>
                </header>
                <FieldLabel>
                  {tr("Model ID")}
                  <Input
                    ref={(el) =>
                      queueMicrotask(() => {
                        el.focus();
                        el.select();
                      })
                    }
                    placeholder={tr("Enter a model ID")}
                    autocomplete="off"
                    spellcheck={false}
                    value={custom() ?? ""}
                    onInput={(ev) => {
                      const text = ev.currentTarget.value;
                      setCustom(text);
                      props.onDraft?.(engine(), text);
                    }}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter" && !ev.isComposing) {
                        ev.preventDefault();
                        applyCustom();
                      }
                    }}
                  />
                </FieldLabel>
                <Button
                  variant="primary"
                  class="ml-auto flex"
                  disabled={!custom()?.trim()}
                  onClick={applyCustom}
                >
                  {tr("Use model")}
                </Button>
              </div>
            }
          >
            <div class="ap-model-search">
              <Icon name={Search} size={16} />
              <input
                data-initial=""
                ref={search}
                type="text"
                role="combobox"
                aria-label={tr("Search models")}
                aria-autocomplete="list"
                aria-expanded="true"
                aria-controls={id}
                aria-activedescendant={rows()[index()] ? `${id}-${index()}` : undefined}
                placeholder={tr("Search all models")}
                autocomplete="off"
                spellcheck={false}
                value={query()}
                onInput={(ev) => updateSearch(ev.currentTarget.value)}
                onKeyDown={key}
              />
              <Button
                variant="ghost"
                size="sm"
                class="ap-effort-trigger"
                aria-label={tr("Reasoning effort, {p0}", { p0: effortName(effort()) })}
                title={tr("Reasoning effort · {p0}", { p0: effortName(effort()) })}
                aria-haspopup="dialog"
                aria-expanded={menu() === "effort"}
                disabled={props.disabled || levels().length < 2}
                onClick={() => open("effort")}
              >
                <Icon name={Gauge} size={15} />
                <span class="truncate">{effort() ? effortName(effort()) : tr("Effort")}</span>
                <Icon name={ChevronDown} size={14} />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                class="ap-icon"
                aria-label={query() ? tr("Clear search") : tr("Close model picker")}
                onClick={() => {
                  if (query()) {
                    updateSearch("");
                    search?.focus();
                  } else close();
                }}
              >
                <Icon name={X} size={15} />
              </Button>
            </div>
            <div class="ap-model-engines">
              <For each={ALL_ENGINE_IDS}>
                {(item) => (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-pressed={!hasQuery() && engine() === item}
                    data-provider={item}
                    onClick={() => {
                      setEngine(item);
                      load(item);
                      updateSearch("");
                      if (!isCoarsePointer()) search?.focus();
                    }}
                  >
                    <ProviderIcon engine={item} />
                    {SHORT_NAMES[item]}
                  </Button>
                )}
              </For>
            </div>
            <Show when={!hasQuery() && (props.engineUsage || props.engineCircuits)}>
              {(() => {
                const summary = createMemo(() =>
                  formatModelPickerEngineSummary(
                    props.engineUsage?.engines[engine()],
                    props.engineCircuits?.[engine()],
                    props.usageNowMs ?? Date.now(),
                  ),
                );
                return (
                  <div class="ap-model-usage-strip" data-tone={summary().tone}>
                    <span class="truncate">{summary().text}</span>
                  </div>
                );
              })()}
            </Show>
            <div
              class="ap-model-list ap-scroll"
              role="listbox"
              aria-label={tr("Models")}
              aria-busy={loading()}
              id={id}
            >
              <Show when={hasQuery()}>
                <For each={ALL_ENGINE_IDS}>{catalogStatus}</For>
              </Show>
              <For
                each={rows()}
                fallback={
                  <Show when={!loading()}>
                    <p class="ap-model-note">{tr("No matching models")}</p>
                  </Show>
                }
              >
                {(row, i) => (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      role="option"
                      tabIndex={-1}
                      id={`${id}-${i()}`}
                      aria-selected={selected(row)}
                      data-recent={row.recent && !hasQuery() ? "" : undefined}
                      data-active={isHighlightedIndex(i())}
                      data-engine={row.engine}
                      data-model={row.id ?? ""}
                      title={row.id ?? row.label}
                      onPointerMove={(ev) => {
                        if (ev.pointerType === "mouse") setHighlight(rowKey(row));
                      }}
                      onClick={() => select(row)}
                      class="ap-model-row"
                    >
                      <Show when={row.recent || hasQuery()}>
                        <ProviderIcon engine={row.engine} />
                      </Show>
                      <span class="truncate">{row.label}</span>
                      {(() => {
                        const rowQuota = createMemo(() => {
                          const nowMs = props.usageNowMs ?? Date.now();
                          const entry = props.engineUsage?.engines[row.engine];
                          const circuit = props.engineCircuits?.[row.engine];
                          const specific = findModelSpecificMeter(entry, row.id, row.label, nowMs);
                          if (
                            specific &&
                            !specific.expired &&
                            specific.meter.usedPercent !== null
                          ) {
                            const tone =
                              specific.remainingPercent <= 0
                                ? "limited"
                                : specific.meter.usedPercent >= 80
                                  ? "warning"
                                  : "neutral";
                            return {
                              text: formatPercentLeft(specific.meter.usedPercent),
                              tone,
                            };
                          }
                          if (hasQuery()) {
                            const toneInfo = resolveEngineTone(entry, circuit, nowMs);
                            if (toneInfo.shortReason) {
                              return { text: toneInfo.shortReason, tone: toneInfo.tone };
                            }
                            const primary = findMostConstrainedMeter(entry, nowMs);
                            if (primary && !primary.expired && primary.meter.usedPercent !== null) {
                              return {
                                text: formatPercentLeft(primary.meter.usedPercent),
                                tone: "neutral" as const,
                              };
                            }
                          }
                          return null;
                        });
                        return (
                          <Show when={rowQuota()}>
                            {(quota) => (
                              <span class="ap-model-quota" data-tone={quota().tone}>
                                {quota().text}
                              </span>
                            )}
                          </Show>
                        );
                      })()}
                      <Show when={row.recent || hasQuery()}>
                        <small>
                          <Show when={row.recent}>
                            <Icon name={Clock3} size={13} aria-label={tr("Recent")} />
                          </Show>
                          {SHORT_NAMES[row.engine]}
                        </small>
                      </Show>
                      <Show when={selected(row)}>
                        <Icon name={Check} size={16} />
                      </Show>
                    </Button>
                    <Show when={!hasQuery() && row.id === null}>{catalogStatus(row.engine)}</Show>
                  </>
                )}
              </For>
            </div>
            <Button
              variant="ghost"
              size="sm"
              class="ap-model-custom"
              onClick={() =>
                setCustom(
                  query().trim() ||
                    props.draft?.(engine()) ||
                    props.remembered(engine())?.model ||
                    "",
                )
              }
            >
              <Icon name={Pencil} size={14} /> {tr("Custom model…")}
              <small>{SHORT_NAMES[engine()]}</small>
            </Button>
          </Show>
        </PickerDialog>
      </Show>
      <Show when={menu() === "effort"}>
        <PickerDialog anchor={trigger} title={tr("Reasoning effort")} close={close}>
          <div class="ap-effort-list ap-scroll">
            <header>{tr("Reasoning effort")}</header>
            <For each={levels()}>
              {(level) => (
                <Button
                  variant="ghost"
                  size="sm"
                  class="ap-model-row"
                  data-initial={level === effort() ? "" : undefined}
                  aria-pressed={level === effort()}
                  onKeyDown={(ev) => {
                    if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
                    ev.preventDefault();
                    const items = Array.from(
                      ev.currentTarget.parentElement?.querySelectorAll("button") ?? [],
                    );
                    items[
                      (items.indexOf(ev.currentTarget) +
                        (ev.key === "ArrowUp" ? -1 : 1) +
                        items.length) %
                        items.length
                    ]?.focus();
                  }}
                  onClick={() => {
                    const variant = variants().find((v) => v.effort === level);
                    choose({
                      ...current(),
                      model: variant?.model.id ?? current().model,
                      effort: variant ? null : level,
                    });
                  }}
                >
                  {effortName(level)}
                  <Show when={level === effort()}>
                    <Icon name={Check} size={16} />
                  </Show>
                </Button>
              )}
            </For>
          </div>
        </PickerDialog>
      </Show>
    </div>
  );
}
