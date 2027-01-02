import {
  ALL_PERMISSION_MODES,
  CHAT_SCOPE,
  isPermissionMode,
  resolveProjectPermissionMode,
} from "@anyprojects/contracts";
import {
  ArrowUp,
  Blocks,
  BookOpen,
  ChevronDown,
  CodeXml,
  Lightbulb,
  ListTodo,
  PenLine,
  ScanSearch,
  Shield,
  ShieldAlert,
  Square,
  SquareTerminal,
} from "lucide";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  lazy,
  on,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import { prefersNewlineOnEnter } from "../../composer-input.js";
import { HostLabelContext } from "../../host-label.js";
import { t as tr } from "../../i18n/index.js";
import { createAttachments, createAttachmentView } from "../Attachments.js";
import { Icon } from "../Icon.js";
import { permissionModeDescriptions, permissionModeLabels } from "../inspector-helpers.js";
import { LazyPanelBoundary } from "../LazyBoundary.js";
import { ModelPicker } from "../ModelPicker.js";
import { RepositorySelect } from "../RepositoryControls.js";
import {
  AskSelection,
  type Quote,
  quotedPrompt,
  selectedReplyMarkdown,
  selectionText,
} from "../selection.js";
import { TourButton } from "../TourButton.js";
import { Badge, Button, Dialog, Notice } from "../ui/index.js";
import { WorkRequestStrip } from "../WorkRequestStrip.js";
import { createComposerCommands } from "./composer.js";
import { PrivilegedNotice, TimelineActions, TimelineQuestions } from "./TimelineStatusDocks.js";
import { type AppliedEngineConfig, buildEngineModelDraftKey } from "./timeline-helpers.js";
import type { TimelineModel } from "./timeline-model.js";
import type { ChatTimelineProps } from "./timeline-props.js";
import type { TimelineScroll } from "./timeline-scroll.js";

const CompareDialog = lazy(() =>
  import("../CompareDialog.js").then((m) => ({ default: m.CompareDialog })),
);

const starters = (hasProjectGoal: boolean) => [
  {
    get title() {
      return tr("Explore code");
    },
    icon: CodeXml,
    draft: "Explain how this project works and point me to the most important files.",
  },
  {
    title: hasProjectGoal ? tr("Plan this goal") : tr("Plan a change"),
    icon: ListTodo,
    draft: hasProjectGoal
      ? "Read the shared project goal and break it into tasks. Show which tasks can run in parallel and wait for my review before editing files."
      : "Help me plan the following change before editing any files: ",
  },
  {
    get title() {
      return tr("Review code");
    },
    icon: ScanSearch,
    draft: "Review the latest commit for regressions and suggest tests for anything at risk.",
  },
];

export function createTimelineComposer(
  props: ChatTimelineProps,
  model: TimelineModel,
  scroll: TimelineScroll,
) {
  const { awayFromBottom, newBelow } = scroll;
  const {
    hasPendingSyncElicitation,
    isChat,
    isMain,
    welcome,
    canControlThread,
    isTurnActive,
    attachmentTarget,
  } = model;
  const hostLabel = useContext(HostLabelContext);
  const [comparing, setComparing] = createSignal(false);
  createEffect(
    on(
      () => props.thread?.id,
      () => setComparing(false),
    ),
  );
  const suggestions = createMemo(() =>
    props.newChat
      ? [
          {
            get title() {
              return tr("Brainstorm ideas");
            },
            icon: Lightbulb,
            draft: "Help me brainstorm ideas for ",
          },
          {
            get title() {
              return tr("Write a draft");
            },
            icon: PenLine,
            draft: "Help me write a first draft of ",
          },
          {
            get title() {
              return tr("Make a plan");
            },
            icon: ListTodo,
            draft: "Help me put together a plan for ",
          },
        ]
      : props.repositories.length
        ? starters(props.hasProjectGoal)
        : [
            {
              get title() {
                return tr("Define a goal");
              },
              icon: Blocks,
              draft: "Help me define a clear goal and success criteria for this project: ",
            },
            {
              get title() {
                return tr("Make a plan");
              },
              icon: ListTodo,
              draft: "Break the project into tasks and identify which can run in parallel. ",
            },
            {
              get title() {
                return tr("Research a topic");
              },
              icon: ScanSearch,
              draft: "Research the following question and summarize the evidence: ",
            },
          ],
  );
  const [replyId, setReplyId] = createSignal<string>();
  const replyTarget = createMemo(() =>
    isMain() && replyId()
      ? props.activity.requests?.all.find((r) => r.id === replyId())
      : undefined,
  );
  const projectMode = () => resolveProjectPermissionMode(props.project);
  const inherits = () => !isMain() && props.thread?.projectId !== CHAT_SCOPE;
  const selectedPermission = () =>
    isMain() ? projectMode() : (props.thread?.permissionMode ?? (inherits() ? "" : "standard"));
  const permissionIcons = {
    standard: Shield,
    auto_worktree: SquareTerminal,
    auto_trusted: ShieldAlert,
  };
  const permissionFieldId = createUniqueId();
  const permissionHelpId = `${permissionFieldId}-help`;
  const effectivePermission = () => selectedPermission() || projectMode();
  const permissionTitle = () =>
    (isMain()
      ? tr("Project default · Coordinator stays read-only. ")
      : selectedPermission() === ""
        ? tr("Use project default · ")
        : "") +
    permissionModeLabels[effectivePermission()] +
    " — " +
    permissionModeDescriptions[effectivePermission()];
  const PermissionIcon = () => (
    <Show keyed when={effectivePermission()}>
      {(mode) => (
        <span class="ap-permission-icon" data-mode={mode}>
          <Icon name={permissionIcons[mode]} size={17} />
        </span>
      )}
    </Show>
  );
  const modeDisabled = () =>
    !props.isConnected ||
    !!props.newChat ||
    !!props.thread?.readOnly ||
    (isMain()
      ? !(props.canUpdateProjectSettings && props.onUpdateProjectSettings)
      : !(props.canUpdateThreadPermissionMode && props.onUpdateThreadPermissionMode));
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [localAppliedConfigByKey, setLocalAppliedConfigByKey] = createSignal<
    Record<string, AppliedEngineConfig>
  >({});

  const appliedConfigByKey = () => props.appliedConfigByKey ?? localAppliedConfigByKey();

  let composing = false;
  let composerTextarea: HTMLTextAreaElement | undefined;
  const learnMode = () => isChat() && props.learnMode === true;
  const changeLearn = (active: boolean) => {
    if (!isChat() || !canControlThread()) return;
    props.onLearnModeChange?.(active);
    composerTextarea?.focus();
  };
  const [quote, setQuote] = createSignal<Quote>();
  const [selectedReply, setSelectedReply] = createSignal("");
  const quoteSelection = (selection: Quote) => {
    if (!isChat() || !canControlThread() || !selection.text) return;
    setQuote(selection);
    setSelectedReply("");
    document.getSelection()?.removeAllRanges();
    composerTextarea?.focus();
  };
  createEffect(() => {
    if (!isChat() || !canControlThread() || typeof document === "undefined") return;
    const read = () => {
      const selection = document.getSelection();
      const reply = selection && selectedReplyMarkdown(selection);
      const inside = reply && reply.closest(".ap-chat") === composerTextarea?.closest(".ap-chat");
      setSelectedReply(inside ? selectionText(selection.toString()) : "");
    };
    document.addEventListener("selectionchange", read);
    onCleanup(() => document.removeEventListener("selectionchange", read));
  });
  const {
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
  } = createComposerCommands(props, model, {
    textarea: () => composerTextarea,
    toggleLearn: () => changeLearn(!learnMode()),
    openCompare: () => setComparing(true),
    hasAttachments: () => attachments.items().length > 0,
    submitPrompt: () => submitPrompt(),
  });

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

  // A project or worker can be acknowledged before its timeline is mounted.
  createEffect(() => {
    if (!props.focusComposer || !props.thread || !props.isConnected) return;
    composerTextarea?.focus();
    props.onComposerFocused();
  });

  // フォーカス、スレッド切替、コマンド候補、履歴の順で Effect を登録する。
  scroll.observeThread(() => {
    setQuote(undefined);
    setSelectedReply("");
    setTarget(undefined);
    setReplyId(undefined);
    setSettingsOpen(false);
    resetCommands();
    scroll.jumpToLatest();
    setSlashError(null);
  });
  createEffect(() => {
    const reply = props.feedbackReply;
    if (!reply || reply.threadId !== props.thread?.id) return;
    setReplyId(reply.requestId);
    props.onFeedbackReplyApplied?.();
  });
  connectCommands();
  scroll.observeHistory();

  const submissionBlockedReason = () =>
    props.composerBlockedReason ??
    (props.thread?.status === "awaiting_permission"
      ? tr("Resolve the pending permission before sending.")
      : hasPendingSyncElicitation()
        ? tr("Answer or skip the pending question above before sending a new message.")
        : draftRepository().needsReconnect
          ? tr(
              "Reconnect this repository in Settings to continue this worker, or use /btw or /ask to start a new task.",
            )
          : null);

  const canAttach = () =>
    !!props.thread &&
    !!props.transfer &&
    canControlThread() &&
    !submissionBlockedReason() &&
    !props.startingChat;
  const attachments = props.attachmentState
    ? createAttachmentView(props.attachmentState, canAttach)
    : createAttachments(
        attachmentTarget,
        () => props.transfer,
        canAttach,
        () => props.isConnected,
      );
  const hasPendingAttachments = createMemo(() => attachments.hasEntries());
  createEffect(() => {
    props.onPendingAttachmentsChange?.(hasPendingAttachments());
  });
  onCleanup(() => {
    props.onPendingAttachmentsChange?.(false);
  });
  createEffect(
    on(
      () => props.newChat,
      (current, previous) => {
        if (previous && !current) attachments.clear();
      },
    ),
  );
  const sendWithAttachments = (text: string) => {
    if (promptBlocked()) return false;
    const items = attachments.items();
    const target = replyTarget();
    const sent = target
      ? props.onSendPrompt(text, items.length ? items : undefined, target.id)
      : items.length
        ? props.onSendPrompt(text, items)
        : props.onSendPrompt(text);
    if (!sent) return false;
    setReplyId(undefined);
    if (items.length && !props.newChat) attachments.clear();
    return true;
  };
  const queued = () => props.thread?.queuedPrompt;
  const waiting = () => props.thread?.status === "queued" || isTurnActive();
  const queueMode = () =>
    waiting() && (props.thread?.role !== "coordinator" || props.activeTurn?.triggerKind === "user");
  const hasOtherDraft = () => !!quote() || !!draft() || attachments.hasEntries() || !!replyTarget();
  const promptBlocked = () => !!props.startingChat || !!props.turnPending || !!queued();
  const editQueued = () => {
    const prompt = queued();
    if (!prompt || hasOtherDraft()) return;
    // 応答前にスレッドを切り替えても、取り出した本文を元の下書きに残す。
    // サーバーで取消が確定するまで予約ピルが再送を防ぐ。
    if (!props.onClearQueuedPrompt?.(prompt)) return;
    setDraft(prompt.text);
    setReplyId(prompt.targetWorkRequestId ?? undefined);
    if (prompt.attachments) attachments.restore(prompt.attachments);
    queueMicrotask(() => composerTextarea?.focus());
  };

  const submitPrompt = () => {
    const attached = isChat() && quote();
    const raw = draft().trim();
    if (diagramPending() || (canControlThread() && submitDiagram())) return;
    const text = attached ? quotedPrompt(attached, raw) : raw;
    if (
      (!text && !attachments.items().length) ||
      attachments.busy() ||
      !canControlThread() ||
      !props.thread ||
      !props.isConnected ||
      submissionBlockedReason()
    ) {
      return;
    }
    if (isChat()) {
      if (!sendWithAttachments(text)) return;
      setQuote(undefined);
      // 初回送信時は作成の応答を受け取るまで下書きを残す。
      if (!props.newChat) setDraft("");
      setShowCommands(undefined);
      setManualFilter("");
      scroll.followLatest();
      return;
    }
    if (comparePrefix.test(text)) return confirmCompare();
    const { parsed, repoId } = draftRepository();
    if (attachments.items().length && parsed.kind !== "prompt") {
      setSlashError(tr("Send attachments in a regular message"));
      return;
    }
    if (parsed.kind === "error") {
      setSlashError(parsed.message);
      return;
    }
    setSlashError(null);

    switch (parsed.kind) {
      case "btw":
        if (!parsed.fromThreadId && repoId && !props.repositories.some((r) => r.id === repoId)) {
          setSlashError(tr("Choose a connected repository or Workspace."));
          return;
        }
        props.onBtwRequested({
          ...(!parsed.fromThreadId ? { repoId: repoId ?? null } : {}),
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
      case "arena": {
        if (props.startingComparison) return;
        const repoId = draftRepository().arenaRepoId;
        if (repoId && !props.repositories.some((r) => r.kind !== "folder" && r.id === repoId)) {
          setSlashError(tr("Connect a repository in Settings to compare changes."));
          return;
        }
        props.onStartArena({
          repoId: repoId ?? null,
          engines: parsed.engines,
          prompt: parsed.prompt,
        });
        setShowCommands(false);
        return;
      }
      case "prompt":
        if (!sendWithAttachments(text)) return;
        break;
    }

    setDraft("");
    setTarget(undefined);
    setShowCommands(undefined);
    setManualFilter("");
    scroll.followLatest();
  };

  const TimelineComposerDock = () => (
    <Show when={props.thread}>
      <PrivilegedNotice timeline={props} model={model} />
      <fieldset
        class="ap-composer-wrap ap-scroll min-w-0"
        data-reading={awayFromBottom()}
        data-command-entry={showCommands() && !commandSheet()}
        aria-label={tr("Message composer")}
        disabled={props.newChat && props.startingChat}
        onKeyDown={dismissComposerOptions}
      >
        <Show when={awayFromBottom()}>
          <button
            type="button"
            class="ap-jump"
            data-unread-jump={newBelow() ? "true" : undefined}
            onClick={scroll.jumpToLatest}
          >
            <Show
              when={newBelow()}
              fallback={
                <>
                  {tr("Latest")}
                  <Icon name={ChevronDown} size={15} />
                </>
              }
            >
              <Badge tone="accent" class="items-center gap-1.5">
                <span class="h-2 w-2 rounded-full bg-(--accent-fg)" />
                {tr("New reply")}
                <Icon name={ChevronDown} size={15} />
              </Badge>
            </Show>
          </button>
        </Show>
        <Show when={welcome()}>
          <div class="ap-greeting">
            <Icon name={Blocks} size={32} class="ap-ink-accent" />
            <Show when={canControlThread()} fallback={<h2>{tr("No messages yet")}</h2>}>
              <Show
                when={props.newChat}
                fallback={
                  <>
                    <h2>{tr("What would you like to work on?")}</h2>
                    <p>
                      {tr(
                        "Describe a goal. Your coordinator can split it into tasks and bring the results back here.",
                      )}
                    </p>
                  </>
                }
              >
                <h2>{tr("What’s on your mind?")}</h2>
                <p>
                  {props.projectName
                    ? tr("This chat can use the shared context of {p0}.", {
                        p0: props.projectName,
                      })
                    : tr("You can add this chat to a project anytime.")}
                </p>
                <TourButton onOpen={props.onOpenTour} />
              </Show>
            </Show>
          </div>
        </Show>
        <TimelineQuestions timeline={props} model={model} />
        <CommandHints />

        <div
          aria-live="polite"
          aria-atomic="true"
          class="mx-auto max-w-3xl"
          hidden={!canControlThread()}
        >
          <Show when={submissionBlockedReason()}>
            {(reason) => (
              <Notice
                tone="caution"
                role="note"
                data-composer-blocked="true"
                class="mb-2 px-3 py-1.5 text-xs"
              >
                {reason()}
              </Notice>
            )}
          </Show>
          <Show when={displayedSlashError()}>
            {(err) => (
              <Notice
                tone="caution"
                data-slash-error="true"
                class="mb-2 px-3 py-1.5 font-mono text-xs"
              >
                {err()}
              </Notice>
            )}
          </Show>
        </div>

        <Show when={canControlThread() && draftRepository().showTarget}>
          <div class="ap-command-target mb-2">
            <RepositorySelect
              label={tr("Task target")}
              repositories={props.repositories}
              value={
                draftRepository().isArena ? draftRepository().arenaRepoId : draftRepository().repoId
              }
              gitOnly={draftRepository().isArena}
              onChange={(repoId) => {
                setTarget(repoId);
                setSlashError(null);
              }}
            />
          </div>
        </Show>
        <TimelineActions timeline={props} model={model} />
        <Show when={isMain() && !!props.activity.requests?.all.length && props.requestActions}>
          {(actions) => (
            <WorkRequestStrip
              requests={props.activity.requests.all}
              actions={actions()}
              target={replyTarget()}
              onReply={(id) => {
                setReplyId(id);
                queueMicrotask(() => composerTextarea?.focus());
              }}
              onSelectThread={props.onSelectThread}
              onSelectArena={props.onSelectArena}
            />
          )}
        </Show>
        <Show when={canControlThread() && queued()} keyed>
          {(prompt) => (
            <div
              data-queued-next-prompt="true"
              class="mx-auto mb-2 flex max-w-3xl flex-wrap items-center gap-2 px-2 text-xs"
            >
              <Badge tone="accent">{tr("Queued next")}</Badge>
              <span class="min-w-0 flex-1 truncate" title={prompt.text}>
                {prompt.text}
              </span>
              <Show when={prompt.attachments?.length}>
                {(count) => <span>{tr("{p0} attachments", { p0: count() })}</span>}
              </Show>
              <Show when={prompt.targetWorkRequestId}>
                {(id) => (
                  <span class="truncate">
                    ↩ {props.activity.requests?.all.find((r) => r.id === id())?.title ?? id()}
                  </span>
                )}
              </Show>
              <Show
                when={
                  !waiting() ||
                  (prompt.phase === "held" &&
                    props.thread?.role === "coordinator" &&
                    props.activeTurn &&
                    props.activeTurn.triggerKind !== "user")
                }
              >
                <Button
                  size="sm"
                  disabled={!props.isConnected || !!submissionBlockedReason() || props.turnPending}
                  onClick={() => props.onSendQueuedPrompt?.(prompt)}
                >
                  {tr("Send now")}
                </Button>
              </Show>
              <Button
                size="sm"
                variant="ghost"
                disabled={!props.isConnected || hasOtherDraft()}
                title={
                  hasOtherDraft()
                    ? tr("Clear the draft before editing the queued message.")
                    : undefined
                }
                onClick={editQueued}
              >
                {tr("Edit")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!props.isConnected}
                onClick={() => props.onClearQueuedPrompt?.(prompt)}
              >
                {tr("Cancel queued prompt")}
              </Button>
            </div>
          )}
        </Show>
        <div class="ap-composer" hidden={!canControlThread()}>
          <Show when={hostLabel()}>
            {(host) => (
              <div
                id="ap-send-host"
                data-host-id={host().id}
                class="truncate px-2 pt-1 text-xs ap-ink-accent"
              >
                {tr("Send to {p0}", { p0: host().name })}
              </div>
            )}
          </Show>
          <attachments.Tray />
          <Show when={learnMode()}>
            <div class="flex min-w-0 items-center gap-2 px-2 pt-1 text-xs" data-learn-active="true">
              <Badge tone="accent">{tr("Diagram mode")}</Badge>
              <span class="min-w-0 flex-1 truncate">{tr("Visual HTML explanations")}</span>
              <Button
                variant="ghost"
                size="sm"
                aria-label={tr("Turn off diagram mode")}
                onClick={() => changeLearn(false)}
              >
                ×
              </Button>
            </div>
          </Show>
          <Show when={isChat() && canControlThread()}>
            <AskSelection text={selectedReply()} ask={(text) => quoteSelection({ text })} />
            <Show when={quote()}>
              {(q) => (
                <div
                  class="flex min-w-0 items-center gap-2 px-2 pt-1 text-xs"
                  data-composer-quote="true"
                >
                  <span class="min-w-0 flex-1 truncate" title={q().text}>
                    ↩ 「{q().text}」{q().sourceTitle && ` · ${q().sourceTitle}`}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={tr("Remove quote")}
                    onClick={() => {
                      setQuote(undefined);
                      composerTextarea?.focus();
                    }}
                  >
                    ×
                  </Button>
                </div>
              )}
            </Show>
          </Show>
          <textarea
            onPaste={attachments.paste}
            ref={composerTextarea}
            rows={1}
            aria-label={tr("Message")}
            aria-describedby={hostLabel() ? "ap-send-host" : undefined}
            disabled={!props.thread || !props.isConnected || isComposerBlocked()}
            value={draft()}
            onInput={handleInput}
            enterkeyhint={prefersNewlineOnEnter() ? "enter" : undefined}
            onCompositionStart={() => {
              composing = true;
            }}
            onCompositionEnd={() => {
              composing = false;
            }}
            onBlur={() => {
              composing = false;
            }}
            onKeyDown={(ev) => handleKeyDown(ev, composing)}
            placeholder={
              !props.isConnected
                ? tr("Waiting for daemon connection…")
                : isComposerBlocked()
                  ? tr("Messages unavailable")
                  : isChat()
                    ? tr("Ask anything…")
                    : isMain()
                      ? tr("Ask a question or describe a task…")
                      : tr("Message this worker…")
            }
          />
          <div class="ap-controls" data-settings={settingsOpen()}>
            <Show when={props.transfer}>
              <attachments.Picker />
            </Show>
            <div class="flex min-w-0 items-center gap-1">
              {" "}
              <Show when={props.thread}>
                {(t) => (
                  <ModelPicker
                    scope={t().id}
                    threadId={props.newChat ? undefined : t().id}
                    value={{
                      engine: t().preferredEngine,
                      model: t().preferredModel ?? null,
                      effort: t().preferredEffort ?? null,
                    }}
                    history={props.modelHistory}
                    engineUsage={props.engineUsage}
                    engineCircuits={props.engineCircuits}
                    usageNowMs={props.circuitNowMs}
                    disabled={
                      !props.isConnected ||
                      !canControlThread() ||
                      props.switchingModel ||
                      !!props.startingChat
                    }
                    remembered={(engine) =>
                      appliedConfigByKey()[buildEngineModelDraftKey(t().id, engine)]
                    }
                    draft={(engine) =>
                      props.modelDraftsByKey?.[buildEngineModelDraftKey(t().id, engine)]?.model
                    }
                    onDraft={(engine, model) => {
                      const key = buildEngineModelDraftKey(t().id, engine);
                      props.onModelDraftChange?.(
                        key,
                        model === null
                          ? null
                          : { model, effort: appliedConfigByKey()[key]?.effort ?? "" },
                      );
                    }}
                    onChoose={(next) => {
                      props.onSwitchEngine(next);
                      composerTextarea?.focus();
                    }}
                  />
                )}
              </Show>
              <Show when={props.thread && !props.thread.readOnly}>
                <Button
                  size="sm"
                  variant="ghost"
                  class="min-w-0"
                  aria-haspopup="dialog"
                  data-permission-trigger="true"
                  aria-expanded={settingsOpen()}
                  title={permissionTitle()}
                  onClick={() => setSettingsOpen(true)}
                >
                  <Badge
                    tone={effectivePermission() === "auto_trusted" ? "privileged" : "neutral"}
                    class="min-w-0 max-w-full shrink"
                  >
                    <span class="min-w-0 truncate">
                      {effectivePermission() === "auto_trusted"
                        ? tr("Full Auto")
                        : effectivePermission() === "auto_worktree"
                          ? tr("Auto (Worktree)")
                          : tr("Standard")}{" "}
                      · {isMain() || selectedPermission() === "" ? tr("Project") : tr("Thread")}
                    </span>
                  </Badge>
                </Button>
                <Dialog
                  open={settingsOpen()}
                  title={tr("Permissions")}
                  onClose={() => setSettingsOpen(false)}
                >
                  <div class="p-3">
                    <label class="ap-permission-label" for={permissionFieldId}>
                      {isMain() ? tr("Project permissions") : tr("Permissions")}
                    </label>
                    <div class="ap-permission-select">
                      <PermissionIcon />
                      <select
                        class="ap-permission-mode"
                        id={permissionFieldId}
                        aria-label={tr("Tool execution permissions")}
                        aria-describedby={permissionHelpId}
                        data-permission-mode-select={isMain() ? "project" : "thread"}
                        title={permissionTitle()}
                        disabled={modeDisabled()}
                        value={selectedPermission()}
                        onChange={(ev) => {
                          const next = ev.currentTarget.value;
                          ev.currentTarget.value = selectedPermission();
                          if (modeDisabled() || !props.thread || next === selectedPermission())
                            return;
                          if (isPermissionMode(next)) {
                            if (isMain()) props.onUpdateProjectSettings?.({ permissionMode: next });
                            else props.onUpdateThreadPermissionMode?.(props.thread.id, next);
                          } else if (next === "" && inherits())
                            props.onUpdateThreadPermissionMode?.(props.thread.id, null);
                        }}
                      >
                        <Show when={inherits()}>
                          <option value="">{tr("Use project default")}</option>
                        </Show>
                        <For each={ALL_PERMISSION_MODES}>
                          {(mode) => <option value={mode}>{permissionModeLabels[mode]}</option>}
                        </For>
                      </select>
                      <Icon name={ChevronDown} size={14} class="ap-permission-chevron" />
                    </div>
                    <p id={permissionHelpId} class="ap-permission-hint">
                      <Show when={selectedPermission() === ""}>
                        {permissionModeLabels[projectMode()]}.{" "}
                      </Show>
                      <Show when={isMain()}>
                        {tr("For workers and chats. The Coordinator stays read-only.")}{" "}
                      </Show>
                      {permissionModeDescriptions[effectivePermission()]}
                    </p>
                    <Button onClick={() => setSettingsOpen(false)}>{tr("Close")}</Button>
                  </div>
                </Dialog>
              </Show>
              <Show when={props.thread?.readOnly}>
                <Badge>{tr("Read-only")}</Badge>
              </Show>
            </div>
            <Show when={isChat()}>
              <Button
                size="sm"
                variant="ghost"
                data-learn-mode-toggle="true"
                aria-pressed={learnMode()}
                onClick={() => changeLearn(!learnMode())}
              >
                <Icon name={BookOpen} size={14} />
                {tr("Diagram mode")}
              </Button>
            </Show>
            <div class="ap-actions ml-auto flex shrink-0 items-center gap-2">
              <Show when={isTurnActive() && canControlThread() && props.activeTurn}>
                {(turn) => (
                  <button
                    type="button"
                    class="ap-stop"
                    aria-label={tr("Stop Turn")}
                    title={tr("Stop turn")}
                    disabled={!props.isConnected}
                    onClick={() => props.onCancelTurn(turn().id)}
                  >
                    <Icon name={Square} size={13} fill="currentColor" />
                    <span class="sr-only">{tr("Stop Turn")}</span>
                  </button>
                )}
              </Show>
              <button
                type="button"
                class="ap-send"
                aria-label={tr("Send")}
                data-send-mode={queueMode() ? "queue" : "send"}
                title={
                  queueMode()
                    ? tr("Send next")
                    : prefersNewlineOnEnter()
                      ? tr("Send")
                      : tr("Send (Enter) · New line (Shift + Enter)")
                }
                disabled={
                  !props.thread ||
                  !props.isConnected ||
                  !!submissionBlockedReason() ||
                  (promptBlocked() && (isChat() || draftRepository().parsed.kind === "prompt")) ||
                  attachments.busy() ||
                  diagramPending() ||
                  (!hasDraftText() && !quote() && !attachments.items().length)
                }
                onClick={submitPrompt}
              >
                <Icon name={ArrowUp} size={19} />
                <span class="sr-only">{tr("Send")}</span>
              </button>
            </div>
          </div>
        </div>
        <Show when={comparing()}>
          <LazyPanelBoundary
            modal
            title={tr("Couldn't load Compare dialog.")}
            onDismiss={() => setComparing(false)}
          >
            <CompareDialog
              draft={draft()}
              repositories={props.repositories.filter((r) => r.kind !== "folder")}
              initialRepoId={draftRepository().arenaRepoId}
              onClose={() => setComparing(false)}
              circuits={props.engineCircuits}
              now={props.circuitNowMs}
              blocked={
                !props.isConnected ||
                isComposerBlocked() ||
                !canControlThread() ||
                props.startingComparison
              }
              pending={props.startingComparison}
              error={props.lastError?.message}
              onStart={props.onStartArena}
            />
          </LazyPanelBoundary>
        </Show>
        <Show when={canControlThread() && welcome() && !isComposerBlocked()}>
          <div class="ap-starters" classList={{ invisible: hasDraftText() }}>
            <Show when={isChat()}>
              <Button
                variant="ghost"
                size="sm"
                data-learn-starter="true"
                onClick={() => changeLearn(true)}
              >
                <Icon name={BookOpen} size={15} />
                {tr("Explain with diagrams")}
              </Button>
            </Show>
            <For each={suggestions()}>
              {(starter) => (
                <button
                  type="button"
                  disabled={!props.isConnected}
                  title={starter.draft}
                  onClick={() => {
                    setDraft(starter.draft);
                    composerTextarea?.focus();
                  }}
                >
                  <Icon name={starter.icon} size={15} />
                  {starter.title}
                </button>
              )}
            </For>
          </div>
        </Show>
      </fieldset>
    </Show>
  );
  return { attachments, TimelineComposerDock, quoteSelection };
}
