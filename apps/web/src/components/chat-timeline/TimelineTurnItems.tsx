import type {
  BtwChipItem,
  CoordinatorViolation,
  Elicitation,
  HtmlArtifactSummary,
  MediaArtifact,
  MediaDeliveryMode,
  MessageItem,
  Thread,
  ThreadRole,
  ThreadStatus,
  TimelineItem,
  ToolCallItem,
} from "@anyprojects/contracts";
import { formatSanitizedToolDiagnostic } from "@anyprojects/contracts";
import { Blocks, BookmarkPlus, ChevronDown, Terminal } from "lucide";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  on,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { formatSettledElicitationSummary } from "../../elicitation-form.js";
import type { FilePreviewTarget, LocalFileReference } from "../../file-references.js";
import { t as tr } from "../../i18n/index.js";
import { resolveTurnMediaArtifact } from "../../markdown.js";
import type { MediaSessionManager } from "../../media-session.js";
import { toolFailureLabel } from "../../tool-diagnostics.js";
import { SentAttachment, type Target, type Transfer } from "../Attachments.js";
import { EngineBadge, ThreadStatusDot, ToolCallStatusBadge } from "../EngineBadge.js";
import { HtmlArtifactCard } from "../HtmlArtifactCard.js";
import { Icon } from "../Icon.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { MediaGallery } from "../MediaGallery.js";
import { Badge, type BadgeProps, Button, Card, CodeWell, Notice } from "../ui/index.js";
import { RequestBadge } from "../WorkRequestStrip.js";
import { formatCoordinatorViolationHeading } from "./timeline-helpers.js";
import { areStringListsEqual, EMPTY_ELICITATIONS, type TimelineModel } from "./timeline-model.js";
import type { ChatTimelineProps } from "./timeline-props.js";

function areToolCallGroupsEqual(
  a: readonly ToolCallItem[] | undefined,
  b: readonly ToolCallItem[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id) return false;
  }
  return true;
}

export function SilentTurnGroup(props: {
  canFlag?: boolean | undefined;
  group: Map<string, string[]>;
  thread: ChatTimelineProps["thread"];
  turns: ChatTimelineProps["turns"];
  onFlagSilentTurn: ChatTimelineProps["onFlagSilentTurn"];
  renderItem: (id: string) => JSX.Element;
}) {
  return (
    <details data-silent-turn-group="true">
      <summary class="truncate text-xs ap-ink-muted">
        {(props.group.size === 1 &&
          props.turns?.[props.group.keys().next().value ?? ""]?.dispositionHeadline) ||
          tr("Checked {p0} background event(s) · all clear", {
            p0: props.group.size,
          })}
      </summary>
      <For each={[...props.group.keys()]}>
        {(id) => (
          <section class="space-y-2 py-2">
            <For each={props.group.get(id)}>{props.renderItem}</For>
            <Button
              size="sm"
              data-flag-silent-turn={id}
              disabled={props.canFlag === false || props.turns?.[id]?.feedbackRecorded}
              onClick={() => {
                const thread = props.thread;
                if (thread)
                  props.onFlagSilentTurn?.({
                    projectId: thread.projectId,
                    threadId: thread.id,
                    turnId: id,
                  });
              }}
            >
              {tr("Should have notified me")}
            </Button>
          </section>
        )}
      </For>
    </details>
  );
}
export function BackgroundTrigger(props: { trigger: string; item: MessageItem }) {
  return (
    <details
      data-background-trigger={props.trigger}
      data-timeline-item-id={props.item.id}
      data-message-id={props.item.id}
      class="text-xs ap-ink-muted"
    >
      <summary class="cursor-pointer">
        {tr("Background event")} · {props.trigger}
      </summary>
      <div class="whitespace-pre-wrap break-words">{props.item.text}</div>
    </details>
  );
}

function MessageCard(props: {
  requests: readonly import("@anyprojects/contracts").WorkRequestView[] | undefined;
  transfer: Transfer | undefined;
  target: Target | undefined;
  readonly onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  readonly resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  item: MessageItem;
  isPendingAck: boolean;
  resolveMediaArtifact?: ((src: string) => MediaArtifact | undefined) | undefined;
  mediaSession?: MediaSessionManager | undefined;
  mediaDeliveryMode?: MediaDeliveryMode | undefined;
  canPromoteRule?: ((message: MessageItem) => boolean) | undefined;
  onPromoteRule?: ((message: MessageItem) => void) | undefined;
}) {
  const isUser = () => props.item.role === "user";
  const isThought = () => props.item.role === "thought";
  const isEmptyInterrupted = () =>
    props.item.status === "interrupted" && props.item.text.trim().length === 0;

  return (
    <Show when={!isEmptyInterrupted()}>
      <Show
        when={!isThought()}
        fallback={
          <div
            data-timeline-item-id={props.item.id}
            data-message-id={props.item.id}
            data-message-role={props.item.role}
            data-message-status={props.item.status}
            class="my-1.5 rounded-lg border ap-line-subtle ap-fill-panel px-3.5 py-2.5"
          >
            <div class="mb-1 flex items-center gap-2 text-xs font-mono ap-ink-subtle">
              <span>{tr("Thought")}</span>
              <Show when={props.item.status === "streaming"}>
                <span class="h-1.5 w-1.5 rounded-full ap-fill-accent animate-pulse" />
              </Show>
            </div>
            <div class="text-sm leading-relaxed ap-ink-muted whitespace-pre-wrap break-words">
              {props.item.text}
            </div>
          </div>
        }
      >
        <div
          data-timeline-item-id={props.item.id}
          data-message-id={props.item.id}
          data-message-role={props.item.role}
          data-message-status={props.item.status}
          tabIndex={-1}
          class={isUser() ? "ap-bubble" : "ap-reply"}
        >
          <div
            class={
              props.requests?.length
                ? "flex flex-wrap items-center gap-2"
                : "flex items-center gap-2"
            }
          >
            <Show when={!isUser()} fallback={<span class="sr-only">{tr("You")}</span>}>
              <span class="ap-author">
                <Icon name={Blocks} size={17} class="ap-ink-accent" />
                AnyProjects
              </span>
            </Show>
            <For each={props.requests}>{(r) => <RequestBadge request={r} />}</For>
            <Show when={props.item.role === "assistant" && props.item.model}>
              {(model) => (
                <span
                  data-reply-model
                  class="min-w-0 truncate font-mono text-xs leading-5 ap-ink-muted"
                  title={model()}
                >
                  {model()}
                </span>
              )}
            </Show>
            <Show when={props.isPendingAck}>
              <Badge tone="neutral" class="font-mono ap-ink-muted">
                {tr("sending…")}
              </Badge>
            </Show>
            <Show when={props.item.status === "streaming"}>
              <Badge tone="accent" class="items-center gap-1 font-mono">
                <span class="h-1.5 w-1.5 rounded-full ap-fill-accent animate-pulse" />
                {tr("streaming")}
              </Badge>
            </Show>
            <Show when={props.item.status === "interrupted"}>
              <Badge tone="privileged" class="font-mono">
                {tr("interrupted")}
              </Badge>
            </Show>
            <Show when={!props.isPendingAck && props.canPromoteRule?.(props.item)}>
              <button
                type="button"
                data-promote-context-rule
                class="ap-promote-rule"
                aria-label={tr("Save as project rule")}
                title={tr("Save as project rule")}
                onClick={() => props.onPromoteRule?.(props.item)}
              >
                <Icon name={BookmarkPlus} size={15} />
              </button>
            </Show>
          </div>

          <For each={props.item.attachments}>
            {(item) => (
              <Show when={props.transfer && props.target}>
                {(target) => (
                  <SentAttachment
                    target={target()}
                    transfer={props.transfer as Transfer}
                    item={item}
                  />
                )}
              </Show>
            )}
          </For>
          {/* Single text field rendered identically during streaming & after completion */}
          <MarkdownRenderer
            text={props.item.text}
            streaming={props.item.status === "streaming"}
            turnId={props.item.turnId}
            resolveMediaArtifact={props.resolveMediaArtifact}
            resolveFileReferenceUrl={props.resolveFileReferenceUrl}
            onPreviewFile={props.onPreviewFile}
            mediaSession={props.mediaSession}
            mediaDeliveryMode={props.mediaDeliveryMode}
          />
        </div>
      </Show>
    </Show>
  );
}

function CoordinatorViolationCard(props: {
  readonly violation: CoordinatorViolation;
  readonly threadRole?: ThreadRole | undefined;
  readonly onDismiss?: ((violationId: string) => void) | undefined;
}) {
  const isBlocked = () => props.violation.kind === "disallowed_tool";
  const isWorkerReadOnly = () => isBlocked() && props.threadRole === "worker";
  return (
    <Notice
      tone={isBlocked() ? "danger" : "caution"}
      role="alert"
      data-coordinator-violation={props.violation.id}
      data-violation-kind={props.violation.kind}
      class="my-2 px-3.5 py-2.5 text-xs"
    >
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <Badge
              tone={isBlocked() ? "danger" : "privileged"}
              class="font-mono font-semibold uppercase"
            >
              {props.violation.kind}
            </Badge>
            <span class="font-semibold">
              {formatCoordinatorViolationHeading(props.violation, props.threadRole)}
            </span>
          </div>
          <p class="mt-1 break-words font-mono text-xs opacity-90">{props.violation.detail}</p>
          <Show when={isBlocked()}>
            <p class="mt-1 text-xs opacity-80">
              {isWorkerReadOnly()
                ? tr(
                    "Read-only workers cannot edit files or run shell commands. Use built-in read/diff MCP tools (git_diff, git_summary, list_files, search_files).",
                  )
                : tr(
                    "Coordinator threads cannot edit files or run shell commands. Delegate them to a worker or use an approved MCP tool.",
                  )}
            </p>
          </Show>
        </div>
        <Show when={props.onDismiss}>
          {(onDismiss) => (
            <Button
              size="sm"
              type="button"
              aria-label={tr("Dismiss policy notice")}
              onClick={() => onDismiss()(props.violation.id)}
              variant="ghost"
              class="shrink-0"
            >
              {tr("Dismiss")}
            </Button>
          )}
        </Show>
      </div>
    </Notice>
  );
}

function SettledElicitationCard(props: { readonly elicitation: Elicitation }) {
  const summary = createMemo(() => formatSettledElicitationSummary(props.elicitation));
  const badgeTone = (): NonNullable<BadgeProps["tone"]> => {
    switch (summary().statusTone) {
      case "emerald":
        return "success";
      case "amber":
        return "privileged";
      case "rose":
        return "danger";
      case "zinc":
        return "neutral";
    }
  };
  return (
    <Card
      padding="sm"
      data-settled-elicitation={props.elicitation.id}
      data-elicitation-status={props.elicitation.status}
      data-elicitation-delivery-status={props.elicitation.deliveryStatus}
      class="my-1.5 ap-line-subtle ap-fill-panel text-xs"
    >
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="min-w-0 max-w-full truncate font-medium ap-ink-default">
            {props.elicitation.message || tr("Agent question")}
          </span>
          <Badge tone={badgeTone()} class="shrink-0 font-mono font-semibold uppercase">
            {summary().statusLabel}
          </Badge>
        </div>
        <Show when={summary().rows.length > 0}>
          <dl class="space-y-1 border-t ap-line-subtle pt-1.5 text-xs">
            <For each={summary().rows}>
              {(row) => (
                <div class="flex flex-wrap items-baseline gap-1.5">
                  <dt class="ap-ink-muted">{row.label}:</dt>
                  <dd
                    data-elicitation-answer={row.key}
                    data-redacted={row.isRedacted ? "true" : undefined}
                    class={
                      row.isRedacted
                        ? "font-mono text-xs ap-ink-privileged"
                        : "font-medium ap-ink-default break-words"
                    }
                  >
                    {row.valueText}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
        <Show when={summary().deliveryNotice}>
          {(notice) => (
            <Notice
              tone="caution"
              role="note"
              data-elicitation-delivery-notice="true"
              class="px-2 py-1 text-xs"
            >
              {notice()}
            </Notice>
          )}
        </Show>
      </div>
    </Card>
  );
}

function ToolCallCard(props: {
  item: ToolCallItem;
  group: readonly ToolCallItem[] | undefined;
  items: Readonly<Record<string, TimelineItem>>;
  defaultOpen?: boolean | undefined;
  settledByToolCallId?: ReadonlyMap<string, readonly Elicitation[]> | undefined;
}) {
  const [feedback, setFeedback] = createSignal<"Copied" | "Copy failed" | null>(null);
  let reset: AbortSignal | undefined;
  const clear = () => setFeedback(null);
  onCleanup(() => reset?.removeEventListener("abort", clear));
  const copy = async () => {
    const item = props.item;
    try {
      await navigator.clipboard.writeText(
        formatSanitizedToolDiagnostic({
          attribution: item.failureAttribution ?? null,
        }),
      );
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    }
    reset?.removeEventListener("abort", clear);
    reset = AbortSignal.timeout(2000);
    reset.addEventListener("abort", clear, { once: true });
  };
  const [isOpen, setIsOpen] = createSignal(untrack(() => Boolean(props.defaultOpen)));
  createEffect(
    on(
      () => props.defaultOpen,
      (nextDefault) => {
        if (nextDefault) {
          setIsOpen(true);
        }
      },
      { defer: true },
    ),
  );
  const entryIds = createMemo(
    () => (props.group ? props.group.map((g) => g.id) : [props.item.id]),
    undefined,
    { equals: areStringListsEqual },
  );
  const linkedElicitations = createMemo<readonly Elicitation[]>(() => {
    const map = props.settledByToolCallId;
    if (!map || map.size === 0) return EMPTY_ELICITATIONS;
    const out: Elicitation[] = [];
    for (const callId of entryIds()) {
      const list = map.get(callId);
      if (list) {
        out.push(...list);
      }
    }
    return out.length > 0 ? out : EMPTY_ELICITATIONS;
  });
  return (
    <>
      <details
        class="ap-tool"
        data-timeline-item-id={props.item.id}
        open={isOpen()}
        onToggle={(ev) => setIsOpen(ev.currentTarget.open)}
      >
        <summary>
          <Icon name={Terminal} size={15} />
          <Show
            when={props.group}
            fallback={
              <>
                <span class="truncate">{props.item.toolName}</span>
                <ToolCallStatusBadge status={props.item.status} />
              </>
            }
          >
            {(group) => (
              <span>
                {group().length} {tr("steps completed")}
              </span>
            )}
          </Show>
          <Icon name={ChevronDown} class="ml-auto" size={15} />
        </summary>
        <Show when={isOpen()}>
          <ol class="ap-scroll max-h-60 overflow-auto">
            <For each={entryIds()}>
              {(callId) => {
                const call = () => {
                  const live = props.items[callId];
                  return live?.kind === "toolCall" ? live : props.item;
                };
                return (
                  <li class="break-words whitespace-pre-wrap px-3 py-2 font-mono text-xs ap-ink-default">
                    <strong>{call().toolName}</strong> · {call().toolKind}
                    <div class="break-all mt-1 ap-ink-muted">{call().inputSummary}</div>
                    <Show when={call().outputSummary}>
                      {(output) => (
                        <CodeWell
                          class={`mt-2 rounded border p-2 whitespace-pre-wrap break-all ${
                            call().status === "failed"
                              ? "ap-line-danger ap-fill-danger-surface ap-ink-danger"
                              : "ap-line-strong ap-fill-well ap-ink-default"
                          }`}
                        >
                          {output()}
                        </CodeWell>
                      )}
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
        </Show>
      </details>
      <Show when={toolFailureLabel(props.item)}>
        {(label) => (
          <div class="flex min-w-0 flex-wrap items-center justify-between gap-2 px-2 pb-2 text-xs">
            <span class="break-words ap-ink-danger">{label()}</span>
            <Button
              size="sm"
              type="button"
              data-copy-diagnostic=""
              class="shrink-0"
              aria-live="polite"
              onClick={copy}
            >
              {tr(feedback() ?? "Copy diagnostic")}
            </Button>
          </div>
        )}
      </Show>
      <Show when={linkedElicitations().length > 0}>
        <For each={linkedElicitations()}>
          {(elicit) => <SettledElicitationCard elicitation={elicit} />}
        </For>
      </Show>
    </>
  );
}

function btwStatusBadgeTone(status: ThreadStatus): NonNullable<BadgeProps["tone"]> {
  switch (status) {
    case "running":
      return "accent";
    case "completed":
      return "success";
    case "awaiting_permission":
    case "needs_input":
      return "privileged";
    case "failed":
    case "blocked":
      return "danger";
    case "reminded":
      return "accent";
    default:
      return "neutral";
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
    <Button
      size="sm"
      type="button"
      data-timeline-item-id={props.chip.id}
      data-btw-chip-id={props.chip.id}
      data-btw-worker-id={props.chip.workerThreadId}
      data-btw-readonly={readOnly() ? "true" : "false"}
      aria-label={tr("Open /btw thread: {p0}", { p0: props.chip.title })}
      onClick={() => props.onSelectThread(props.chip.workerThreadId)}
      class="group h-auto w-fit max-w-full flex-wrap justify-start gap-2 py-1.5 whitespace-normal text-left ap-line-accent ap-fill-accent-surface ap-ink-accent"
    >
      <Badge tone="accent" class="font-mono uppercase">
        /btw
      </Badge>
      <Show when={engine()}>{(eng) => <EngineBadge engine={eng()} compact />}</Show>
      <Show when={readOnly()}>
        <Badge tone="accent" class="font-mono uppercase">
          {tr("read-only")}
        </Badge>
      </Show>
      <span class="max-w-80 truncate font-medium ap-ink-default">{props.chip.title}</span>
      <Badge tone={btwStatusBadgeTone(status())} class="items-center gap-1 font-mono uppercase">
        <ThreadStatusDot status={status()} />
        {tr(status())}
      </Badge>
      <span class="ap-ink-accent transition-transform group-hover:translate-x-0.5">→</span>
    </Button>
  );
}

export function createTimelineItemRenderer(
  props: ChatTimelineProps,
  model: TimelineModel,
  fork: { allowed: () => boolean; open: (id: string) => void },
  quoteSelection: (quote: import("../selection.js").Quote) => void,
) {
  const {
    effectiveMediaSession,
    effectiveDeliveryMode,
    timeline,
    latestTurnId,
    turnMediaByTurnId,
    partitionedSettledElicitations,
    turnFooterByItemId,
    isContextBoundary,
    isPendingMessage,
    attachmentTarget,
  } = model;
  const renderTimelineItem = (itemId: string) => {
    const item = () => props.items[itemId];
    const forkTurn = () => {
      const entry = item();
      if (
        !fork.allowed() ||
        !entry ||
        entry.kind === "btwChip" ||
        model.lastVisibleItemIdByTurn().get(entry.turnId) !== itemId
      )
        return;
      const turn = props.turns?.[entry.turnId];
      if (
        turn &&
        turn.threadId === props.thread?.id &&
        (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
      )
        return turn.id;
    };
    const initialKind = untrack(() => props.items[itemId]?.kind);
    const renderResolved = (resolved: () => TimelineItem) => {
      const kind = initialKind ?? resolved().kind;
      if (kind === "message") {
        const message = () => resolved() as MessageItem;
        const background = () => {
          const item = message();
          if (item.role !== "user") return;
          const turn =
            props.turns?.[item.turnId] ??
            (props.activeTurn?.id === item.turnId ? props.activeTurn : undefined);
          return turn?.triggerKind === "user" ? undefined : turn?.triggerKind;
        };
        return (
          <Show
            when={background()}
            fallback={
              <>
                <Show when={props.divider === itemId}>
                  <div data-unread-divider="true" class="flex items-center gap-2 py-2">
                    <hr class="flex-1 ap-line-accent" />
                    <Badge tone="accent">{tr("New reply")}</Badge>
                    <hr class="flex-1 ap-line-accent" />
                  </div>
                </Show>
                <MessageCard
                  requests={
                    message().role === "user"
                      ? props.activity.requests?.origin.get(itemId)
                      : undefined
                  }
                  transfer={props.transfer}
                  target={attachmentTarget()}
                  item={resolved() as MessageItem}
                  isPendingAck={isPendingMessage(itemId)}
                  resolveFileReferenceUrl={props.resolveFileReferenceUrl}
                  onPreviewFile={props.onPreviewFile}
                  resolveMediaArtifact={(src) =>
                    resolveTurnMediaArtifact(
                      turnMediaByTurnId().get((resolved() as MessageItem).turnId),
                      (resolved() as MessageItem).turnId,
                      src,
                    )
                  }
                  mediaSession={effectiveMediaSession()}
                  mediaDeliveryMode={effectiveDeliveryMode()}
                  canPromoteRule={props.canPromoteRule}
                  onPromoteRule={props.onPromoteRule}
                />
              </>
            }
          >
            {(trigger) => <BackgroundTrigger trigger={trigger()} item={message()} />}
          </Show>
        );
      }
      if (kind === "interactive") {
        const item = () => resolved() as HtmlArtifactSummary;
        return (
          <div class="ap-html-slot" data-timeline-item-id={itemId}>
            <div
              class="ap-html-card"
              data-interactive={itemId}
              data-html-artifact-id={itemId}
              tabIndex={-1}
            >
              <header>
                <strong>{item().title}</strong>
                <span>{tr("Revision {p0}", { p0: String(item().revision) })}</span>
                <Show when={item().submittedRevision === item().revision}>
                  <span>{tr("Submitted")}</span>
                </Show>
                <Show when={item().untrusted}>
                  <span>{tr("Read only")}</span>
                </Show>
                <button
                  type="button"
                  data-open-surface
                  disabled={!props.openSurface}
                  onClick={() => props.openSurface?.(itemId)}
                >
                  {tr("Open surface")}
                </button>
              </header>
            </div>
          </div>
        );
      }
      if (kind === "htmlArtifact" || kind === "html") {
        return (
          <HtmlArtifactCard
            artifact={resolved() as HtmlArtifactSummary}
            request={props.requestHtmlArtifact}
            onQuoteSelection={
              model.isChat() && model.canControlThread() ? quoteSelection : undefined
            }
            ready={props.isConnected}
          />
        );
      }
      if (kind === "toolCall") {
        const toolGroup = createMemo(() => timeline().groups.get(itemId), undefined, {
          equals: areToolCallGroupsEqual,
        });
        return (
          <ToolCallCard
            item={resolved() as ToolCallItem}
            group={toolGroup()}
            items={props.items}
            defaultOpen={
              (resolved() as ToolCallItem).status === "failed" &&
              (resolved() as ToolCallItem).turnId === latestTurnId()
            }
            settledByToolCallId={partitionedSettledElicitations().byToolCallId}
          />
        );
      }
      const btwItem = () => resolved() as BtwChipItem;
      return (
        <BtwChipCard
          chip={btwItem()}
          workerThread={props.threads[btwItem().workerThreadId]}
          onSelectThread={props.onSelectThread}
        />
      );
    };
    return (
      <>
        <Show when={item()}>{(resolved) => renderResolved(resolved)}</Show>
        <Show when={turnFooterByItemId().get(itemId)}>
          {(footer) => (
            <>
              <Show when={footer().media}>
                {(mediaList) => (
                  <section
                    aria-label={tr("Turn Media Strip")}
                    data-turn-media-strip={footer().turnId}
                    class="mt-1"
                  >
                    <MediaGallery
                      artifacts={mediaList()}
                      mediaSession={effectiveMediaSession()}
                      mediaDeliveryMode={effectiveDeliveryMode()}
                      label={tr("Turn media attachments")}
                    />
                  </section>
                )}
              </Show>
              <Show when={footer().elicitations}>
                {(settledList) => (
                  <For each={settledList()}>
                    {(elicit) => <SettledElicitationCard elicitation={elicit} />}
                  </For>
                )}
              </Show>
              <Show when={footer().violations}>
                {(violations) => (
                  <For each={violations()}>
                    {(violation) => (
                      <CoordinatorViolationCard
                        violation={violation}
                        threadRole={props.thread?.role}
                        onDismiss={props.onDismissCoordinatorViolation}
                      />
                    )}
                  </For>
                )}
              </Show>
            </>
          )}
        </Show>
        <Show when={forkTurn()}>
          {(id) => (
            <div class="flex justify-end">
              <Button
                size="sm"
                variant="ghost"
                disabled={!props.isConnected}
                data-fork-from-turn={id()}
                onClick={() => fork.open(id())}
              >
                {tr("Fork from here")}
              </Button>
            </div>
          )}
        </Show>
        <Show when={isContextBoundary(itemId)}>
          <p
            role="note"
            class="my-5 border-t ap-line-strong pt-3 text-center text-xs leading-relaxed ap-ink-muted"
          >
            {tr("Messages above are saved in your history. The assistant starts fresh here.")}
          </p>
        </Show>
      </>
    );
  };
  return renderTimelineItem;
}

export function TimelineOrphans(props: { timeline: ChatTimelineProps; model: TimelineModel }) {
  return (
    <>
      <Show when={props.model.orphanTurnMediaEntries().length > 0}>
        <div class="ap-messages mt-3">
          <For each={props.model.orphanTurnMediaEntries()}>
            {([turnId, artifacts]) => (
              <section aria-label={tr("Turn Media Strip")} data-turn-media-strip={turnId}>
                <MediaGallery
                  artifacts={artifacts}
                  mediaSession={props.model.effectiveMediaSession()}
                  mediaDeliveryMode={props.model.effectiveDeliveryMode()}
                  label={tr("Turn media attachments")}
                />
              </section>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.model.partitionedSettledElicitations().orphan.length > 0}>
        <div class="ap-messages mt-2">
          <For each={props.model.partitionedSettledElicitations().orphan}>
            {(elicit) => <SettledElicitationCard elicitation={elicit} />}
          </For>
        </div>
      </Show>
      <Show when={props.model.threadViolations().orphan.length > 0}>
        <div class="ap-messages mt-2">
          <For each={props.model.threadViolations().orphan}>
            {(violation) => (
              <CoordinatorViolationCard
                violation={violation}
                threadRole={props.timeline.thread?.role}
                onDismiss={props.timeline.onDismissCoordinatorViolation}
              />
            )}
          </For>
        </div>
      </Show>
    </>
  );
}
