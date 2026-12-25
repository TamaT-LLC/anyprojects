import {
  ALL_ENGINE_IDS,
  ALL_ROUTING_SLOTS,
  advertisedModelsFromCatalog,
  BUILTIN_EXECUTION_PROFILES,
  type EngineId,
  type ExecutionProfile,
  MAX_SLOT_OVERRIDE_EFFORT_LENGTH,
  MAX_SLOT_OVERRIDE_MODEL_LENGTH,
  type ModelCatalog,
  type Project,
  parseSlotRouteOverrideInput,
  previewProjectRoutingSlots,
  type RoutingSlot,
  resolveSlotPin,
  type SlotOverrideUnavailablePolicy,
  type SlotRouteOverrideInput,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import {
  choicesFor,
  defaultModelLabel,
  effortName,
  effortsFor,
  type ModelHistory,
  mergeModelCatalog,
  modelVariant,
} from "../model-options.js";
import { ENGINE_META } from "./EngineBadge.js";

/** Project Settings で使うモデル候補。開いた項目に必要なエンジンだけを取得する。 */
export function createSlotModelCatalog(history: () => ModelHistory | undefined) {
  const [catalog, setCatalog] = createSignal<ModelCatalog>({});
  const [pending, setPending] = createSignal<readonly EngineId[]>([]);
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const load = (engine: EngineId, forceRefresh = false) => {
    const source = history();
    if (!source?.connected || pending().includes(engine)) return;
    setPending((prev) => [...prev, engine]);
    void source
      .load(engine, undefined, forceRefresh)
      .catch((): ModelCatalog => ({ [engine]: { models: [], fetchFailed: true } }))
      .then((result) => {
        if (disposed) return;
        setCatalog((prev) => mergeModelCatalog(prev, engine, result));
        setPending((prev) => prev.filter((id) => id !== engine));
      });
  };
  const advertised = createMemo(() => advertisedModelsFromCatalog(catalog()));
  return { catalog, pending, load, advertised };
}

export type SlotModelCatalog = ReturnType<typeof createSlotModelCatalog>;

export function formatSlotRoute(route: {
  readonly engine: EngineId;
  readonly model: string | null;
  readonly effort: string | null;
}): string {
  return [route.engine, route.model, route.effort].filter(Boolean).join(" · ");
}

interface RouteDraft {
  readonly engine: EngineId;
  readonly model: string | null;
  readonly customModel: boolean;
  readonly effort: string | null;
  readonly onUnavailable: SlotOverrideUnavailablePolicy;
}

// サーバーは先頭がハイフンのモデル ID を受け付けないため、実在する ID と重ならない。
const CUSTOM_MODEL = "-custom";
const SELECT_CLASS =
  "w-full min-w-0 rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50";
const BUTTON_CLASS =
  "shrink-0 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50";

function sameRoute(
  a: { engine: EngineId; model: string | null; effort: string | null },
  b: { engine: EngineId; model: string | null; effort: string | null },
): boolean {
  return a.engine === b.engine && a.model === b.model && a.effort === b.effort;
}

function SlotRouteForm(props: {
  readonly slot: RoutingSlot;
  readonly initial: ExecutionProfile;
  readonly pinned: boolean;
  readonly initialPolicy: SlotOverrideUnavailablePolicy;
  readonly note: string | null;
  readonly editable: boolean;
  readonly connected: boolean;
  readonly models: SlotModelCatalog;
  readonly onSave: (input: SlotRouteOverrideInput) => void;
  readonly onCancel: () => void;
}) {
  const { initial, initialPolicy } = props;
  const [draft, setDraft] = createSignal<RouteDraft>({
    engine: initial.engine,
    model: initial.model,
    customModel: false,
    effort: initial.effort,
    onUnavailable: initialPolicy,
  });
  const fieldId = (name: string) => `slot-route-${props.slot}-${name}`;
  const engine = createMemo(() => draft().engine);
  createEffect(
    on([engine, () => props.connected], ([target, connected]) => {
      if (connected) props.models.load(target);
    }),
  );

  const loading = () => props.models.pending().includes(engine());
  const failed = () => props.models.catalog()[engine()]?.fetchFailed === true;
  const choices = createMemo(() => choicesFor(props.models.catalog(), engine()));
  const modelIds = createMemo(() => {
    const ids = choices().map(({ id }) => id);
    // 一覧から一時的に消えた保存済みのモデルも選択肢に残す。
    for (const saved of [initial.engine === engine() ? initial.model : null, draft().model])
      if (saved && !draft().customModel && !ids.includes(saved)) ids.push(saved);
    return ids;
  });
  const modelLabel = (id: string) => {
    const known = choices().find((choice) => choice.id === id);
    if (known) return known.label === id ? id : `${known.label} (${id})`;
    return choices().length > 0 ? tr("{p0} (not in the current list)", { p0: id }) : id;
  };
  const model = () => draft().model?.trim() || null;
  const embeddedEffort = () => modelVariant(engine(), model()) !== undefined;
  const offeredEfforts = (target: EngineId, id: string | null) =>
    effortsFor(props.models.catalog(), target, id);
  const effortIds = createMemo(() => {
    const offered = [...offeredEfforts(engine(), model())];
    const current = draft().effort;
    if (current && !offered.includes(current)) offered.push(current);
    return offered;
  });
  const route = () => ({
    engine: engine(),
    model: model(),
    effort: embeddedEffort() ? null : draft().effort,
  });
  const changed = () =>
    !props.pinned || !sameRoute(route(), initial) || draft().onUnavailable !== initialPolicy;
  const input = (): SlotRouteOverrideInput => {
    const next = route();
    const unchanged = sameRoute(next, initial);
    return {
      ...(unchanged && Object.hasOwn(BUILTIN_EXECUTION_PROFILES, initial.id)
        ? { profileId: initial.id }
        : {}),
      ...next,
      source: "user",
      onUnavailable: draft().onUnavailable,
      ...(unchanged && props.note ? { note: props.note } : {}),
    };
  };
  // サーバーと同じ検証を項目ごとに行い、直すべき項目を示す。
  const modelInvalid = createMemo(
    () => !parseSlotRouteOverrideInput({ engine: engine(), model: model() }).ok,
  );
  const effortInvalid = createMemo(
    () => !parseSlotRouteOverrideInput({ engine: engine(), effort: route().effort }).ok,
  );
  const canSave = () =>
    props.editable &&
    changed() &&
    !(draft().customModel && model() === null) &&
    parseSlotRouteOverrideInput(input()).ok;

  const keepEffort = (target: EngineId, id: string | null) => {
    const current = draft().effort;
    return current && offeredEfforts(target, id).includes(current) ? current : null;
  };
  const chooseEngine = (value: string) => {
    const next = ALL_ENGINE_IDS.find((id) => id === value);
    if (!next || next === engine()) return;
    setDraft((prev) => ({
      ...prev,
      engine: next,
      model: null,
      customModel: false,
      effort: keepEffort(next, null),
    }));
  };
  const chooseModel = (value: string) => {
    if (value === CUSTOM_MODEL) {
      setDraft((prev) => ({ ...prev, model: "", customModel: true }));
      return;
    }
    const next = value || null;
    setDraft((prev) => ({
      ...prev,
      model: next,
      customModel: false,
      effort: modelVariant(engine(), next) ? null : keepEffort(engine(), next),
    }));
  };
  const save = () => {
    if (canSave()) props.onSave(input());
  };

  return (
    <fieldset
      data-slot-route-form={props.slot}
      disabled={!props.editable}
      class="mt-1.5 space-y-2 border-t border-zinc-800/80 pt-2"
    >
      <legend class="sr-only">{tr("Pin a route for {p0}", { p0: props.slot })}</legend>
      <div class="grid grid-cols-2 gap-2 text-[10.5px] text-zinc-300">
        <label for={fieldId("engine")} class="min-w-0 space-y-0.5">
          <span class="block">{tr("Engine")}</span>
          <select
            id={fieldId("engine")}
            data-slot-route-engine={props.slot}
            value={engine()}
            disabled={!props.editable}
            onChange={(ev) => chooseEngine(ev.currentTarget.value)}
            class={SELECT_CLASS}
          >
            <For each={ALL_ENGINE_IDS}>
              {(id) => (
                <option value={id} selected={id === engine()}>
                  {ENGINE_META[id].label}
                </option>
              )}
            </For>
          </select>
        </label>
        <label for={fieldId("effort")} class="min-w-0 space-y-0.5">
          <span class="block">{tr("Effort")}</span>
          <select
            id={fieldId("effort")}
            data-slot-route-effort={props.slot}
            value={embeddedEffort() ? "" : (draft().effort ?? "")}
            disabled={!props.editable || embeddedEffort()}
            aria-invalid={effortInvalid()}
            aria-describedby={effortInvalid() ? fieldId("effort-error") : undefined}
            onChange={(ev) => {
              const effort = ev.currentTarget.value || null;
              setDraft((prev) => ({ ...prev, effort }));
            }}
            class={SELECT_CLASS}
          >
            <option value="">
              {embeddedEffort() ? tr("Included in the model") : effortName(null)}
            </option>
            <For each={effortIds()}>
              {(id) => (
                <option value={id} selected={!embeddedEffort() && id === draft().effort}>
                  {effortName(id)}
                </option>
              )}
            </For>
          </select>
        </label>
        <label for={fieldId("model")} class="col-span-2 min-w-0 space-y-0.5">
          <span class="block">{tr("Model")}</span>
          <select
            id={fieldId("model")}
            data-slot-route-model={props.slot}
            value={draft().customModel ? CUSTOM_MODEL : (draft().model ?? "")}
            disabled={!props.editable}
            aria-invalid={!draft().customModel && modelInvalid()}
            aria-describedby={
              !draft().customModel && modelInvalid() ? fieldId("model-error") : undefined
            }
            onChange={(ev) => chooseModel(ev.currentTarget.value)}
            class={SELECT_CLASS}
          >
            <option value="">{defaultModelLabel(props.models.catalog(), engine())}</option>
            <For each={modelIds()}>
              {(id) => (
                <option value={id} selected={!draft().customModel && id === draft().model}>
                  {modelLabel(id)}
                </option>
              )}
            </For>
            <option value={CUSTOM_MODEL}>{tr("Enter a model ID…")}</option>
          </select>
        </label>
        <Show when={draft().customModel}>
          <label for={fieldId("custom-model")} class="col-span-2 min-w-0 space-y-0.5">
            <span class="block">{tr("Model ID")}</span>
            <input
              id={fieldId("custom-model")}
              data-slot-route-custom-model={props.slot}
              type="text"
              autocomplete="off"
              spellcheck={false}
              maxlength={MAX_SLOT_OVERRIDE_MODEL_LENGTH}
              value={draft().model ?? ""}
              disabled={!props.editable}
              aria-invalid={modelInvalid()}
              aria-describedby={modelInvalid() ? fieldId("model-error") : undefined}
              onInput={(ev) => {
                const next = ev.currentTarget.value;
                setDraft((prev) => ({ ...prev, model: next }));
              }}
              class={`${SELECT_CLASS} font-mono`}
            />
          </label>
        </Show>
        <label for={fieldId("unavailable")} class="col-span-2 min-w-0 space-y-0.5">
          <span class="block">{tr("If unavailable")}</span>
          <select
            id={fieldId("unavailable")}
            data-slot-route-unavailable={props.slot}
            value={draft().onUnavailable}
            disabled={!props.editable}
            onChange={(ev) => {
              const onUnavailable = ev.currentTarget.value === "strict" ? "strict" : "fallback";
              setDraft((prev) => ({ ...prev, onUnavailable }));
            }}
            class={SELECT_CLASS}
          >
            <option value="fallback">{tr("Fall back to the preset")}</option>
            <option value="strict">{tr("Stop and report")}</option>
          </select>
        </label>
      </div>
      <Show when={modelInvalid()}>
        <p
          id={fieldId("model-error")}
          role="alert"
          data-slot-route-error="model"
          class="text-[10.5px] text-amber-300"
        >
          {tr(
            "This model ID cannot be saved. Use up to {p0} characters, with no leading hyphen or control characters.",
            { p0: MAX_SLOT_OVERRIDE_MODEL_LENGTH },
          )}
        </p>
      </Show>
      <Show when={effortInvalid()}>
        <p
          id={fieldId("effort-error")}
          role="alert"
          data-slot-route-error="effort"
          class="text-[10.5px] text-amber-300"
        >
          {tr(
            "This effort cannot be saved. Use up to {p0} characters, with no leading hyphen or control characters.",
            { p0: MAX_SLOT_OVERRIDE_EFFORT_LENGTH },
          )}
        </p>
      </Show>
      <Show when={loading() || failed()}>
        <p role="status" class="text-[10.5px] text-zinc-400">
          <Show when={!loading()} fallback={tr("Loading models…")}>
            {tr("Could not load models.")}{" "}
            <button
              type="button"
              disabled={!props.connected}
              onClick={() => props.models.load(engine(), true)}
              class="text-sky-300 underline disabled:opacity-50"
            >
              {tr("Retry")}
            </button>
          </Show>
        </p>
      </Show>
      <div class="flex justify-end gap-1.5">
        <button type="button" onClick={() => props.onCancel()} class={BUTTON_CLASS}>
          {tr("Cancel")}
        </button>
        <button
          type="button"
          data-save-slot-route={props.slot}
          disabled={!canSave()}
          onClick={save}
          class="shrink-0 rounded bg-sky-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
        >
          {tr("Save")}
        </button>
      </div>
    </fieldset>
  );
}

export function SlotRouteEditor(props: {
  readonly project: Project;
  readonly editable: boolean;
  readonly connected: boolean;
  readonly models: SlotModelCatalog;
  readonly onUpdate: (slot: RoutingSlot, input: SlotRouteOverrideInput | null) => void;
}) {
  const [editing, setEditing] = createSignal<RoutingSlot | null>(null);
  createEffect(
    on(
      () => props.project.id,
      () => setEditing(null),
      { defer: true },
    ),
  );
  // 固定を外したときに使われる、プリセット本来の先頭候補。
  const presetRoutes = createMemo(
    () =>
      new Map(
        previewProjectRoutingSlots({
          preset: props.project.routingPreset ?? "balanced",
          defaultWorkerEngine: props.project.defaultWorkerEngine,
          requireIndependentReview: props.project.requireIndependentReview !== false,
        }).map((entry) => [entry.slot, entry.resolved]),
      ),
  );

  return (
    <section
      aria-label={tr("Engine and model by task type")}
      data-slot-route-editor="true"
      class="space-y-1.5"
    >
      <div>
        <h4 class="text-[10.5px] font-medium text-zinc-300">
          {tr("Engine and model by task type")}
        </h4>
        <p class="text-[10px] text-zinc-400">
          {tr("Pin a specific model for a task type. The rest follow the preset.")}
        </p>
      </div>
      <For each={ALL_ROUTING_SLOTS}>
        {(slot) => {
          const pin = createMemo(() => resolveSlotPin(slot, props.project));
          const initial = () => pin()?.profile ?? presetRoutes().get(slot) ?? null;
          return (
            <div
              data-slot-route-row={slot}
              class="rounded border border-zinc-800/80 bg-zinc-950/70 px-2 py-1.5 text-[11px]"
            >
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="font-mono font-semibold text-zinc-200">{slot}</div>
                  <Show
                    when={pin()}
                    fallback={
                      <div class="break-words text-[10.5px] text-zinc-400">
                        {tr("Preset")}
                        <Show when={presetRoutes().get(slot)}>
                          {(route) => (
                            <span class="font-mono">{` · ${formatSlotRoute(route())}`}</span>
                          )}
                        </Show>
                      </div>
                    }
                  >
                    {(active) => (
                      <div class="break-words text-[10.5px]">
                        <span class="font-mono text-sky-300">
                          {formatSlotRoute(active().profile)}
                        </span>
                        <Show when={active().onUnavailable === "strict"}>
                          <span class="ml-1.5 text-amber-300">{tr("Stops if unavailable")}</span>
                        </Show>
                      </div>
                    )}
                  </Show>
                </div>
                <div class="flex shrink-0 gap-1">
                  <button
                    type="button"
                    data-edit-slot-route={slot}
                    aria-label={tr("Edit {p0} route", { p0: slot })}
                    aria-expanded={editing() === slot}
                    disabled={!props.editable}
                    onClick={() => setEditing((prev) => (prev === slot ? null : slot))}
                    class={BUTTON_CLASS}
                  >
                    {tr("Edit")}
                  </button>
                  <Show when={pin()}>
                    <button
                      type="button"
                      data-reset-slot-route={slot}
                      aria-label={tr("Reset {p0} to the preset", { p0: slot })}
                      disabled={!props.editable}
                      onClick={() => {
                        if (!props.editable) return;
                        setEditing((prev) => (prev === slot ? null : prev));
                        props.onUpdate(slot, null);
                      }}
                      class={BUTTON_CLASS}
                    >
                      {tr("Reset")}
                    </button>
                  </Show>
                </div>
              </div>
              <Show when={editing() === slot && initial()}>
                <SlotRouteForm
                  slot={slot}
                  initial={initial() as ExecutionProfile}
                  pinned={pin() !== null}
                  initialPolicy={pin()?.onUnavailable ?? "fallback"}
                  note={props.project.slotRouteOverrides?.[slot]?.note ?? null}
                  editable={props.editable}
                  connected={props.connected}
                  models={props.models}
                  onSave={(input) => {
                    setEditing(null);
                    props.onUpdate(slot, input);
                  }}
                  onCancel={() => setEditing(null)}
                />
              </Show>
            </div>
          );
        }}
      </For>
    </section>
  );
}
