import {
  ALL_ENGINE_IDS,
  type BtwChipItem,
  type EngineCircuitStatus,
  type EngineId,
  type FailoverSuggestion,
  type MessageItem,
  type SafeModeState,
  type Thread,
  type ThreadStatus,
  type TimelineItem,
  type ToolCallItem,
  type Turn,
} from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import {
  getLiveSlashValidationError,
  matchLeadingSlashCommand,
  parseSlashCommand,
  SLASH_COMMAND_HINTS,
  type SlashCommandHint,
  stripLeadingSlashCommandBody,
} from "../slash-commands.js";
import type { CommandErrorNotice } from "../store.js";
import {
  ENGINE_META,
  EngineBadge,
  ThreadStatusDot,
  ToolCallStatusBadge,
  TurnStatusPill,
} from "./EngineBadge.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { resolveEffectiveCircuitState } from "./RightInspector.js";

const EFFORT_LEVELS = ["", "low", "medium", "high", "xhigh"] as const;

export interface EngineModelDraft {
  readonly model: string;
  readonly effort: string;
}

export interface AppliedEngineConfig {
  readonly model: string | null;
  readonly effort: string | null;
}

export function buildEngineModelDraftKey(threadId: string, engine: EngineId): string {
  return `${threadId}:${engine}`;
}

export function formatMiddleTruncate(value: string, maxLength: number): string {
  if (value.length <= maxLength || maxLength < 5) {
    return value;
  }
  const keep = maxLength - 1;
  const tailLen = Math.ceil(keep * 0.45);
  const headLen = keep - tailLen;
  return `${value.slice(0, headLen)}…${value.slice(value.length - tailLen)}`;
}

export function applySlashCommandToDraft(currentDraft: string, hint: SlashCommandHint): string {
  const trimmedStart = currentDraft.trimStart();
  if (trimmedStart.length === 0) {
    return hint.template;
  }
  const matched = matchLeadingSlashCommand(trimmedStart);
  if (!matched) {
    return `${hint.template}${trimmedStart}`;
  }
  if (matched.isExact && matched.hint.command === hint.command) {
    return currentDraft;
  }
  const remainder = stripLeadingSlashCommandBody(trimmedStart);
  return remainder.length > 0 ? `${hint.template}${remainder}` : hint.template;
}

export function stripLeadingSlashCommand(currentDraft: string): string {
  return stripLeadingSlashCommandBody(currentDraft);
}

export interface SwitchEngineInput {
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}

export interface BtwSlashSubmitInput {
  readonly prompt: string;
  readonly engine?: EngineId;
  readonly readOnly: boolean;
  readonly fromThreadId?: string;
}

export interface ForkSlashSubmitInput {
  readonly engine?: EngineId;
  readonly title?: string;
}

export interface ArenaSlashSubmitInput {
  readonly engines: readonly EngineId[];
  readonly prompt: string;
}

export interface ChatTimelineProps {
  readonly projectName?: string | undefined;
  readonly projectCount?: number | undefined;
  readonly worktreeBranch?: string | undefined;
  readonly thread: Thread | undefined;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly activeTurn: Turn | undefined;
  readonly itemIds: readonly string[];
  readonly items: Readonly<Record<string, TimelineItem>>;
  readonly pendingMessageIds: ReadonlySet<string>;
  readonly safeMode: SafeModeState;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number;
  readonly pendingFailovers: readonly FailoverSuggestion[];
  readonly inboxPendingCount: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly autonomousPauseReason: string | null;
  readonly lastError: CommandErrorNotice | null;
  readonly isConnected: boolean;
  readonly focusComposerTick?: number;
  readonly onRequestCreateProject?: () => void;
  readonly onSendPrompt: (text: string) => void;
  readonly onBtwRequested: (input: BtwSlashSubmitInput) => void;
  readonly onForkThread: (input: ForkSlashSubmitInput) => void;
  readonly onStartArena: (input: ArenaSlashSubmitInput) => void;
  readonly onAcceptFailover: (suggestionId: string, targetEngine?: EngineId) => void;
  readonly onDismissFailover: (suggestionId: string) => void;
  readonly onCancelTurn: (turnId: string) => void;
  readonly onSwitchEngine: (input: SwitchEngineInput) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onResumeAutonomousLoop: () => void;
  readonly onDismissError: () => void;
  readonly draft?: string;
  readonly onDraftChange?: (value: string) => void;
  readonly modelDraftsByKey?: Readonly<Record<string, EngineModelDraft>> | undefined;
  readonly onModelDraftChange?: ((key: string, next: EngineModelDraft | null) => void) | undefined;
  readonly appliedConfigByKey?: Readonly<Record<string, AppliedEngineConfig>> | undefined;
  readonly onAppliedConfigChange?: ((key: string, next: AppliedEngineConfig) => void) | undefined;
  /**
   * Phase 5: `false` when the connection may not issue thread-control commands (remote
   * supervisor scope). Timeline browsing and the autonomous-continue approval stay available.
   */
  readonly canControlThread?: boolean | undefined;
  /** Phase 5: non-null disables prompt submission and explains why (supervisor / drain). */
  readonly composerBlockedReason?: string | null | undefined;
}

function MessageCard(props: { item: MessageItem; isPendingAck: boolean }) {
  const isUser = () => props.item.role === "user";
  const isThought = () => props.item.role === "thought";

  return (
    <Show
      when={!isThought()}
      fallback={
        <div class="my-1.5 rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-3.5 py-2.5">
          <div class="mb-1 flex items-center gap-2 text-[11px] font-mono text-zinc-500">
            <span>Thought</span>
            <Show when={props.item.status === "streaming"}>
              <span class="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" />
            </Show>
          </div>
          <div class="text-[12.5px] leading-relaxed text-zinc-400 whitespace-pre-wrap break-words">
            {props.item.text}
          </div>
        </div>
      }
    >
      <div
        class={`rounded-xl border px-4 py-3 ${
          isUser()
            ? "ml-10 border-sky-500/25 bg-sky-950/25"
            : "mr-4 border-zinc-800/80 bg-zinc-900/60"
        }`}
      >
        <div class="mb-1.5 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span
              class={`text-[11px] font-semibold uppercase tracking-wider ${
                isUser() ? "text-sky-300" : "text-zinc-300"
              }`}
            >
              {isUser() ? "You" : "Agent"}
            </span>
            <Show when={props.isPendingAck}>
              <span class="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                sending…
              </span>
            </Show>
            <Show when={props.item.status === "streaming"}>
              <span class="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                <span class="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" />
                streaming
              </span>
            </Show>
            <Show when={props.item.status === "interrupted"}>
              <span class="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                interrupted
              </span>
            </Show>
          </div>
          <span class="font-mono text-[10px] text-zinc-600">{props.item.id.slice(-6)}</span>
        </div>

        {/* Single text field rendered identically during streaming & after completion */}
        <MarkdownRenderer text={props.item.text} />
      </div>
    </Show>
  );
}

function ToolCallCard(props: { item: ToolCallItem }) {
  return (
    <div class="my-1.5 mr-4 rounded-lg border border-zinc-800/90 bg-zinc-950/80 px-3.5 py-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span class="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
            {props.item.toolKind}
          </span>
          <span class="truncate font-mono text-[12px] font-medium text-zinc-200">
            {props.item.toolName}
          </span>
        </div>
        <ToolCallStatusBadge status={props.item.status} />
      </div>
      <Show when={props.item.inputSummary.length > 0}>
        <div class="mt-1.5 rounded bg-zinc-900/90 px-2.5 py-1.5 font-mono text-[11.5px] text-zinc-400 break-all">
          {props.item.inputSummary}
        </div>
      </Show>
    </div>
  );
}

function btwStatusBadgeClass(status: ThreadStatus): string {
  switch (status) {
    case "running":
      return "border-sky-500/35 bg-sky-500/15 text-sky-300";
    case "completed":
      return "border-emerald-500/35 bg-emerald-500/15 text-emerald-300";
    case "awaiting_permission":
    case "needs_input":
      return "border-amber-500/35 bg-amber-500/15 text-amber-300";
    case "failed":
    case "blocked":
      return "border-rose-500/35 bg-rose-500/15 text-rose-300";
    case "reminded":
      return "border-violet-500/35 bg-violet-500/15 text-violet-300";
    default:
      return "border-zinc-700 bg-zinc-800/80 text-zinc-300";
  }
}

function BtwChipCard(props: {
  readonly chip: BtwChipItem;
  readonly workerThread: Thread | undefined;
  readonly onSelectThread: (threadId: string) => void;
}) {
  const engine = () => props.workerThread?.preferredEngine ?? props.chip.engine;
  const readOnly = () => Boolean(props.chip.readOnly ?? props.workerThread?.readOnly);
  const status = (): ThreadStatus => props.workerThread?.status ?? props.chip.status ?? "queued";

  return (
    <button
      type="button"
      data-btw-chip-id={props.chip.id}
      data-btw-worker-id={props.chip.workerThreadId}
      data-btw-readonly={readOnly() ? "true" : "false"}
      aria-label={`Open /btw thread: ${props.chip.title}`}
      onClick={() => props.onSelectThread(props.chip.workerThreadId)}
      class="group flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-indigo-500/35 bg-indigo-950/30 px-3 py-1.5 text-left text-[12px] text-indigo-100 transition-colors hover:border-indigo-400/60 hover:bg-indigo-950/55"
    >
      <span class="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-indigo-300">
        /btw
      </span>
      <Show when={engine()}>{(eng) => <EngineBadge engine={eng()} compact />}</Show>
      <Show when={readOnly()}>
        <span class="rounded border border-cyan-500/35 bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase text-cyan-300">
          read-only
        </span>
      </Show>
      <span class="max-w-[320px] truncate font-medium text-zinc-100">{props.chip.title}</span>
      <span
        class={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${btwStatusBadgeClass(
          status(),
        )}`}
      >
        <ThreadStatusDot status={status()} />
        {status()}
      </span>
      <span class="text-indigo-400 transition-transform group-hover:translate-x-0.5">→</span>
    </button>
  );
}

export function ChatTimeline(props: ChatTimelineProps) {
  const [localDraft, setLocalDraft] = createSignal("");
  const draft = () => props.draft ?? localDraft();
  const setDraft = (value: string) => {
    if (props.onDraftChange) {
      props.onDraftChange(value);
    } else {
      setLocalDraft(value);
    }
  };
  const [slashError, setSlashError] = createSignal<string | null>(null);
  const [showModelOptions, setShowModelOptions] = createSignal(false);
  const [localModelDraftsByKey, setLocalModelDraftsByKey] = createSignal<
    Record<string, EngineModelDraft>
  >({});
  const [localAppliedConfigByKey, setLocalAppliedConfigByKey] = createSignal<
    Record<string, AppliedEngineConfig>
  >({});

  const modelDraftsByKey = () => props.modelDraftsByKey ?? localModelDraftsByKey();
  const appliedConfigByKey = () => props.appliedConfigByKey ?? localAppliedConfigByKey();

  let scrollContainer: HTMLDivElement | undefined;
  let composerTextarea: HTMLTextAreaElement | undefined;
  let modelInputRef: HTMLInputElement | undefined;
  let stickToBottom = true;

  createEffect(() => {
    if (!showModelOptions()) {
      return;
    }
    modelInputRef?.focus();
    const onWindowKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        setShowModelOptions(false);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    onCleanup(() => {
      window.removeEventListener("keydown", onWindowKeyDown);
    });
  });

  const activeEngineKey = createMemo(() => {
    const t = props.thread;
    return t ? buildEngineModelDraftKey(t.id, t.preferredEngine) : "";
  });

  const currentModelConfig = createMemo<EngineModelDraft>(() => {
    const t = props.thread;
    if (!t) {
      return { model: "", effort: "" };
    }
    const key = buildEngineModelDraftKey(t.id, t.preferredEngine);
    const savedDraft = modelDraftsByKey()[key];
    if (savedDraft) {
      return savedDraft;
    }
    return {
      model: t.preferredModel ?? "",
      effort: t.preferredEffort ?? "",
    };
  });

  const modelDraft = () => currentModelConfig().model;
  const effortDraft = () => currentModelConfig().effort;

  const updateCurrentModelDraft = (patch: Partial<EngineModelDraft>) => {
    const key = activeEngineKey();
    if (!key) {
      return;
    }
    const next: EngineModelDraft = { ...currentModelConfig(), ...patch };
    if (props.onModelDraftChange) {
      props.onModelDraftChange(key, next);
    } else {
      setLocalModelDraftsByKey((prev) => ({
        ...prev,
        [key]: next,
      }));
    }
  };

  // Remember server-confirmed model/effort per (threadId, engine) so switching back restores it
  createEffect(() => {
    const t = props.thread;
    if (!t) {
      return;
    }
    const key = buildEngineModelDraftKey(t.id, t.preferredEngine);
    const model = t.preferredModel ?? null;
    const effort = t.preferredEffort ?? null;
    const existing = appliedConfigByKey()[key];
    if (existing && existing.model === model && existing.effort === effort) {
      return;
    }
    if (props.onAppliedConfigChange) {
      props.onAppliedConfigChange(key, { model, effort });
    } else {
      setLocalAppliedConfigByKey((prev) => ({
        ...prev,
        [key]: { model, effort },
      }));
    }
  });

  createEffect(
    on(
      () => props.focusComposerTick,
      (tick) => {
        if (tick !== undefined && tick > 0) {
          composerTextarea?.focus();
        }
      },
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => props.thread?.id,
      () => {
        setSlashError(null);
      },
      { defer: true },
    ),
  );

  const switchThreadEngine = (nextEngine: EngineId) => {
    const thread = props.thread;
    if (
      !thread ||
      !props.isConnected ||
      !canControlThread() ||
      thread.preferredEngine === nextEngine
    ) {
      return;
    }
    const targetKey = buildEngineModelDraftKey(thread.id, nextEngine);
    const remembered = appliedConfigByKey()[targetKey];
    props.onSwitchEngine({
      engine: nextEngine,
      model: remembered?.model ?? null,
      effort: remembered?.effort ?? null,
    });
  };

  const currentEngineCircuitState = createMemo(() => {
    const eng = props.thread?.preferredEngine;
    return resolveEffectiveCircuitState(
      eng ? props.engineCircuits[eng] : undefined,
      props.circuitNowMs,
    );
  });

  const leadingSlashMatch = createMemo(() => matchLeadingSlashCommand(draft()));
  const exactSlashHint = createMemo(() =>
    leadingSlashMatch()?.isExact ? (leadingSlashMatch()?.hint ?? null) : null,
  );
  const partialSlashHint = createMemo(() => {
    const m = leadingSlashMatch();
    return m && !m.isExact ? m.hint : null;
  });
  const liveSlashValidationError = createMemo(() => getLiveSlashValidationError(draft()));
  const displayedSlashError = createMemo(() => slashError() ?? liveSlashValidationError());

  const composerModeSummary = createMemo<{
    readonly label: string;
    readonly badgeClass: string;
  } | null>(() => {
    const exact = exactSlashHint();
    if (exact) {
      if (liveSlashValidationError()) {
        return {
          label: `Invalid ${exact.command} args`,
          badgeClass: "border-amber-500/50 bg-amber-500/20 text-amber-200",
        };
      }
      switch (exact.command) {
        case "/ask":
          return {
            label: "Read-only /ask",
            badgeClass: "border-cyan-500/40 bg-cyan-500/15 text-cyan-200",
          };
        case "/btw":
          return {
            label: "Side Worker /btw",
            badgeClass: "border-indigo-500/40 bg-indigo-500/15 text-indigo-200",
          };
        case "/fork":
          return {
            label: "Fork Worker /fork",
            badgeClass: "border-violet-500/40 bg-violet-500/15 text-violet-200",
          };
        case "/arena":
          return {
            label: "Parallel /arena",
            badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-200",
          };
      }
    }
    const partial = partialSlashHint();
    if (partial) {
      return {
        label: `Plain prompt (Tab → ${partial.command})`,
        badgeClass: "border-zinc-700 bg-zinc-900 text-zinc-300",
      };
    }
    return null;
  });

  const isTurnActive = () => {
    const status = props.activeTurn?.status;
    return status === "requested" || status === "dispatched" || status === "streaming";
  };

  const canControlThread = () => props.canControlThread !== false;
  const composerBlockedReason = () => props.composerBlockedReason ?? null;
  const isComposerBlocked = () => composerBlockedReason() !== null;

  const handleScroll = () => {
    if (!scrollContainer) {
      return;
    }
    const distanceFromBottom =
      scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
    stickToBottom = distanceFromBottom < 80;
  };

  // Auto-scroll gently when new items or tail text append while anchored near bottom
  createEffect(() => {
    const ids = props.itemIds;
    const lastId = ids[ids.length - 1];
    const lastItem = lastId ? props.items[lastId] : undefined;
    // Track last item's text length so streaming keeps scroll pinned when sticky
    if (lastItem && lastItem.kind === "message") {
      void lastItem.text.length;
    }
    if (stickToBottom && scrollContainer) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }
  });

  const submitPrompt = () => {
    const text = draft().trim();
    if (!text || !props.thread || !props.isConnected || isComposerBlocked()) {
      return;
    }
    const parsed = parseSlashCommand(text);
    if (parsed.kind === "error") {
      setSlashError(parsed.message);
      return;
    }
    setSlashError(null);

    switch (parsed.kind) {
      case "btw":
        props.onBtwRequested({
          prompt: parsed.prompt,
          readOnly: parsed.readOnly,
          ...(parsed.engine !== undefined ? { engine: parsed.engine } : {}),
          ...(parsed.fromThreadId !== undefined ? { fromThreadId: parsed.fromThreadId } : {}),
        });
        break;
      case "fork":
        props.onForkThread({
          ...(parsed.engine !== undefined ? { engine: parsed.engine } : {}),
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        });
        break;
      case "arena":
        props.onStartArena({
          engines: parsed.engines,
          prompt: parsed.prompt,
        });
        break;
      case "prompt":
        props.onSendPrompt(parsed.text);
        break;
    }

    setDraft("");
    stickToBottom = true;
  };

  const handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Tab" && !ev.shiftKey && !ev.isComposing) {
      const partial = partialSlashHint();
      if (partial) {
        ev.preventDefault();
        setDraft(applySlashCommandToDraft(draft(), partial));
        setSlashError(null);
        return;
      }
    }
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      submitPrompt();
    }
  };

  const handleApplyModelOptions = (ev: SubmitEvent) => {
    ev.preventDefault();
    const thread = props.thread;
    if (!thread || !props.isConnected) {
      return;
    }
    const model = modelDraft().trim();
    const effort = effortDraft().trim();
    const key = buildEngineModelDraftKey(thread.id, thread.preferredEngine);
    props.onSwitchEngine({
      engine: thread.preferredEngine,
      model: model.length > 0 ? model : null,
      effort: effort.length > 0 ? effort : null,
    });
    if (props.onModelDraftChange) {
      props.onModelDraftChange(key, null);
    } else {
      setLocalModelDraftsByKey((prev) => {
        if (!(key in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
    }
    setShowModelOptions(false);
  };

  return (
    <main class="flex h-full min-w-0 flex-1 flex-col bg-zinc-950">
      {/* Safe Mode Alert Banner */}
      <Show when={props.safeMode.active}>
        <div class="flex items-center justify-between border-b border-amber-500/30 bg-amber-950/50 px-4 py-2 text-[12px] text-amber-200">
          <div class="flex items-center gap-2">
            <span class="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-300">
              Safe Mode
            </span>
            <span>
              {props.safeMode.reason ??
                "Crash-loop detected; autonomous outbox workers and subscriptions are paused."}
            </span>
          </div>
        </div>
      </Show>

      {/* Autonomous Loop Paused Guard Banner */}
      <Show when={props.autonomousPaused}>
        <div
          role="status"
          aria-label="Autonomous Loop Paused"
          class="flex items-center justify-between gap-3 border-b border-amber-500/35 bg-amber-950/40 px-4 py-2 text-[12px] text-amber-100"
        >
          <div class="flex min-w-0 items-center gap-2">
            <span class="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-300">
              Autonomous Loop Paused
            </span>
            <span class="truncate text-amber-200/90">
              {props.autonomousPauseReason ??
                `Consecutive autonomous turns reached limit (${props.autonomousTurnsSinceUser}). Review progress before resuming.`}
            </span>
          </div>
          <button
            type="button"
            disabled={!props.isConnected}
            onClick={props.onResumeAutonomousLoop}
            class="shrink-0 rounded-md border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 text-[11.5px] font-semibold text-amber-100 transition-colors hover:bg-amber-500/30 disabled:opacity-50"
          >
            Resume Autonomous Loop
          </button>
        </div>
      </Show>

      {/* Quota Failover Suggestion Banners */}
      <Show when={props.pendingFailovers.length > 0}>
        <section
          aria-label="Failover Suggestions"
          class="divide-y divide-amber-500/25 border-b border-amber-500/35 bg-amber-950/45"
        >
          <For each={props.pendingFailovers}>
            {(suggestion) => {
              const failedLabel = () => ENGINE_META[suggestion.failedEngine].label;
              const targetEngine = () => suggestion.suggestedEngine;
              const targetLabel = () => {
                const target = targetEngine();
                return target ? ENGINE_META[target].label : null;
              };
              const suggestionThread = () => props.threads[suggestion.threadId];
              const suggestionStaleOrArchived = () => {
                const th = suggestionThread();
                return (
                  !th || th.status === "archived" || th.preferredEngine !== suggestion.failedEngine
                );
              };
              const threadTitle = () => suggestionThread()?.title ?? suggestion.threadId.slice(-6);

              return (
                <div
                  data-failover-id={suggestion.id}
                  data-failover-status={suggestion.status}
                  class="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[12px] text-amber-100"
                >
                  <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <span class="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-300">
                      Quota Failover
                    </span>
                    <span class="truncate text-amber-100/95">
                      <Show
                        when={targetLabel()}
                        fallback={`${failedLabel()} reached quota on ${threadTitle()} — no healthy automatic fallback engine is available right now. Wait for cooldown or switch engines manually.`}
                      >
                        {(nextEngineLabel) =>
                          `${failedLabel()} reached quota on ${threadTitle()} (${suggestion.reason}). Continue with ${nextEngineLabel()} using current worktree & checkpoint?`
                        }
                      </Show>
                    </span>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <Show when={targetEngine()}>
                      {(target) => {
                        const targetBlocked = () =>
                          resolveEffectiveCircuitState(
                            props.engineCircuits[target()],
                            props.circuitNowMs,
                          ) === "open";
                        return (
                          <button
                            type="button"
                            data-failover-action="accept"
                            aria-label={`Switch to ${ENGINE_META[target()].label} & Continue`}
                            disabled={
                              !props.isConnected ||
                              !canControlThread() ||
                              targetBlocked() ||
                              suggestionStaleOrArchived()
                            }
                            onClick={() => props.onAcceptFailover(suggestion.id, target())}
                            class="rounded-md border border-emerald-400/40 bg-emerald-600/90 px-2.5 py-1 text-[11.5px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                          >
                            Switch to {ENGINE_META[target()].label} &amp; Continue
                          </button>
                        );
                      }}
                    </Show>
                    <button
                      type="button"
                      data-failover-action="dismiss"
                      aria-label="Dismiss Failover"
                      disabled={!props.isConnected || !canControlThread()}
                      onClick={() => props.onDismissFailover(suggestion.id)}
                      class="rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              );
            }}
          </For>
        </section>
      </Show>

      {/* Command Error Banner */}
      <Show when={props.lastError}>
        {(err) => (
          <div
            role="alert"
            data-command-error="true"
            class="flex items-center justify-between border-b border-rose-500/30 bg-rose-950/40 px-4 py-2 text-[12px] text-rose-200"
          >
            <div class="flex items-center gap-2 min-w-0">
              <span class="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] uppercase text-rose-300">
                {err().code}
              </span>
              <span class="truncate">{err().message}</span>
            </div>
            <button
              type="button"
              onClick={props.onDismissError}
              class="ml-3 shrink-0 rounded px-1.5 py-0.5 text-[11px] text-rose-300 hover:bg-rose-900/50"
            >
              Dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Center Header */}
      <header class="@container/header flex h-12 shrink-0 items-center justify-between gap-3 border-b border-zinc-800/90 px-4">
        <Show
          when={props.thread}
          fallback={
            <div class="text-[13px] text-zinc-500">
              Select or create a project to start a session
            </div>
          }
        >
          {(t) => (
            <>
              <div class="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                <Show when={props.projectName}>
                  {(projName) => (
                    <span
                      data-header-project-name="true"
                      class="hidden shrink-0 items-center gap-1.5 text-[12.5px] font-medium text-zinc-400 @2xl/header:inline-flex"
                    >
                      <span class="max-w-[140px] truncate text-zinc-300">{projName()}</span>
                      <span class="text-zinc-600">/</span>
                    </span>
                  )}
                </Show>
                <h1
                  title={t().title}
                  class="min-w-[84px] truncate text-[13.5px] font-semibold text-zinc-100"
                >
                  {t().title}
                </h1>
                <Show when={props.worktreeBranch}>
                  {(branch) => (
                    <span
                      title={`Worktree branch: ${branch()}`}
                      class="hidden shrink-0 rounded border border-zinc-700/80 bg-zinc-900/90 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 @lg/header:inline"
                    >
                      ⑂ {formatMiddleTruncate(branch(), 22)}
                    </span>
                  )}
                </Show>
                <span class="hidden shrink-0 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-400 @2xl/header:inline">
                  {t().role}
                </span>
                <span class="hidden shrink-0 @4xl/header:inline-flex">
                  <EngineBadge engine={t().preferredEngine} />
                </span>
                <Show when={currentEngineCircuitState() !== "closed"}>
                  <Show
                    when={currentEngineCircuitState() === "open"}
                    fallback={
                      <span
                        title="Circuit breaker cooldown expired; half-open probe ready"
                        class="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-300"
                      >
                        Half-Open
                      </span>
                    }
                  >
                    <span
                      title="Circuit breaker open due to quota limit"
                      class="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-300"
                    >
                      Open (Cooldown)
                    </span>
                  </Show>
                </Show>
                <Show when={t().readOnly}>
                  <span class="rounded border border-cyan-500/35 bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] uppercase text-cyan-300">
                    read-only
                  </span>
                </Show>
                <Show when={t().preferredModel || t().preferredEffort}>
                  <span class="hidden shrink-0 truncate rounded border border-zinc-700/80 bg-zinc-900/90 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 @4xl/header:inline">
                    {[t().preferredModel, t().preferredEffort].filter(Boolean).join(" · ")}
                  </span>
                </Show>
                <Show when={t().routing}>
                  {(routing) => {
                    const rationale = () => {
                      const parts = [
                        `slot=${routing().slot}`,
                        routing().slotReason,
                        routing().skipped.length > 0
                          ? `skipped: ${routing()
                              .skipped.map((s) => `${s.engine} (${s.reason})`)
                              .join(", ")}`
                          : null,
                        routing().independence !== null
                          ? `independence: ${routing().independence}`
                          : null,
                      ].filter(Boolean);
                      return parts.join(" · ");
                    };
                    return (
                      <>
                        <span
                          data-routing-rationale="true"
                          title={rationale()}
                          class="rounded border border-zinc-700/80 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
                        >
                          {routing().slot}
                        </span>
                        <Show when={routing().skipped.length > 0}>
                          <span
                            data-routing-fallback="true"
                            title={rationale()}
                            class="rounded-full border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-300"
                          >
                            ↪ {routing().engine} ({routing().skipped[0]?.engine}:{" "}
                            {routing().skipped[0]?.reason})
                          </span>
                        </Show>
                        <Show when={routing().slot === "review" && routing().independence !== null}>
                          <span
                            data-review-independence={routing().independence ?? "independent"}
                            title={rationale()}
                            class={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                              routing().independence === "independent"
                                ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                                : "border-amber-500/35 bg-amber-500/15 text-amber-300"
                            }`}
                          >
                            {routing().independence === "independent" ? "独立 ✓" : "⚠ 非独立"}
                          </span>
                        </Show>
                      </>
                    );
                  }}
                </Show>
                <Show when={props.activeTurn}>
                  {(turn) => <TurnStatusPill status={turn().status} />}
                </Show>
                <Show when={t().role === "coordinator" && props.inboxPendingCount > 0}>
                  <span
                    title="Coordinator Inbox Pending"
                    class="inline-flex items-center gap-1 rounded-full border border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-indigo-300"
                  >
                    Inbox {props.inboxPendingCount}
                  </span>
                </Show>
              </div>

              <div class="flex shrink-0 items-center gap-2">
                <select
                  aria-label="Switch Thread Engine"
                  value={t().preferredEngine}
                  disabled={!props.isConnected || !canControlThread()}
                  onChange={(ev) => switchThreadEngine(ev.currentTarget.value as EngineId)}
                  class="max-w-[140px] rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11.5px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                >
                  <For each={ALL_ENGINE_IDS}>
                    {(id) => <option value={id}>{ENGINE_META[id].label}</option>}
                  </For>
                </select>

                <button
                  type="button"
                  aria-label="Configure Model and Effort"
                  aria-expanded={showModelOptions()}
                  disabled={!props.isConnected || !canControlThread()}
                  onClick={() => setShowModelOptions((v) => !v)}
                  class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                >
                  {showModelOptions() ? "Close" : "Model"}
                </button>

                <Show when={isTurnActive() && canControlThread() && props.activeTurn}>
                  {(turn) => (
                    <button
                      type="button"
                      onClick={() => props.onCancelTurn(turn().id)}
                      class="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11.5px] font-medium text-rose-200 hover:bg-rose-500/25"
                    >
                      Stop Turn
                    </button>
                  )}
                </Show>
              </div>
            </>
          )}
        </Show>
      </header>

      {/* Optional Model / Effort Override Bar */}
      <Show when={showModelOptions() && props.thread}>
        {(t) => (
          <form
            onSubmit={handleApplyModelOptions}
            onKeyDown={(ev) => {
              if (ev.key === "Escape") {
                ev.preventDefault();
                setShowModelOptions(false);
              }
            }}
            class="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 bg-zinc-900/60 px-4 py-2"
          >
            <span class="shrink-0 font-mono text-[10.5px] text-zinc-400">
              {ENGINE_META[t().preferredEngine].label}:
            </span>
            <input
              ref={modelInputRef}
              type="text"
              aria-label="Engine Model"
              placeholder={`Model override for ${ENGINE_META[t().preferredEngine].label} (optional)`}
              value={modelDraft()}
              onInput={(ev) => updateCurrentModelDraft({ model: ev.currentTarget.value })}
              class="min-w-[200px] flex-1 rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11.5px] text-zinc-200 placeholder-zinc-400 outline-none focus:border-sky-500"
            />
            <select
              aria-label="Engine Effort"
              value={effortDraft()}
              onChange={(ev) => updateCurrentModelDraft({ effort: ev.currentTarget.value })}
              class="rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11.5px] text-zinc-200 outline-none focus:border-sky-500"
            >
              <For each={EFFORT_LEVELS}>
                {(level) => (
                  <option value={level}>{level === "" ? "Effort: default" : level}</option>
                )}
              </For>
            </select>
            <button
              type="submit"
              disabled={!props.isConnected}
              class="rounded bg-sky-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              Apply
            </button>
          </form>
        )}
      </Show>

      {/* Timeline Body */}
      <div
        ref={scrollContainer}
        onScroll={handleScroll}
        class="ap-scroll flex-1 overflow-y-auto px-5 py-4"
      >
        <Show
          when={props.thread}
          fallback={
            <div class="flex h-full flex-col items-center justify-center text-center">
              <div class="max-w-sm space-y-3">
                <div class="text-sm font-semibold text-zinc-200">
                  Local-First Multi-Agent Control Plane
                </div>
                <p class="text-[12.5px] leading-relaxed text-zinc-400">
                  Connect a local Git repository to coordinate Claude Code, OpenAI Codex,
                  Antigravity, and Grok Build over ACP with zero-flicker streaming and explicit
                  permission control.
                </p>
                <Show when={props.onRequestCreateProject}>
                  {(openNewProject) => (
                    <div class="pt-1">
                      <button
                        type="button"
                        onClick={() => openNewProject()()}
                        class="rounded-lg bg-sky-600 px-4 py-2 text-[12.5px] font-semibold text-white shadow-sm transition-colors hover:bg-sky-500"
                      >
                        + Add Local Repository
                      </button>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          }
        >
          <Show
            when={props.itemIds.length > 0}
            fallback={
              <div class="flex h-full flex-col items-center justify-center text-center">
                <div class="max-w-md space-y-1.5">
                  <p class="text-[13px] font-medium text-zinc-300">
                    Ready on {props.thread ? ENGINE_META[props.thread.preferredEngine].label : ""}
                  </p>
                  <p class="text-[12px] text-zinc-500">
                    Send a prompt below to dispatch a turn. Switch between Claude, Codex,
                    Antigravity, and Grok anytime from the header or composer.
                  </p>
                </div>
              </div>
            }
          >
            <div class="mx-auto flex max-w-3xl flex-col gap-3">
              <For each={props.itemIds}>
                {(itemId) => {
                  const item = () => props.items[itemId];
                  return (
                    <Show when={item()}>
                      {(resolved) => (
                        <Switch>
                          <Match when={resolved().kind === "message" && resolved()}>
                            {(msg) => (
                              <MessageCard
                                item={msg() as MessageItem}
                                isPendingAck={props.pendingMessageIds.has(itemId)}
                              />
                            )}
                          </Match>
                          <Match when={resolved().kind === "toolCall" && resolved()}>
                            {(tc) => <ToolCallCard item={tc() as ToolCallItem} />}
                          </Match>
                          <Match when={resolved().kind === "btwChip" && resolved()}>
                            {(chip) => {
                              const btwItem = () => chip() as BtwChipItem;
                              return (
                                <BtwChipCard
                                  chip={btwItem()}
                                  workerThread={props.threads[btwItem().workerThreadId]}
                                  onSelectThread={props.onSelectThread}
                                />
                              );
                            }}
                          </Match>
                        </Switch>
                      )}
                    </Show>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </div>

      {/* Composer */}
      <div class="shrink-0 border-t border-zinc-800/90 bg-zinc-950/95 px-4 py-3">
        {/* Quick Slash Command Hints */}
        <section
          aria-label="Slash Command Hints"
          class="mx-auto mb-2 flex max-w-3xl flex-wrap items-center justify-between gap-2"
        >
          <div class="flex flex-wrap items-center gap-1.5">
            <For each={SLASH_COMMAND_HINTS}>
              {(hint) => {
                const isExact = () => exactSlashHint()?.command === hint.command;
                const isSuggestion = () => partialSlashHint()?.command === hint.command;
                return (
                  <button
                    type="button"
                    title={`${hint.description} — ${hint.syntax}`}
                    aria-pressed={isExact()}
                    disabled={!props.thread || !props.isConnected || isComposerBlocked()}
                    onClick={() => {
                      setDraft(applySlashCommandToDraft(draft(), hint));
                      setSlashError(null);
                      composerTextarea?.focus();
                    }}
                    class={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors disabled:opacity-45 ${
                      isExact()
                        ? "border-indigo-400/70 bg-indigo-500/25 text-indigo-100"
                        : isSuggestion()
                          ? "border-dashed border-sky-400/60 bg-sky-500/10 text-sky-200"
                          : "border-zinc-700/80 bg-zinc-900/80 text-zinc-300 hover:border-zinc-600 hover:text-zinc-100"
                    }`}
                  >
                    {hint.command}
                  </button>
                );
              }}
            </For>
            <Show when={leadingSlashMatch()}>
              <button
                type="button"
                aria-label="Clear slash command"
                onClick={() => {
                  setDraft(stripLeadingSlashCommand(draft()));
                  setSlashError(null);
                  composerTextarea?.focus();
                }}
                class="rounded-md border border-zinc-700/80 px-1.5 py-0.5 text-[10.5px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
              >
                Clear
              </button>
            </Show>
          </div>
          <Show
            when={exactSlashHint()}
            fallback={
              <Show when={partialSlashHint()}>
                {(hint) => (
                  <span class="truncate font-mono text-[10.5px] text-sky-300/90">
                    Suggestion: {hint().command} (press Tab to complete · sends as plain prompt
                    until completed)
                  </span>
                )}
              </Show>
            }
          >
            {(hint) => (
              <span class="truncate font-mono text-[10.5px] text-indigo-200">
                {hint().description} · {hint().syntax}
              </span>
            )}
          </Show>
        </section>

        <div aria-live="polite" aria-atomic="true" class="mx-auto max-w-3xl">
          <Show when={composerBlockedReason()}>
            {(reason) => (
              <div
                role="note"
                data-composer-blocked="true"
                class="mb-2 rounded-lg border border-amber-500/35 bg-amber-950/35 px-3 py-1.5 text-[11.5px] text-amber-200"
              >
                {reason()}
              </div>
            )}
          </Show>
          <Show when={displayedSlashError()}>
            {(err) => (
              <div
                data-slash-error="true"
                class="mb-2 rounded-lg border border-amber-500/35 bg-amber-950/35 px-3 py-1.5 font-mono text-[11px] text-amber-200"
              >
                {err()}
              </div>
            )}
          </Show>
        </div>

        <div class="mx-auto max-w-3xl rounded-xl border border-zinc-800 bg-zinc-900/70 focus-within:border-sky-500/60">
          <textarea
            ref={composerTextarea}
            rows={3}
            disabled={!props.thread || !props.isConnected || isComposerBlocked()}
            value={draft()}
            onInput={(ev) => {
              setDraft(ev.currentTarget.value);
              if (slashError() !== null) {
                setSlashError(null);
              }
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              !props.isConnected
                ? "Waiting for daemon connection…"
                : isComposerBlocked()
                  ? (composerBlockedReason() ?? "")
                  : props.thread
                    ? `Message ${ENGINE_META[props.thread.preferredEngine].label}… or use /btw, /ask, /fork, /arena`
                    : (props.projectCount ?? 0) === 0
                      ? "Create a project to start…"
                      : "Select a thread to start…"
            }
            class="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-[13px] text-zinc-100 placeholder-zinc-400 outline-none disabled:opacity-50"
          />

          <div class="flex items-center justify-between border-t border-zinc-800/70 px-3 py-2">
            <div class="flex items-center gap-1.5">
              <Show when={props.thread}>
                {(t) => (
                  <div class="flex flex-wrap items-center gap-1">
                    <For each={ALL_ENGINE_IDS}>
                      {(eng) => {
                        const active = () => t().preferredEngine === eng;
                        return (
                          <button
                            type="button"
                            title={`Switch thread engine to ${ENGINE_META[eng].label}`}
                            aria-pressed={active()}
                            disabled={!props.isConnected || !canControlThread()}
                            onClick={() => switchThreadEngine(eng)}
                            class={`rounded-md px-2 py-1 font-mono text-[11px] transition-colors ${
                              active()
                                ? ENGINE_META[eng].badgeClass
                                : "border border-transparent text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                            }`}
                          >
                            {ENGINE_META[eng].shortLabel}
                          </button>
                        );
                      }}
                    </For>
                    <Show when={t().preferredModel || t().preferredEffort}>
                      <span
                        title="Active thread model / effort override"
                        class="ml-1 hidden truncate rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 md:inline"
                      >
                        {[t().preferredModel, t().preferredEffort].filter(Boolean).join(" · ")}
                      </span>
                    </Show>
                  </div>
                )}
              </Show>
            </div>

            <div class="flex items-center gap-2">
              <Show when={composerModeSummary()}>
                {(mode) => (
                  <span
                    data-composer-mode="true"
                    class={`hidden rounded-md border px-2 py-0.5 font-mono text-[10.5px] sm:inline ${mode().badgeClass}`}
                  >
                    {mode().label}
                  </span>
                )}
              </Show>
              <span class="hidden text-[11px] text-zinc-400 sm:inline">Enter ↵</span>
              <button
                type="button"
                disabled={
                  !props.thread ||
                  !props.isConnected ||
                  isComposerBlocked() ||
                  draft().trim().length === 0
                }
                onClick={submitPrompt}
                class="rounded-lg bg-sky-600 px-3.5 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                Send
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
