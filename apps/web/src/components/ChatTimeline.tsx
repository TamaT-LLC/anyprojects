import {
  ALL_ENGINE_IDS,
  type EngineId,
  isCommandAllowedForAuthContext,
} from "@anyprojects/contracts";
import { FolderGit2 } from "lucide";
import { createSignal, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { startupStatus } from "../thread-startup.js";
import { createTimelineComposer } from "./chat-timeline/TimelineComposerDock.js";
import { TimelineBanners, TurnStatus } from "./chat-timeline/TimelineStatusDocks.js";
import {
  createTimelineItemRenderer,
  SilentTurnGroup,
  TimelineOrphans,
} from "./chat-timeline/TimelineTurnItems.js";
import { createTimelineModel } from "./chat-timeline/timeline-model.js";
import type { ChatTimelineProps } from "./chat-timeline/timeline-props.js";
import { createTimelineScroll } from "./chat-timeline/timeline-scroll.js";
import { ENGINE_META } from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import { TourButton } from "./TourButton.js";
import { Badge, Button, Dialog, FieldLabel, Input, Notice, Select } from "./ui/index.js";

export { BackgroundTrigger, SilentTurnGroup } from "./chat-timeline/TimelineTurnItems.js";
export {
  type AppliedEngineConfig,
  type ArenaSlashSubmitInput,
  applyBoundedRecordUpdate,
  applySlashCommandToDraft,
  type BtwSlashSubmitInput,
  buildEngineModelDraftKey,
  type EngineModelDraft,
  type ForkSlashSubmitInput,
  findLastUserPromptForTurn,
  formatCoordinatorViolationHeading,
  formatMiddleTruncate,
  INITIAL_VISIBLE_TIMELINE_ITEMS,
  isEmptyCompletedTurn,
  LOAD_OLDER_TIMELINE_STEP,
  MAX_CACHED_COMMAND_CATALOG_KEYS,
  MOBILE_INITIAL_VISIBLE_TIMELINE_ITEMS,
  partitionThreadCoordinatorViolations,
  RESUME_INTERRUPTED_TURN_PROMPT,
  resolveDraftRepository,
  type SwitchEngineInput,
  shouldShowTurnFailureAlert,
  shouldShowTurnInterruptedAlert,
  stripLeadingSlashCommand,
  touchLruKeyOrder,
} from "./chat-timeline/timeline-helpers.js";
export type { ChatTimelineProps } from "./chat-timeline/timeline-props.js";

export function ChatTimeline(props: ChatTimelineProps) {
  const model = createTimelineModel(props);
  const scroll = createTimelineScroll(props, model);
  const { attachments, TimelineComposerDock, quoteSelection } = createTimelineComposer(
    props,
    model,
    scroll,
  );
  const allowed = () =>
    model.canControlThread() &&
    !!props.thread &&
    !model.isChat() &&
    !!props.authContext &&
    isCommandAllowedForAuthContext("ForkThread", props.authContext);
  const [forkId, setForkId] = createSignal<string>();
  const close = () => setForkId(undefined);
  const renderTimelineItem = createTimelineItemRenderer(
    props,
    model,
    { allowed, open: setForkId },
    quoteSelection,
  );
  const { welcome, canControlThread, hiddenOlderCount, timelineGroups } = model;
  const { bindViewport, bindContent, handleScroll, loadOlderMessages, requestOlderHistoryPage } =
    scroll;
  return (
    <div class="ap-chat relative" data-welcome={welcome()} {...attachments.drag}>
      <Show when={attachments.over()}>
        <div
          class="pointer-events-none absolute inset-2 z-50 grid place-items-center rounded-xl border-2 border-dashed ap-line-accent ap-ink-accent"
          style={{ background: "color-mix(in srgb, var(--bg-well) 82%, transparent)" }}
        >
          {tr("Drop here to attach")}
        </div>
      </Show>
      <TimelineBanners timeline={props} model={model} />
      <div ref={bindViewport} onScroll={handleScroll} class="ap-history ap-scroll">
        <div ref={bindContent} class="ap-history-content">
          <Show
            when={props.thread}
            fallback={
              <div class="ap-welcome">
                <Show
                  when={!props.loadingProject}
                  fallback={<span role="status">{tr("Opening project…")}</span>}
                >
                  <Icon name={FolderGit2} size={34} class="ap-ink-accent" />
                  <h2>
                    {(props.projectCount ?? 0) > 0 ? tr("Open a project") : tr("Start a project")}
                  </h2>
                  <p>
                    {tr(
                      "Start with a goal or open a local Git repository. You can connect more repositories as you go.",
                    )}
                  </p>
                  <Show when={props.onRequestCreateProject && canControlThread()}>
                    <div class="flex flex-wrap items-center justify-center gap-3">
                      <button
                        type="button"
                        disabled={!props.isConnected}
                        class="ap-primary"
                        onClick={() => props.onRequestCreateProject?.(false)}
                      >
                        {tr("New project")}
                      </button>
                      <button
                        type="button"
                        disabled={!props.isConnected}
                        class="ap-small"
                        onClick={() => props.onRequestCreateProject?.(true)}
                      >
                        {tr("Open local repository")}
                      </button>
                    </div>
                  </Show>
                  <TourButton onOpen={props.onOpenTour} />
                </Show>
              </div>
            }
          >
            <Show when={props.itemIds.length > 0}>
              <div class="ap-messages">
                <Show when={hiddenOlderCount() > 0}>
                  <div class="flex justify-center pb-1">
                    <Button
                      size="sm"
                      type="button"
                      data-load-older-messages="true"
                      onClick={loadOlderMessages}
                      class="h-auto max-w-full py-1.5 whitespace-normal text-left"
                    >
                      {tr("Show older messages ({count} hidden)", { count: hiddenOlderCount() })}
                    </Button>
                  </div>
                </Show>
                <Show when={hiddenOlderCount() === 0 && props.hasMoreHistory}>
                  <div class="flex flex-col items-center gap-1.5 pb-2">
                    <Show when={props.olderHistoryError}>
                      {(errorMessage) => (
                        <Notice
                          tone="danger"
                          role="alert"
                          data-older-history-error="true"
                          class="flex items-center gap-2 px-3 py-1.5 text-xs"
                        >
                          <span>{errorMessage()}</span>
                          <Button
                            size="sm"
                            type="button"
                            data-retry-older-history="true"
                            disabled={!props.isConnected || Boolean(props.loadingOlderHistory)}
                            onClick={requestOlderHistoryPage}
                            variant="danger"
                            class="shrink-0"
                          >
                            {tr("Retry")}
                          </Button>
                        </Notice>
                      )}
                    </Show>
                    <Button
                      size="sm"
                      type="button"
                      data-load-older-history="true"
                      aria-busy={Boolean(props.loadingOlderHistory)}
                      disabled={Boolean(props.loadingOlderHistory) || !props.isConnected}
                      onClick={requestOlderHistoryPage}
                      class="h-auto max-w-full py-1.5 whitespace-normal text-left"
                    >
                      {props.loadingOlderHistory
                        ? tr("Loading earlier history…")
                        : tr("Load earlier history")}
                    </Button>
                  </div>
                </Show>
                <For each={timelineGroups().keys}>
                  {(key) => {
                    const group = () => timelineGroups().groups.get(key);
                    return (
                      <Show when={group()} fallback={group() ? null : renderTimelineItem(key)}>
                        {(g) => (
                          <SilentTurnGroup
                            group={g()}
                            canFlag={props.canFlagSilentTurn}
                            turns={props.turns}
                            thread={props.thread}
                            onFlagSilentTurn={props.onFlagSilentTurn}
                            renderItem={renderTimelineItem}
                          />
                        )}
                      </Show>
                    );
                  }}
                </For>
              </div>
            </Show>
            <TimelineOrphans timeline={props} model={model} />
            <Show when={props.historyLoading && !props.itemIds.length}>
              <div class="ap-welcome" data-history-loading="true">
                <span role="status">{tr("Loading history…")}</span>
              </div>
            </Show>
            <Show
              when={
                !props.historyLoading && !props.itemIds.length && props.thread?.role === "worker"
              }
            >
              <div class="ap-welcome">
                <h2>{props.thread?.title}</h2>
                <p>
                  {props.thread?.finishSummary ||
                    props.thread?.latestCheckpointSummary ||
                    tr("Send an instruction to this worker to get started.")}
                </p>
                <Show when={props.thread?.finishNextSteps}>{(steps) => <p>{steps()}</p>}</Show>
              </div>
            </Show>
            <TurnStatus timeline={props} model={model} toggleProgress={scroll.toggleProgress} />
          </Show>
        </div>
      </div>

      <Show when={startupStatus(props.thread)}>
        {(status) => (
          <div
            role="status"
            data-thread-startup={status().phase}
            class="flex items-center gap-2 px-3 py-2 text-sm"
          >
            <Badge tone={status().phase === "launch_failed" ? "danger" : "accent"}>
              {status().label}
            </Badge>
            {status().detail}
          </div>
        )}
      </Show>
      <Show
        keyed
        when={allowed() && props.turns?.[forkId() ?? ""]?.threadId === props.thread?.id && forkId()}
      >
        {(id) => {
          const [engine, setEngine] = createSignal<EngineId>(
            props.thread?.preferredEngine ?? "codex",
          );
          const [title, setTitle] = createSignal("");
          return (
            <Dialog open size="sm" title={tr("Fork from here")} onClose={close}>
              <form
                class="space-y-3"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  if (!allowed() || !props.isConnected) return;
                  props.onForkThread({ fromTurnId: id, engine: engine(), title: title().trim() });
                  close();
                }}
              >
                <p class="text-sm ap-ink-muted">
                  {tr(
                    "Start a new Worker with the history through this turn. The original thread stays unchanged.",
                  )}
                </p>
                <FieldLabel class="flex flex-col gap-1">
                  {tr("Engine")}
                  <Select
                    value={engine()}
                    onChange={(ev) => setEngine(ev.currentTarget.value as EngineId)}
                  >
                    <For each={ALL_ENGINE_IDS}>
                      {(e) => <option value={e}>{ENGINE_META[e].label}</option>}
                    </For>
                  </Select>
                </FieldLabel>
                <FieldLabel class="flex flex-col gap-1">
                  {tr("Title (optional)")}
                  <Input value={title()} onInput={(ev) => setTitle(ev.currentTarget.value)} />
                </FieldLabel>
                <div class="flex justify-end gap-2">
                  <Button onClick={close}>{tr("Cancel")}</Button>
                  <Button type="submit" variant="primary" disabled={!props.isConnected}>
                    {tr("Fork from here")}
                  </Button>
                </div>
              </form>
            </Dialog>
          );
        }}
      </Show>
      <TimelineComposerDock />
    </div>
  );
}
