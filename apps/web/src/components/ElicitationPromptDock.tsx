import {
  authorizeElicitationResolution,
  type Elicitation,
  type ElicitationAction,
  type ElicitationResponseContent,
  type ElicitationSourceKind,
  type ElicitationStringFormat,
  LOCAL_AUTH_CONTEXT,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import { Check, ChevronLeft, ChevronRight, Eye, EyeOff, MessageSquare, ShieldAlert } from "lucide";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import {
  buildElicitationAcceptPayload,
  buildElicitationSteps,
  type ElicitationBooleanStep,
  type ElicitationDraftManager,
  type ElicitationDraftState,
  type ElicitationMultiSelectStep,
  type ElicitationNumberStep,
  type ElicitationSingleSelectStep,
  type ElicitationTextStep,
  isElicitationStepAnswered,
} from "../elicitation-form.js";
import { Icon } from "./Icon.js";
import { UntrustedBadge } from "./subscription-meta.js";

export interface ResolveElicitationDockInput {
  readonly elicitationId: string;
  readonly action: ElicitationAction;
  readonly content?: ElicitationResponseContent;
}

export interface ElicitationPromptDockProps {
  readonly elicitations: readonly Elicitation[];
  readonly draftManager: ElicitationDraftManager;
  readonly authContext?: RemoteAuthContext | undefined;
  readonly isConnected: boolean;
  readonly isSubmitting?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly onResolve: (input: ResolveElicitationDockInput) => void;
}

function sourceBadgeLabel(kind: ElicitationSourceKind): string {
  switch (kind) {
    case "ask_user_question":
    case "user_input":
      return "Question";
    case "mcp_elicitation":
      return "MCP Input";
    case "dialog":
      return "Confirmation";
    case "other":
      return "Input Request";
  }
}

function inputTypeForFormat(format: ElicitationStringFormat | null): string {
  switch (format) {
    case "email":
      return "email";
    case "uri":
      return "url";
    case "date":
      return "date";
    case "date-time":
      return "datetime-local";
    case null:
      return "text";
  }
}

function formatCountdownSeconds(autoResolutionAt: number | null, nowMs: number): string | null {
  if (autoResolutionAt === null || !Number.isFinite(autoResolutionAt)) {
    return null;
  }
  const remainingSec = Math.max(0, Math.ceil((autoResolutionAt - nowMs) / 1_000));
  if (remainingSec >= 60) {
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    return `${mins}m ${String(secs).padStart(2, "0")}s`;
  }
  return `${remainingSec}s`;
}

export function ElicitationPromptDock(props: ElicitationPromptDockProps) {
  const active = createMemo<Elicitation | undefined>(() => props.elicitations[0]);
  const queueCount = () => props.elicitations.length;
  const steps = createMemo(() => {
    const current = active();
    return current ? buildElicitationSteps(current.requestedSchema) : [];
  });

  const [draftVersion, setDraftVersion] = createSignal(0);
  const [showValidation, setShowValidation] = createSignal(false);
  const [revealedSecrets, setRevealedSecrets] = createSignal<Record<string, boolean>>({});

  // Reset secret reveal toggles and validation display whenever the active elicitation changes,
  // and purge any secret drafts on unmount (`INV-ELC-002`).
  createEffect(() => {
    const current = active();
    setShowValidation(false);
    setRevealedSecrets({});
    const pendingSet = new Set(props.elicitations.map((e) => e.id));
    props.draftManager.retainOnly(pendingSet);
    if (current?.hasSecretField) {
      const secretId = current.id;
      onCleanup(() => {
        props.draftManager.purge(secretId);
      });
    }
  });

  const currentDraft = createMemo<ElicitationDraftState | null>(() => {
    draftVersion();
    const current = active();
    if (!current) {
      return null;
    }
    return props.draftManager.get(current.id, steps());
  });

  const updateDraft = (updater: (prev: ElicitationDraftState) => ElicitationDraftState) => {
    const current = active();
    const prev = currentDraft();
    if (!current || !prev) {
      return;
    }
    props.draftManager.set(current.id, updater(prev));
    setDraftVersion((v) => v + 1);
  };

  const activeStepIndex = createMemo(() => {
    const d = currentDraft();
    const total = steps().length;
    if (!d || total === 0) {
      return 0;
    }
    return Math.min(Math.max(0, d.activeStepIndex), total - 1);
  });

  const currentStep = createMemo(() => steps()[activeStepIndex()]);

  const builtPayload = createMemo(() => {
    const current = active();
    const d = currentDraft();
    if (!current || !d) {
      return null;
    }
    return buildElicitationAcceptPayload(current.requestedSchema, steps(), d);
  });

  const authScope = () => {
    const ctx = props.authContext ?? LOCAL_AUTH_CONTEXT;
    return ctx.mode === "local" ? "local" : ctx.scope;
  };

  const acceptAuth = createMemo(() => {
    const current = active();
    const payload = builtPayload();
    if (!current) {
      return { allowed: true as const };
    }
    return authorizeElicitationResolution({
      scope: authScope(),
      trustLevel: current.trustLevel,
      hasSecretField: current.hasSecretField,
      sourceKind: current.sourceKind,
      action: "accept",
      containsFreeformInput: current.hasFreeformField || Boolean(payload?.containsFreeform),
    });
  });

  const declineAuth = createMemo(() => {
    const current = active();
    if (!current) {
      return { allowed: true as const };
    }
    return authorizeElicitationResolution({
      scope: authScope(),
      trustLevel: current.trustLevel,
      hasSecretField: current.hasSecretField,
      sourceKind: current.sourceKind,
      action: "decline",
      containsFreeformInput: false,
    });
  });

  const countdownLabel = createMemo(() => {
    const current = active();
    if (!current) {
      return null;
    }
    return formatCountdownSeconds(current.autoResolutionAt, props.nowMs ?? Date.now());
  });

  const controlsLocked = () =>
    !props.isConnected || Boolean(props.isSubmitting) || !acceptAuth().allowed;

  const handleAccept = () => {
    const current = active();
    const payload = builtPayload();
    if (!current || !payload || !props.isConnected || props.isSubmitting || !acceptAuth().allowed) {
      return;
    }
    if (!payload.valid) {
      setShowValidation(true);
      const firstErrIdx = steps().findIndex((s) => Boolean(payload.errorsByStepKey[s.key]));
      if (firstErrIdx >= 0 && firstErrIdx !== activeStepIndex()) {
        updateDraft((prev) => ({ ...prev, activeStepIndex: firstErrIdx }));
      }
      return;
    }
    setShowValidation(false);
    props.onResolve({
      elicitationId: current.id,
      action: "accept",
      content: payload.content,
    });
    if (current.hasSecretField) {
      props.draftManager.purge(current.id);
    }
  };

  const handleDecline = () => {
    const current = active();
    if (!current || !props.isConnected || props.isSubmitting || !declineAuth().allowed) {
      return;
    }
    props.onResolve({
      elicitationId: current.id,
      action: "decline",
    });
    if (current.hasSecretField) {
      props.draftManager.purge(current.id);
    }
  };

  const handleCancel = () => {
    const current = active();
    if (!current || !props.isConnected || props.isSubmitting || !declineAuth().allowed) {
      return;
    }
    props.onResolve({
      elicitationId: current.id,
      action: "cancel",
    });
    if (current.hasSecretField) {
      props.draftManager.purge(current.id);
    }
  };

  const handleDockKeyDown = (ev: KeyboardEvent) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      handleAccept();
    }
  };

  const renderSingleSelect = (step: ElicitationSingleSelectStep) => {
    const selectedValue = () => currentDraft()?.singleByKey[step.key] ?? "";
    const usingCustom = () =>
      step.companion?.role === "custom_answer" && currentDraft()?.useCustomByKey[step.key] === true;
    const companionText = () => currentDraft()?.companionTextByKey[step.key] ?? "";

    return (
      <div class="space-y-2">
        <fieldset aria-label={step.label} class="space-y-1.5">
          <For each={step.options}>
            {(opt) => {
              const isSelected = () => !usingCustom() && selectedValue() === opt.const;
              return (
                <button
                  type="button"
                  aria-pressed={isSelected()}
                  data-elicitation-option={opt.const}
                  disabled={controlsLocked()}
                  onClick={() => {
                    updateDraft((prev) => {
                      const nextSingle = { ...prev.singleByKey };
                      const nextUseCustom = { ...prev.useCustomByKey, [step.key]: false };
                      if (
                        !step.required &&
                        !prev.useCustomByKey[step.key] &&
                        nextSingle[step.key] === opt.const
                      ) {
                        delete nextSingle[step.key];
                      } else {
                        nextSingle[step.key] = opt.const;
                      }
                      return {
                        ...prev,
                        singleByKey: nextSingle,
                        useCustomByKey: nextUseCustom,
                      };
                    });
                  }}
                  class={`flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                    isSelected()
                      ? "border-sky-500/70 bg-sky-500/15 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950/70 text-zinc-200 hover:border-zinc-700 hover:bg-zinc-900/80"
                  }`}
                >
                  <div class="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      class={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                        isSelected()
                          ? "border-sky-400 bg-sky-500 text-zinc-950"
                          : "border-zinc-600 bg-zinc-900"
                      }`}
                    >
                      <Show when={isSelected()}>
                        <span class="h-1.5 w-1.5 rounded-full bg-white" />
                      </Show>
                    </span>
                    <span class="text-[12.5px] font-medium">{opt.title}</span>
                  </div>
                  <Show when={opt.description}>
                    {(desc) => (
                      <span class="pl-6 text-[11.5px] leading-snug text-zinc-400">{desc()}</span>
                    )}
                  </Show>
                  <Show when={opt.preview}>
                    {(preview) => (
                      <pre
                        data-elicitation-preview="true"
                        class="ap-scroll mt-1 ml-6 max-h-36 overflow-auto rounded border border-zinc-800/90 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] text-zinc-300"
                      >
                        {preview()}
                      </pre>
                    )}
                  </Show>
                </button>
              );
            }}
          </For>

          <Show when={step.companion?.role === "custom_answer" && step.companion}>
            {(comp) => (
              <div
                class={`rounded-lg border px-3 py-2 transition-colors ${
                  usingCustom()
                    ? "border-sky-500/70 bg-sky-500/15"
                    : "border-zinc-800 bg-zinc-950/70 hover:border-zinc-700"
                }`}
              >
                <button
                  type="button"
                  aria-pressed={usingCustom()}
                  data-elicitation-custom-toggle={step.key}
                  disabled={controlsLocked()}
                  onClick={() => {
                    updateDraft((prev) => ({
                      ...prev,
                      useCustomByKey: { ...prev.useCustomByKey, [step.key]: true },
                    }));
                  }}
                  class="flex w-full items-center gap-2 text-left disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    class={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                      usingCustom()
                        ? "border-sky-400 bg-sky-500 text-zinc-950"
                        : "border-zinc-600 bg-zinc-900"
                    }`}
                  >
                    <Show when={usingCustom()}>
                      <span class="h-1.5 w-1.5 rounded-full bg-white" />
                    </Show>
                  </span>
                  <span class="text-[12.5px] font-medium text-zinc-100">{comp().label}…</span>
                </button>
                <Show when={usingCustom()}>
                  <div class="mt-2 pl-6">
                    <input
                      type="text"
                      aria-label={comp().label}
                      data-elicitation-custom-input={step.key}
                      placeholder={comp().description ?? "Type your own answer…"}
                      maxLength={comp().maxLength ?? undefined}
                      disabled={controlsLocked()}
                      value={companionText()}
                      onInput={(ev) => {
                        const val = ev.currentTarget.value;
                        updateDraft((prev) => ({
                          ...prev,
                          companionTextByKey: { ...prev.companionTextByKey, [step.key]: val },
                        }));
                      }}
                      class="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-[12.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                    />
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </fieldset>

        <Show when={step.companion?.role === "user_note" && step.companion}>
          {(comp) => (
            <div class="pt-1">
              <label class="block space-y-1">
                <span class="block text-[11px] font-medium text-zinc-400">
                  {comp().label}
                  {comp().required ? " *" : " (optional)"}
                </span>
                <input
                  type="text"
                  aria-label={comp().label}
                  data-elicitation-note-input={step.key}
                  placeholder={comp().description ?? "Add an optional note…"}
                  maxLength={comp().maxLength ?? undefined}
                  disabled={controlsLocked()}
                  value={companionText()}
                  onInput={(ev) => {
                    const val = ev.currentTarget.value;
                    updateDraft((prev) => ({
                      ...prev,
                      companionTextByKey: { ...prev.companionTextByKey, [step.key]: val },
                    }));
                  }}
                  class="w-full rounded border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                />
              </label>
            </div>
          )}
        </Show>
      </div>
    );
  };

  const renderMultiSelect = (step: ElicitationMultiSelectStep) => {
    const selectedList = () => currentDraft()?.multiByKey[step.key] ?? [];
    const usingCustom = () =>
      step.companion?.role === "custom_answer" && currentDraft()?.useCustomByKey[step.key] === true;
    const companionText = () => currentDraft()?.companionTextByKey[step.key] ?? "";

    return (
      <div class="space-y-2">
        <fieldset aria-label={step.label} class="space-y-1.5">
          <For each={step.options}>
            {(opt) => {
              const isChecked = () => selectedList().includes(opt.const);
              return (
                <button
                  type="button"
                  aria-pressed={isChecked()}
                  data-elicitation-option={opt.const}
                  disabled={controlsLocked()}
                  onClick={() => {
                    updateDraft((prev) => {
                      const current = prev.multiByKey[step.key] ?? [];
                      const exists = current.includes(opt.const);
                      if (!exists && step.maxItems !== null && current.length >= step.maxItems) {
                        return prev;
                      }
                      const nextList = exists
                        ? current.filter((v) => v !== opt.const)
                        : [...current, opt.const];
                      return {
                        ...prev,
                        multiByKey: { ...prev.multiByKey, [step.key]: nextList },
                      };
                    });
                  }}
                  class={`flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                    isChecked()
                      ? "border-sky-500/70 bg-sky-500/15 text-zinc-100"
                      : "border-zinc-800 bg-zinc-950/70 text-zinc-200 hover:border-zinc-700 hover:bg-zinc-900/80"
                  }`}
                >
                  <div class="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      class={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                        isChecked()
                          ? "border-sky-400 bg-sky-500 text-white"
                          : "border-zinc-600 bg-zinc-900"
                      }`}
                    >
                      <Show when={isChecked()}>
                        <Icon name={Check} size={11} />
                      </Show>
                    </span>
                    <span class="text-[12.5px] font-medium">{opt.title}</span>
                  </div>
                  <Show when={opt.description}>
                    {(desc) => (
                      <span class="pl-6 text-[11.5px] leading-snug text-zinc-400">{desc()}</span>
                    )}
                  </Show>
                  <Show when={opt.preview}>
                    {(preview) => (
                      <pre
                        data-elicitation-preview="true"
                        class="ap-scroll mt-1 ml-6 max-h-36 overflow-auto rounded border border-zinc-800/90 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] text-zinc-300"
                      >
                        {preview()}
                      </pre>
                    )}
                  </Show>
                </button>
              );
            }}
          </For>

          <Show when={step.companion?.role === "custom_answer" && step.companion}>
            {(comp) => (
              <div
                class={`rounded-lg border px-3 py-2 transition-colors ${
                  usingCustom()
                    ? "border-sky-500/70 bg-sky-500/15"
                    : "border-zinc-800 bg-zinc-950/70 hover:border-zinc-700"
                }`}
              >
                <button
                  type="button"
                  aria-pressed={usingCustom()}
                  data-elicitation-custom-toggle={step.key}
                  disabled={controlsLocked()}
                  onClick={() => {
                    updateDraft((prev) => ({
                      ...prev,
                      useCustomByKey: {
                        ...prev.useCustomByKey,
                        [step.key]: !prev.useCustomByKey[step.key],
                      },
                    }));
                  }}
                  class="flex w-full items-center gap-2 text-left disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    class={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      usingCustom()
                        ? "border-sky-400 bg-sky-500 text-white"
                        : "border-zinc-600 bg-zinc-900"
                    }`}
                  >
                    <Show when={usingCustom()}>
                      <Icon name={Check} size={11} />
                    </Show>
                  </span>
                  <span class="text-[12.5px] font-medium text-zinc-100">{comp().label}…</span>
                </button>
                <Show when={usingCustom()}>
                  <div class="mt-2 pl-6">
                    <input
                      type="text"
                      aria-label={comp().label}
                      data-elicitation-custom-input={step.key}
                      placeholder={comp().description ?? "Type your own answer…"}
                      maxLength={comp().maxLength ?? undefined}
                      disabled={controlsLocked()}
                      value={companionText()}
                      onInput={(ev) => {
                        const val = ev.currentTarget.value;
                        updateDraft((prev) => ({
                          ...prev,
                          companionTextByKey: { ...prev.companionTextByKey, [step.key]: val },
                        }));
                      }}
                      class="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-[12.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                    />
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </fieldset>

        <Show when={step.companion?.role === "user_note" && step.companion}>
          {(comp) => (
            <label class="block space-y-1 pt-1">
              <span class="block text-[11px] font-medium text-zinc-400">
                {comp().label}
                {comp().required ? " *" : " (optional)"}
              </span>
              <input
                type="text"
                aria-label={comp().label}
                data-elicitation-note-input={step.key}
                placeholder={comp().description ?? "Add an optional note…"}
                maxLength={comp().maxLength ?? undefined}
                disabled={controlsLocked()}
                value={companionText()}
                onInput={(ev) => {
                  const val = ev.currentTarget.value;
                  updateDraft((prev) => ({
                    ...prev,
                    companionTextByKey: { ...prev.companionTextByKey, [step.key]: val },
                  }));
                }}
                class="w-full rounded border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
              />
            </label>
          )}
        </Show>
      </div>
    );
  };

  const renderTextInput = (step: ElicitationTextStep) => {
    const isRevealed = () => revealedSecrets()[step.key] === true;
    const inputType = () =>
      step.isSecret && !isRevealed() ? "password" : inputTypeForFormat(step.format);
    const value = () => currentDraft()?.textByKey[step.key] ?? "";

    return (
      <div class="space-y-1.5">
        <div class="relative flex items-center gap-1.5">
          <input
            type={inputType()}
            aria-label={step.label}
            data-elicitation-input={step.key}
            data-secret-field={step.isSecret ? "true" : undefined}
            autocomplete="off"
            spellcheck={step.isSecret ? false : undefined}
            maxLength={step.maxLength ?? undefined}
            disabled={controlsLocked()}
            value={value()}
            placeholder={
              step.isSecret
                ? "Secret value (never saved to disk)"
                : step.format
                  ? `Enter ${step.format}…`
                  : "Enter response…"
            }
            onInput={(ev) => {
              const nextVal = ev.currentTarget.value;
              updateDraft((prev) => ({
                ...prev,
                textByKey: { ...prev.textByKey, [step.key]: nextVal },
              }));
            }}
            class="w-full rounded-lg border border-zinc-700/90 bg-zinc-950 px-3 py-2 text-[12.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
          />
          <Show when={step.isSecret}>
            <button
              type="button"
              aria-label={isRevealed() ? "Hide secret value" : "Show secret value"}
              disabled={controlsLocked()}
              onClick={() =>
                setRevealedSecrets((prev) => ({ ...prev, [step.key]: !prev[step.key] }))
              }
              class="shrink-0 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2.5 py-2 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
            >
              <Show when={isRevealed()} fallback={<Icon name={Eye} size={15} />}>
                <Icon name={EyeOff} size={15} />
              </Show>
            </button>
          </Show>
        </div>
        <Show when={step.isSecret}>
          <p class="text-[11px] text-amber-300/90">
            Sent once in memory to the active agent process and stored only as [REDACTED].
          </p>
        </Show>
      </div>
    );
  };

  const renderNumberInput = (step: ElicitationNumberStep) => {
    const isRevealed = () => revealedSecrets()[step.key] === true;
    const value = () => currentDraft()?.numberByKey[step.key] ?? "";
    if (step.isSecret) {
      return (
        <div class="space-y-1.5">
          <div class="relative flex items-center gap-1.5">
            <input
              type={isRevealed() ? "text" : "password"}
              inputMode={step.integer ? "numeric" : "decimal"}
              aria-label={step.label}
              data-elicitation-input={step.key}
              data-secret-field="true"
              autocomplete="off"
              spellcheck={false}
              disabled={controlsLocked()}
              value={value()}
              placeholder={
                step.integer
                  ? "Secret integer (never saved to disk)"
                  : "Secret number (never saved to disk)"
              }
              onInput={(ev) => {
                const nextVal = ev.currentTarget.value;
                updateDraft((prev) => ({
                  ...prev,
                  numberByKey: { ...prev.numberByKey, [step.key]: nextVal },
                }));
              }}
              class="w-full rounded-lg border border-zinc-700/90 bg-zinc-950 px-3 py-2 text-[12.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
            />
            <button
              type="button"
              aria-label={isRevealed() ? "Hide secret value" : "Show secret value"}
              disabled={controlsLocked()}
              onClick={() =>
                setRevealedSecrets((prev) => ({ ...prev, [step.key]: !prev[step.key] }))
              }
              class="shrink-0 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2.5 py-2 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
            >
              <Show when={isRevealed()} fallback={<Icon name={Eye} size={15} />}>
                <Icon name={EyeOff} size={15} />
              </Show>
            </button>
          </div>
          <p class="text-[11px] text-amber-300/90">
            Sent once in memory to the active agent process and stored only as [REDACTED].
          </p>
        </div>
      );
    }
    return (
      <input
        type="number"
        aria-label={step.label}
        data-elicitation-input={step.key}
        step={step.integer ? "1" : "any"}
        min={step.minimum ?? undefined}
        max={step.maximum ?? undefined}
        disabled={controlsLocked()}
        value={value()}
        placeholder={step.integer ? "Enter integer…" : "Enter number…"}
        onInput={(ev) => {
          const nextVal = ev.currentTarget.value;
          updateDraft((prev) => ({
            ...prev,
            numberByKey: { ...prev.numberByKey, [step.key]: nextVal },
          }));
        }}
        class="w-full rounded-lg border border-zinc-700/90 bg-zinc-950 px-3 py-2 text-[12.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
      />
    );
  };

  const renderBooleanInput = (step: ElicitationBooleanStep) => {
    const checked = () => currentDraft()?.booleanByKey[step.key] ?? step.defaultValue;
    return (
      <label class="flex cursor-pointer items-center gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2.5 text-[12.5px] text-zinc-100 select-none hover:border-zinc-700">
        <input
          type="checkbox"
          aria-label={step.label}
          data-elicitation-input={step.key}
          checked={checked()}
          disabled={controlsLocked()}
          onChange={(ev) => {
            const nextVal = ev.currentTarget.checked;
            updateDraft((prev) => ({
              ...prev,
              booleanByKey: { ...prev.booleanByKey, [step.key]: nextVal },
            }));
          }}
          class="h-4 w-4 rounded border-zinc-600 bg-zinc-900 accent-sky-500"
        />
        <span>{step.label}</span>
      </label>
    );
  };

  return (
    <Show when={active()}>
      {(elicit) => (
        <section
          tabindex="-1"
          aria-label="Agent question"
          data-elicitation-dock={elicit().id}
          data-elicitation-delivery={elicit().delivery}
          data-elicitation-trust={elicit().trustLevel}
          onKeyDown={handleDockKeyDown}
          class="mx-auto mb-2.5 w-full max-w-3xl rounded-xl border border-sky-500/35 bg-zinc-900/95 p-3.5 shadow-lg space-y-3"
        >
          {/* Header badges */}
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="inline-flex items-center gap-1.5 rounded-md bg-sky-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold uppercase text-sky-300">
                <Icon name={MessageSquare} size={13} />
                {sourceBadgeLabel(elicit().sourceKind)}
              </span>
              <Show when={elicit().delivery === "async"}>
                <span
                  data-elicitation-async="true"
                  class="rounded-full border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 font-mono text-[10px] text-indigo-200"
                >
                  Non-blocking (async)
                </span>
              </Show>
              <Show when={elicit().trustLevel === "untrusted"}>
                <UntrustedBadge title="Triggered from untrusted external input" />
              </Show>
              <Show when={queueCount() > 1}>
                <span
                  data-elicitation-queue-count={queueCount()}
                  class="rounded-full border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-300"
                >
                  1 / {queueCount()} pending
                </span>
              </Show>
            </div>
            <Show when={countdownLabel()}>
              {(remaining) => (
                <span
                  data-elicitation-countdown="true"
                  class="rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] text-amber-200"
                >
                  Auto-resolves in {remaining()}
                </span>
              )}
            </Show>
          </div>

          {/* Untrusted security notice */}
          <Show when={elicit().trustLevel === "untrusted"}>
            <div
              role="note"
              data-elicitation-untrusted-warning="true"
              class="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/45 px-2.5 py-2 text-[11.5px] text-amber-100"
            >
              <Icon name={ShieldAlert} size={15} class="mt-0.5 shrink-0 text-amber-300" />
              <span>
                External untrusted turn — verify before answering. Free-form and secret requests are
                automatically blocked on untrusted threads.
              </span>
            </div>
          </Show>

          {/* Prompt message */}
          <Show when={elicit().message}>
            <p class="text-[13.5px] font-semibold leading-snug text-zinc-100">{elicit().message}</p>
          </Show>

          {/* Multi-question stepper tabs (2+ questions) */}
          <Show when={steps().length > 1}>
            <div
              role="tablist"
              aria-label="Question steps"
              class="flex flex-wrap items-center gap-1.5 border-b border-zinc-800 pb-2"
            >
              <For each={steps()}>
                {(step, idx) => {
                  const isCurrent = () => activeStepIndex() === idx();
                  const answered = () => {
                    const d = currentDraft();
                    return d ? isElicitationStepAnswered(step, d) : false;
                  };
                  const hasErr = () =>
                    showValidation() && Boolean(builtPayload()?.errorsByStepKey[step.key]);
                  return (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isCurrent()}
                      data-elicitation-step-tab={step.key}
                      onClick={() => updateDraft((prev) => ({ ...prev, activeStepIndex: idx() }))}
                      class={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                        isCurrent()
                          ? "border-sky-500/60 bg-sky-500/20 text-sky-100"
                          : hasErr()
                            ? "border-rose-500/50 bg-rose-500/15 text-rose-200"
                            : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      <span>{step.label}</span>
                      <Show when={answered()}>
                        <span aria-hidden="true" class="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>

          {/* Active step body */}
          <Show
            when={currentStep()}
            keyed
            fallback={
              <p class="text-xs text-zinc-400">Confirm to continue or skip this request.</p>
            }
          >
            {(step) => (
              <div class="space-y-2" data-elicitation-step={step.key}>
                <Show
                  when={
                    step.kind !== "boolean" &&
                    (steps().length > 1 || step.label !== elicit().message)
                  }
                >
                  <div>
                    <div class="flex items-center gap-1.5 text-[12.5px] font-semibold text-zinc-100">
                      <span>{step.label}</span>
                      <Show when={step.required}>
                        <span class="text-amber-300" aria-hidden="true">
                          *
                        </span>
                      </Show>
                    </div>
                    <Show when={step.description}>
                      {(desc) => <p class="mt-0.5 text-[11.5px] text-zinc-400">{desc()}</p>}
                    </Show>
                  </div>
                </Show>

                <Switch>
                  <Match when={step.kind === "single_select" ? step : false} keyed>
                    {(s) => renderSingleSelect(s)}
                  </Match>
                  <Match when={step.kind === "multi_select" ? step : false} keyed>
                    {(s) => renderMultiSelect(s)}
                  </Match>
                  <Match when={step.kind === "text" ? step : false} keyed>
                    {(s) => renderTextInput(s)}
                  </Match>
                  <Match when={step.kind === "number" ? step : false} keyed>
                    {(s) => renderNumberInput(s)}
                  </Match>
                  <Match when={step.kind === "boolean" ? step : false} keyed>
                    {(s) => renderBooleanInput(s)}
                  </Match>
                </Switch>

                <Show when={showValidation() && builtPayload()?.errorsByStepKey[step.key]}>
                  {(err) => (
                    <p role="alert" data-elicitation-error={step.key} class="text-xs text-rose-300">
                      {err()}
                    </p>
                  )}
                </Show>
              </div>
            )}
          </Show>

          <Show
            when={
              showValidation() &&
              builtPayload()?.summaryError &&
              !(currentStep() && builtPayload()?.errorsByStepKey[currentStep()?.key ?? ""])
            }
          >
            {(err) => (
              <p role="alert" class="text-xs text-rose-300">
                {err()}
              </p>
            )}
          </Show>

          {/* Remote supervisor restriction notice */}
          <Show when={!acceptAuth().allowed}>
            <p
              role="note"
              data-elicitation-supervisor-blocked="true"
              class="text-[11.5px] text-amber-300"
            >
              {!acceptAuth().allowed ? (acceptAuth() as { reason: string }).reason : ""}
            </p>
          </Show>

          {/* Footer actions */}
          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2.5">
            <div class="flex items-center gap-1.5">
              <Show when={steps().length > 1}>
                <button
                  type="button"
                  aria-label="Previous question"
                  disabled={activeStepIndex() <= 0}
                  onClick={() =>
                    updateDraft((prev) => ({
                      ...prev,
                      activeStepIndex: Math.max(0, activeStepIndex() - 1),
                    }))
                  }
                  class="inline-flex items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
                >
                  <Icon name={ChevronLeft} size={14} /> Prev
                </button>
                <button
                  type="button"
                  aria-label="Next question"
                  disabled={activeStepIndex() >= steps().length - 1}
                  onClick={() =>
                    updateDraft((prev) => ({
                      ...prev,
                      activeStepIndex: Math.min(steps().length - 1, activeStepIndex() + 1),
                    }))
                  }
                  class="inline-flex items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
                >
                  Next <Icon name={ChevronRight} size={14} />
                </button>
              </Show>
            </div>

            <div class="flex items-center gap-2">
              <button
                type="button"
                data-elicitation-action="cancel"
                disabled={
                  !props.isConnected || Boolean(props.isSubmitting) || !declineAuth().allowed
                }
                onClick={handleCancel}
                class="rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                data-elicitation-action="decline"
                disabled={
                  !props.isConnected || Boolean(props.isSubmitting) || !declineAuth().allowed
                }
                onClick={handleDecline}
                class="rounded-lg border border-zinc-700 bg-zinc-800/90 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-700 disabled:opacity-50"
              >
                Skip
              </button>
              <button
                type="button"
                data-elicitation-action="accept"
                disabled={controlsLocked()}
                onClick={handleAccept}
                class="rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-sky-500 disabled:opacity-50"
              >
                {props.isSubmitting ? "Submitting…" : "Submit"}
              </button>
            </div>
          </div>
        </section>
      )}
    </Show>
  );
}
