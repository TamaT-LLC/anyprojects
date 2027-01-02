import type { EngineCommandOption } from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  applyComposerCommandToDraft,
  buildComposerCommandOptions,
  type ComposerCommandOption,
  extractLeadingTriggerQuery,
  filterComposerCommandOptions,
  prioritizeRecentCommands,
} from "../../command-options.js";
import { composerEnterAction, handleComposerEnterKeyDown } from "../../composer-input.js";
import { t as tr } from "../../i18n/index.js";
import { getLiveSlashValidationError, matchLeadingSlashCommand } from "../../slash-commands.js";
import { Button } from "../ui/index.js";
import {
  applyBoundedRecordUpdate,
  applySlashCommandToDraft,
  MAX_CACHED_COMMAND_CATALOG_KEYS,
  resolveDraftRepository,
  stripLeadingSlashCommand,
  touchLruKeyOrder,
} from "./timeline-helpers.js";
import type { TimelineModel } from "./timeline-model.js";
import type { ChatTimelineProps } from "./timeline-props.js";

const commandSourceLabels: Record<ComposerCommandOption["source"], string> = {
  get workspace() {
    return tr("Workspace");
  },
  get project() {
    return tr("Project");
  },
  get user() {
    return tr("User");
  },
  get session() {
    return tr("Session");
  },
  get builtin() {
    return tr("Built-in");
  },
};

const commandCategoryLabels: Record<ComposerCommandOption["category"], string> = {
  get workspace() {
    return tr("Workspace");
  },
  get skill() {
    return tr("Skill");
  },
  get command() {
    return tr("Command");
  },
};

function CommandSurface(props: { sheet: boolean; close: () => void; children: JSX.Element }) {
  let dialog!: HTMLDialogElement;
  onMount(() => {
    if (!props.sheet) return;
    dialog.showModal();
    onCleanup(() => dialog.close());
  });
  return (
    <Show when={props.sheet} fallback={props.children}>
      <dialog
        ref={dialog}
        class="ap-command-sheet"
        aria-label={tr("Commands and skills")}
        onCancel={props.close}
        onPointerDown={(event) => {
          if (event.target === dialog && event.clientY < dialog.getBoundingClientRect().top)
            props.close();
        }}
      >
        <button type="button" class="ap-sheet-close" onClick={props.close}>
          {tr("Close")}
        </button>
        {props.children}
      </dialog>
    </Show>
  );
}

interface ComposerActions {
  textarea: () => HTMLTextAreaElement | undefined;
  toggleLearn: () => void;
  openCompare: () => void;
  hasAttachments: () => boolean;
  submitPrompt: () => void;
}

export function createComposerCommands(
  props: ChatTimelineProps,
  model: TimelineModel,
  actions: ComposerActions,
) {
  const { isChat, canControlThread, isTurnActive } = model;
  const [commandMenu, setShowCommands] = createSignal<boolean | undefined>();
  const [localDraft, setLocalDraft] = createSignal("");
  const draft = () => props.draft ?? localDraft();
  const setDraft = (value: string) => {
    if (props.onDraftChange) {
      props.onDraftChange(value);
    } else {
      setLocalDraft(value);
    }
  };
  const [target, setTarget] = createSignal<string | null>();
  const hasDraftText = createMemo(() => draft().trim().length > 0);
  const slashDraft = createMemo(() => {
    if (isChat()) return "";
    const text = draft();
    return text.trimStart().startsWith("/") ? text : "";
  });
  const draftRepository = createMemo(() =>
    resolveDraftRepository(props.thread, props.repositories, target(), slashDraft()),
  );
  const [slashError, setSlashError] = createSignal<string | null>(null);
  const [commandCatalogByKey, setCommandCatalogByKey] = createSignal<
    Record<string, readonly EngineCommandOption[]>
  >({});
  const [loadedTurnEpochByKey, setLoadedTurnEpochByKey] = createSignal<Record<string, number>>({});
  const commandCatalogKeyOrder = new Set<string>();
  const [commandsLoading, setCommandsLoading] = createSignal(false);
  const [commandSheet, setCommandSheet] = createSignal(false);
  const [category, setCategory] = createSignal<ComposerCommandOption["category"] | "all">("all");
  const closeCommands = () => {
    setShowCommands(false);
    setManualFilter("");
  };
  createEffect(() => {
    if (!showCommandPopover()) {
      setCommandSheet(false);
      setFullDescriptions(false);
      setCategory("all");
    }
  });
  const [fullDescriptions, setFullDescriptions] = createSignal(false);
  const [recentCommands, setRecentCommands] = createSignal<readonly string[]>([]);
  const [manualFilter, setManualFilter] = createSignal("");
  const [activeCommandIndex, setActiveCommandIndex] = createSignal(0);
  const [turnCompletionTick, setTurnCompletionTick] = createSignal(0);
  let commandListbox: HTMLDivElement | undefined;
  const currentEngine = () => props.thread?.preferredEngine;
  const commandThreadId = () => (props.newChat ? undefined : props.thread?.id);
  const catalogScopeKey = createMemo(
    () => `${props.thread?.projectId ?? ""}:${commandThreadId() ?? "new"}:${currentEngine() ?? ""}`,
  );
  const triggerQuery = createMemo(() =>
    extractLeadingTriggerQuery(draft(), currentEngine() === "codex"),
  );
  const showCommandPopover = createMemo(
    () =>
      canControlThread() &&
      (commandMenu() === true || (commandMenu() !== false && triggerQuery() !== null)),
  );
  const showCommands = () => showCommandPopover() || showInlineSlashBar();

  const dismissComposerOptions = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || ev.isComposing || ev.defaultPrevented || !showCommands()) return;
    if (ev.target instanceof Element && ev.target.closest("dialog[open]")) return;
    ev.preventDefault();
    setShowCommands(false);
    setManualFilter("");
    actions.textarea()?.focus();
  };

  const leadingSlashMatch = createMemo(() => {
    const text = slashDraft();
    return text ? matchLeadingSlashCommand(text) : null;
  });
  const exactSlashHint = createMemo(() =>
    leadingSlashMatch()?.isExact ? (leadingSlashMatch()?.hint ?? null) : null,
  );
  const showInlineSlashBar = createMemo(
    () =>
      !isChat() &&
      canControlThread() &&
      commandMenu() !== false &&
      !showCommandPopover() &&
      !!exactSlashHint(),
  );
  const partialSlashHint = createMemo(() => {
    const m = leadingSlashMatch();
    return m && !m.isExact ? m.hint : null;
  });
  const liveSlashValidationError = createMemo(() => {
    const text = slashDraft();
    return text ? getLiveSlashValidationError(text) : null;
  });
  const displayedSlashError = createMemo(() => slashError() ?? liveSlashValidationError());

  const isComposerBlocked = () => props.composerBlockedReason != null;
  const allCommandOptions = createMemo(() =>
    buildComposerCommandOptions({
      includeWorkspaceCommands: !isChat(),
      ...(isChat() ? { diagramLabel: tr("Toggle visual diagram explanation mode") } : {}),
      engineCommands: commandCatalogByKey()[catalogScopeKey()] ?? [],
    }),
  );

  // 入力中の /diagram-foo は消さず、送信時だけ同名の外部コマンドを優先する。
  const diagramDraft = createMemo(() => isChat() && draft().trim().toLowerCase() === "/diagram");
  const diagramPending = () => diagramDraft() && commandsLoading();
  const submitDiagram = () => {
    if (
      !diagramDraft() ||
      allCommandOptions().some(
        (option) => option.trigger.toLowerCase() === "/diagram" && option.id !== "builtin-diagram",
      )
    )
      return false;
    setDraft("");
    closeCommands();
    actions.toggleLearn();
    return true;
  };

  const filteredCommandOptions = createMemo(() => {
    const tq = triggerQuery();
    const query = tq ? tq.query : manualFilter();
    const prefix = tq ? tq.prefix : null;
    const compare: ComposerCommandOption = {
      id: "builtin-compare",
      name: "Compare",
      trigger: "/compare",
      template: "/compare",
      source: "workspace",
      category: "workspace",
      description: `${tr("Compare approaches…")} · /arena`,
    };
    const catalog = isChat()
      ? allCommandOptions()
      : allCommandOptions().filter((opt) => opt.trigger.toLowerCase() !== compare.trigger);
    const alias = query.toLowerCase().replace(/^\//, "") === "arena";
    const available =
      isChat() || props.startingComparison
        ? catalog
        : alias
          ? catalog.map((opt) =>
              opt.trigger === "/arena" ? { ...compare, trigger: "/arena" } : opt,
            )
          : [...catalog, compare];
    const options = filterComposerCommandOptions(available, query, prefix);
    const filtered =
      category() === "all" ? options : options.filter((option) => option.category === category());
    const ordered =
      commandSheet() && !query.trim()
        ? prioritizeRecentCommands(filtered, recentCommands())
        : filtered;
    return ordered;
  });

  const connectCommands = () => {
    let wasTurnActive = false;
    createEffect(() => {
      const active = isTurnActive();
      if (wasTurnActive && !active) {
        setTurnCompletionTick((n) => n + 1);
      }
      wasTurnActive = active;
    });

    createEffect(() => {
      const open = showCommandPopover() || diagramDraft();
      const source = props.commandCatalog;
      const engine = currentEngine();
      const connected = source?.connected ?? false;
      const key = catalogScopeKey();
      const threadId = commandThreadId();
      const turnEpoch = turnCompletionTick();
      if (!open || !source || !connected || !engine) {
        setCommandsLoading(false);
        return;
      }
      if (loadedTurnEpochByKey()[key] === turnEpoch && Object.hasOwn(commandCatalogByKey(), key)) {
        commandCatalogKeyOrder.delete(key);
        commandCatalogKeyOrder.add(key);
        setCommandsLoading(false);
        return;
      }
      let cancelled = false;
      onCleanup(() => {
        cancelled = true;
      });
      setCommandsLoading(true);
      void source
        .load(engine, threadId)
        .then((result) => {
          if (cancelled) return;
          const group = result[engine];
          if (!group) return;
          const evictedKeys = touchLruKeyOrder(
            commandCatalogKeyOrder,
            key,
            MAX_CACHED_COMMAND_CATALOG_KEYS,
          );
          batch(() => {
            setCommandCatalogByKey((prev) =>
              applyBoundedRecordUpdate(prev, key, group.commands, evictedKeys),
            );
            setLoadedTurnEpochByKey((prev) =>
              applyBoundedRecordUpdate(prev, key, turnEpoch, evictedKeys),
            );
          });
        })
        .finally(() => {
          if (!cancelled) {
            setCommandsLoading(false);
          }
        });
    });

    props.registerAction?.((action) => {
      if (!canControlThread() || isComposerBlocked() || !props.isConnected) return;
      if (action === "compare") {
        if (!isChat() && !props.startingComparison) {
          closeCommands();
          actions.openCompare();
        }
        return;
      }
      const mobile = window.matchMedia?.("(width < 640px)")?.matches;
      setCommandSheet(!!mobile);
      setShowCommands(true);
      if (!mobile) actions.textarea()?.focus();
    });
    onCleanup(() => props.registerAction?.(undefined));
    createEffect(() => {
      filteredCommandOptions();
      setActiveCommandIndex(0);
      if (commandListbox) commandListbox.scrollTop = 0;
    });
  };
  const scrollActiveCommandIntoView = (index: number) => {
    const row = commandListbox?.querySelectorAll<HTMLButtonElement>('[role="option"]')[index];
    row?.scrollIntoView({ block: "nearest" });
  };

  const comparePrefix = /^\s*\/compare(?:\s+|$)/i;
  const confirmCompare = () => {
    if (props.startingComparison) return;
    if (actions.hasAttachments()) {
      setSlashError(tr("Send attachments in a regular message"));
      return;
    }
    const trigger = triggerQuery();
    if (!commandSheet() && trigger) setDraft(draft().slice(trigger.end).trimStart());
    else setDraft(draft().replace(comparePrefix, ""));
    closeCommands();
    actions.openCompare();
  };
  const selectCommandOption = (option: ComposerCommandOption) => {
    if (isChat() && option.id === "builtin-diagram") {
      const trigger = triggerQuery();
      if (trigger) setDraft(draft().slice(trigger.end).trimStart());
      closeCommands();
      actions.toggleLearn();
      return;
    }
    if (option.id === "builtin-compare") return confirmCompare();
    const nextDraft = applyComposerCommandToDraft(draft(), option);
    setRecentCommands((ids) => [option.id, ...ids.filter((id) => id !== option.id)].slice(0, 4));
    setDraft(nextDraft);
    setShowCommands(undefined);
    setManualFilter("");
    setSlashError(null);
    actions.textarea()?.focus();
    const endPos = nextDraft.length;
    actions.textarea()?.setSelectionRange(endPos, endPos);
  };

  const handleCommandPopoverKeyDown = (
    ev: KeyboardEvent,
    field: "message" | "search",
    composing: boolean,
  ): boolean => {
    if (!showCommandPopover() || composing || ev.isComposing || ev.keyCode === 229) {
      return false;
    }
    const options = filteredCommandOptions();
    if (options.length === 0) {
      return false;
    }
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const next = (activeCommandIndex() + 1) % options.length;
      setActiveCommandIndex(next);
      scrollActiveCommandIntoView(next);
      return true;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const next = (activeCommandIndex() - 1 + options.length) % options.length;
      setActiveCommandIndex(next);
      scrollActiveCommandIntoView(next);
      return true;
    }
    if (ev.key === "Tab" && !ev.shiftKey) {
      const chosen = options[activeCommandIndex()];
      if (chosen) {
        ev.preventDefault();
        selectCommandOption(chosen);
        return true;
      }
    }
    const action = composerEnterAction(ev, composing, field);
    if (action === "suppress") {
      ev.preventDefault();
      return true;
    }
    if (action === "submit") {
      if (diagramDraft() && activeCommandIndex() === 0) return false;
      const chosen = options[activeCommandIndex()];
      const tq = triggerQuery();
      if (chosen) {
        const exactTyped = tq !== null && tq.token.toLowerCase() === chosen.trigger.toLowerCase();
        if (chosen.id === "builtin-compare" || chosen.id === "builtin-diagram" || !exactTyped) {
          ev.preventDefault();
          selectCommandOption(chosen);
          return true;
        }
      }
    }
    return false;
  };

  const handleKeyDown = (ev: KeyboardEvent, composing: boolean) => {
    if (composing || ev.isComposing || ev.keyCode === 229) return;
    const explicitSend = ev.key === "Enter" && (ev.metaKey || ev.ctrlKey);
    if (!explicitSend && handleCommandPopoverKeyDown(ev, "message", composing)) {
      return;
    }
    if (ev.key === "Tab" && !ev.shiftKey && showCommands()) {
      const partial = partialSlashHint();
      if (partial) {
        ev.preventDefault();
        setDraft(applySlashCommandToDraft(draft(), partial));
        setSlashError(null);
        return;
      }
    }
    handleComposerEnterKeyDown(ev, composing, actions.submitPrompt);
  };
  const handleInput = (ev: InputEvent & { currentTarget: HTMLTextAreaElement }) => {
    const prevTrigger = triggerQuery()?.token ?? null;
    const nextValue = ev.currentTarget.value;
    setDraft(nextValue);
    const nextTrigger =
      extractLeadingTriggerQuery(nextValue, currentEngine() === "codex")?.token ?? null;
    if (nextTrigger !== prevTrigger) {
      setShowCommands(undefined);
      setManualFilter("");
    } else if (!nextTrigger && !leadingSlashMatch()) {
      setShowCommands(undefined);
    }
    if (slashError() !== null) {
      setSlashError(null);
    }
  };
  const resetCommands = () => {
    setShowCommands(undefined);
    setManualFilter("");
    setActiveCommandIndex(0);
  };
  const CommandSearch = () => {
    let composing = false;
    return (
      <input
        type="search"
        class="ap-command-search"
        aria-label={tr("Filter commands and skills")}
        placeholder={tr("Filter commands or skills…")}
        value={manualFilter()}
        onInput={(ev) => setManualFilter(ev.currentTarget.value)}
        onCompositionStart={() => {
          composing = true;
        }}
        onCompositionEnd={() => {
          composing = false;
        }}
        onBlur={() => {
          composing = false;
        }}
        onKeyDown={(ev) => handleCommandPopoverKeyDown(ev, "search", composing)}
      />
    );
  };
  const CommandHints = () => (
    <Show when={canControlThread() && showCommands()}>
      {/* Quick Slash Command & Skill Popover / Syntax Bar */}
      <section aria-label={tr("Slash Command Hints")} class="mx-auto mb-2 max-w-3xl">
        <Show
          when={showCommandPopover()}
          fallback={
            <Show when={exactSlashHint()}>
              {(hint) => (
                <div class="ap-slash-meta flex flex-wrap items-center justify-between gap-2 rounded-lg border ap-line-subtle ap-fill-panel px-3 py-1.5">
                  <div class="flex items-center gap-2">
                    <details class="ap-slash-help">
                      <summary aria-label={tr("Help for {p0}", { p0: hint().command })}>
                        {hint().command} ⓘ
                      </summary>
                      <p>
                        {hint().description} · {hint().syntax}
                      </p>
                    </details>
                    <span class="font-mono text-xs ap-ink-accent">{hint().command}</span>
                    <span class="text-xs ap-ink-muted">
                      {hint().description} · {hint().syntax}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    type="button"
                    aria-label={tr("Clear slash command")}
                    onClick={() => {
                      setDraft(stripLeadingSlashCommand(draft()));
                      setShowCommands(undefined);
                      setManualFilter("");
                      setSlashError(null);
                      actions.textarea()?.focus();
                    }}
                    class="shrink-0"
                  >
                    {tr("Clear")}
                  </Button>
                </div>
              )}
            </Show>
          }
        >
          <CommandSurface sheet={commandSheet()} close={closeCommands}>
            <div class="ap-command-popover" data-expanded={fullDescriptions()}>
              <div class="ap-command-popover-header">
                <span class="ap-command-popover-title">{tr("Commands & Skills")}</span>
                <Show when={commandSheet()}>
                  <button
                    type="button"
                    class="ap-description-toggle"
                    aria-pressed={fullDescriptions()}
                    onClick={() => setFullDescriptions(!fullDescriptions())}
                  >
                    {fullDescriptions() ? tr("Compact") : tr("Full text")}
                  </button>
                </Show>
                <Show when={triggerQuery() === null}>
                  <CommandSearch />
                </Show>
                <Show when={commandsLoading()}>
                  <span class="ap-command-loading">{tr("Loading…")}</span>
                </Show>
                <span class="ap-command-keys">{tr("↑↓ · Tab/Enter · Esc")}</span>
              </div>
              <Show when={commandSheet()}>
                <div class="ap-command-tabs">
                  <For each={["all", "workspace", "skill", "command"] as const}>
                    {(kind) => (
                      <button
                        type="button"
                        aria-pressed={category() === kind}
                        onClick={() => setCategory(kind)}
                      >
                        {kind === "all" ? tr("All") : commandCategoryLabels[kind]}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
              <div
                ref={commandListbox}
                role="listbox"
                aria-label={tr("Commands and skills")}
                class="ap-command-list ap-scroll"
              >
                <Show
                  when={filteredCommandOptions().length > 0}
                  fallback={
                    <div class="ap-command-empty">
                      {commandsLoading()
                        ? tr("Loading commands and skills…")
                        : tr("No matching commands or skills")}
                    </div>
                  }
                >
                  <For each={filteredCommandOptions()}>
                    {(opt, idx) => {
                      const isActive = () => activeCommandIndex() === idx();
                      return (
                        <button
                          type="button"
                          role="option"
                          aria-selected={isActive()}
                          data-active={isActive() ? "true" : undefined}
                          data-command-trigger={opt.trigger}
                          data-command-category={opt.category}
                          disabled={!props.thread || !props.isConnected || isComposerBlocked()}
                          class="ap-command-row"
                          onPointerMove={() => setActiveCommandIndex(idx())}
                          onClick={() => selectCommandOption(opt)}
                        >
                          <div class="ap-command-row-top">
                            <span class="ap-command-trigger">{opt.trigger}</span>
                            <Show when={opt.argumentHint}>
                              {(argHint) => <span class="ap-command-hint">{argHint()}</span>}
                            </Show>
                            <span class="ap-command-badges">
                              <Show when={opt.id === "builtin-diagram"}>
                                <span class="ap-command-badge">AnyProjects</span>
                              </Show>
                              <Show when={opt.source === "project"}>
                                <span class="ap-command-badge" data-kind="project">
                                  {commandSourceLabels.project}
                                </span>
                              </Show>
                              <Show
                                when={
                                  commandSheet() &&
                                  !manualFilter().trim() &&
                                  recentCommands().includes(opt.id)
                                }
                              >
                                <span class="ap-command-badge">{tr("Recent")}</span>
                              </Show>
                              <Show when={category() === "all"}>
                                <span class="ap-command-badge" data-kind={opt.category}>
                                  {commandCategoryLabels[opt.category]}
                                </span>
                              </Show>
                            </span>
                          </div>
                          <Show when={opt.description}>
                            <div class="ap-command-desc">{opt.description}</div>
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </Show>
              </div>
            </div>
          </CommandSurface>
        </Show>
      </section>
    </Show>
  );
  return {
    draft,
    setDraft,
    setTarget,
    hasDraftText,
    draftRepository,
    setSlashError,
    commandSheet,
    setManualFilter,
    setShowCommands,
    showCommands,
    dismissComposerOptions,
    displayedSlashError,
    isComposerBlocked,
    diagramPending,
    submitDiagram,
    handleKeyDown,
    handleInput,
    CommandHints,
    connectCommands,
    comparePrefix,
    confirmCompare,
    resetCommands,
  };
}
