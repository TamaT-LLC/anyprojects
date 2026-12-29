import { isRestartInterruptReason } from "@anyprojects/contracts";
import { GitBranch, GitCompare } from "lucide";
import { For, Show } from "solid-js";
import { t as tr } from "../../i18n/index.js";
import { actionRequest } from "../../project-activity.js";
import { runningLabel } from "../../running-turn.js";
import { ElicitationPromptDock } from "../ElicitationPromptDock.js";
import { Icon } from "../Icon.js";
import { McpReadinessBanner } from "../McpReadinessBanner.js";
import { MobileSyncNotice } from "../MobileSyncNotice.js";
import { PermissionCard } from "../PermissionCard.js";
import { NextAction, WorkSummary } from "../ProjectActivity.js";
import { threadTarget } from "../RepositoryControls.js";
import { Badge, Button, Card, Notice } from "../ui/index.js";
import {
  findLastUserPromptForTurn,
  formatMiddleTruncate,
  isEmptyCompletedTurn,
  RESUME_INTERRUPTED_TURN_PROMPT,
  shouldShowTurnFailureAlert,
  shouldShowTurnInterruptedAlert,
} from "./timeline-helpers.js";
import type { TimelineModel } from "./timeline-model.js";
import type { ChatTimelineProps } from "./timeline-props.js";
import type { TimelineScroll } from "./timeline-scroll.js";

export function TimelineBanners(props: { timeline: ChatTimelineProps; model: TimelineModel }) {
  return (
    <>
      <Show when={props.timeline.mobileSyncNotice}>
        {(notice) => <MobileSyncNotice state={notice()} onReconnect={props.timeline.onReconnect} />}
      </Show>
      <Show when={!props.timeline.isConnected && !props.timeline.mobileSyncNotice}>
        <div
          role="status"
          class="flex items-center justify-center gap-4 ap-fill-privileged-surface p-2 text-sm ap-ink-privileged"
        >
          {tr("Waiting for connection…")}
          <button type="button" class="ap-link" onClick={props.timeline.onReconnect}>
            {tr("Reconnect Now")}
          </button>
        </div>
      </Show>
      {/* Safe Mode Alert Banner */}
      <Show when={props.timeline.safeMode.active}>
        <div class="flex items-center justify-between border-b ap-line-privileged ap-fill-privileged-surface px-4 py-2 text-xs ap-ink-privileged">
          <div class="flex items-center gap-2">
            <Badge tone="privileged" class="shrink-0 font-mono font-bold uppercase">
              {tr("Safe Mode")}
            </Badge>
            <span>
              {props.timeline.safeMode.reason ??
                tr("Crash-loop detected; autonomous outbox workers and subscriptions are paused.")}
            </span>
          </div>
        </div>
      </Show>

      {/* Autonomous Loop Paused Guard Banner */}
      <Show when={!props.model.isChat() && props.timeline.autonomousPaused}>
        <Notice
          tone="caution"
          role="status"
          aria-label={tr("Autonomous Loop Paused")}
          class="flex items-center justify-between gap-3 border-b px-4 py-2 text-xs"
        >
          <div class="flex min-w-0 items-center gap-2">
            <Badge tone="privileged" class="font-mono uppercase">
              {tr("Autonomous Loop Paused")}
            </Badge>
            <span class="truncate ap-ink-privileged">
              {props.timeline.autonomousPauseReason ??
                tr(
                  "Consecutive autonomous turns reached limit ({p0}). Review progress before resuming.",
                  { p0: props.timeline.autonomousTurnsSinceUser },
                )}
            </span>
          </div>
          <Button
            size="sm"
            type="button"
            disabled={!props.timeline.isConnected}
            onClick={props.timeline.onResumeAutonomousLoop}
            class="h-auto max-w-full py-1.5 whitespace-normal text-left"
          >
            {tr("Resume Autonomous Loop")}
          </Button>
        </Notice>
      </Show>

      {/* Command Error Banner */}
      <Show when={props.timeline.lastError}>
        {(err) => (
          <Notice
            tone="danger"
            role="alert"
            data-command-error="true"
            class="flex items-center justify-between border-b px-4 py-2 text-xs"
          >
            <div class="flex items-center gap-2 min-w-0">
              <Badge tone="danger" class="font-mono uppercase">
                {err().code}
              </Badge>
              <div class="min-w-0 wrap-anywhere">{err().message}</div>
            </div>
            <Button
              size="sm"
              type="button"
              onClick={props.timeline.onDismissError}
              variant="ghost"
              class="ml-3 shrink-0"
            >
              {tr("Dismiss")}
            </Button>
          </Notice>
        )}
      </Show>

      <Show
        when={
          props.timeline.thread &&
          ((!props.model.isChat() &&
            (!props.model.isMain() ||
              props.timeline.repositories.length !== 1 ||
              props.timeline.thread.readOnly)) ||
            props.model.currentEngineCircuitState() !== "closed") &&
          props.timeline.thread
        }
      >
        {(t) => (
          <div class="ap-thread-meta">
            <button
              type="button"
              class="min-w-0 truncate ap-hover-ink-accent"
              onClick={() => props.timeline.onOpenPanel("settings")}
              hidden={props.model.isChat()}
              title={tr("Manage repositories")}
            >
              {props.model.isMain()
                ? props.timeline.repositories.length
                  ? tr("{count} repositories · {name} primary", {
                      count: props.timeline.repositories.length,
                      name: threadTarget(t(), props.timeline.repositories),
                    })
                  : tr("Workspace · Connect repository")
                : threadTarget(t(), props.timeline.repositories)}
            </button>
            <Show when={props.timeline.worktreeBranch}>
              {(branch) => (
                <span class="flex min-w-0 items-center gap-1" title={branch()}>
                  <Icon name={GitBranch} size={14} />
                  {formatMiddleTruncate(branch(), 35)}
                </span>
              )}
            </Show>
            <Show when={t().readOnly}>
              <span class="ap-ink-accent">{tr("Read only")}</span>
            </Show>
            <Show when={props.model.currentEngineCircuitState() !== "closed"}>
              <button
                type="button"
                onClick={(ev) =>
                  props.timeline.onOpenUsage
                    ? props.timeline.onOpenUsage(ev.currentTarget)
                    : props.timeline.onOpenPanel("settings")
                }
                class="ap-ink-privileged"
              >
                {props.model.currentEngineCircuitState() === "open"
                  ? props.timeline.engineCircuits[t().preferredEngine]?.limitKind === "overloaded"
                    ? tr("Engine overloaded")
                    : tr("Usage limit reached")
                  : tr("Ready to retry")}
              </button>
            </Show>
            <Show
              when={
                t().arenaGroupId &&
                props.timeline.activity.arenaIds.has(t().arenaGroupId ?? "") &&
                t().arenaGroupId
              }
            >
              {(id) => (
                <button
                  type="button"
                  class="ap-link"
                  onClick={() => props.timeline.onSelectArena(id())}
                >
                  <Icon name={GitCompare} size={14} /> {tr("Back to comparison")}
                </button>
              )}
            </Show>
            <Show when={t().role === "worker"}>
              <button
                type="button"
                class="ap-link"
                onClick={() => props.timeline.onOpenDiff(t().id)}
              >
                {tr("View changes")}
              </button>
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
                    <Badge
                      data-routing-rationale="true"
                      title={rationale()}
                      class="max-w-full shrink whitespace-normal wrap-anywhere font-mono"
                    >
                      {routing().slot}
                    </Badge>
                    <Show when={routing().skipped.length > 0}>
                      <Badge
                        data-routing-fallback="true"
                        title={rationale()}
                        tone="accent"
                        class="max-w-full shrink whitespace-normal wrap-anywhere font-mono"
                      >
                        ↪ {routing().engine} ({routing().skipped[0]?.engine}:{" "}
                        {routing().skipped[0]?.reason})
                      </Badge>
                    </Show>
                    <Show when={routing().slot === "review" && routing().independence !== null}>
                      <Badge
                        data-review-independence={routing().independence ?? "independent"}
                        title={rationale()}
                        tone={routing().independence === "independent" ? "success" : "privileged"}
                        class="max-w-full shrink whitespace-normal break-words font-mono font-semibold"
                      >
                        {routing().independence === "independent"
                          ? tr("Independent ✓")
                          : tr("⚠ Not independent")}
                      </Badge>
                    </Show>
                  </>
                );
              }}
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

export function TurnStatus(props: {
  timeline: ChatTimelineProps;
  model: TimelineModel;
  toggleProgress: TimelineScroll["toggleProgress"];
}) {
  return (
    <>
      <Show
        when={
          !props.timeline.mobileSyncNotice &&
          shouldShowTurnFailureAlert(
            props.timeline.thread,
            props.timeline.activeTurn,
            props.timeline.newChat,
          )
        }
      >
        <Notice
          tone="danger"
          role="alert"
          data-turn-failure-alert="true"
          class="mx-auto my-4 ap-chat-measure px-4 py-3 text-sm"
        >
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0">
              <p class="font-medium">
                {props.timeline.activeTurn?.errorKind === "LocalFolderUnavailableError"
                  ? tr("Check access to the local folder.")
                  : props.timeline.activeTurn?.errorKind === "TimeoutError"
                    ? tr("Timed out waiting for response.")
                    : tr("Couldn’t get a response. Try again or switch engines.")}
              </p>
              <Show when={props.timeline.activeTurn?.errorDetail}>
                {(detail) => (
                  <p class="mt-1 max-h-32 overflow-auto break-words text-xs">{detail()}</p>
                )}
              </Show>
            </div>
            <Show
              when={findLastUserPromptForTurn(
                props.timeline.activeTurn?.id,
                props.timeline.itemIds,
                props.timeline.items,
              )}
            >
              {(retryPrompt) => (
                <Button
                  size="sm"
                  type="button"
                  data-turn-retry-button="true"
                  disabled={
                    !props.timeline.isConnected ||
                    props.timeline.canControlThread === false ||
                    Boolean(props.timeline.composerBlockedReason) ||
                    !!props.timeline.turnPending
                  }
                  onClick={() => props.timeline.onSendPrompt(retryPrompt())}
                  variant="danger"
                  class="shrink-0"
                >
                  {tr("Retry")}
                </Button>
              )}
            </Show>
          </div>
        </Notice>
      </Show>
      <Show
        when={
          !props.timeline.mobileSyncNotice &&
          shouldShowTurnInterruptedAlert(
            props.timeline.thread,
            props.timeline.activeTurn,
            props.timeline.newChat,
          )
        }
      >
        <Notice
          tone="caution"
          role="status"
          data-turn-interrupted-alert="true"
          class="mx-auto my-4 ap-chat-measure px-4 py-3 text-sm"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0">
              <p class="font-medium">
                {isRestartInterruptReason(props.timeline.activeTurn?.errorDetail)
                  ? tr("Turn was interrupted by server restart.")
                  : tr("Turn was interrupted.")}
              </p>
              <p class="mt-0.5 text-xs ap-ink-privileged">
                {tr("Resume from the saved worktree and latest progress.")}
              </p>
            </div>
            <Button
              size="sm"
              type="button"
              data-turn-resume-button="true"
              disabled={
                !props.timeline.isConnected ||
                props.timeline.canControlThread === false ||
                Boolean(props.timeline.composerBlockedReason) ||
                !!props.timeline.turnPending
              }
              onClick={() => props.timeline.onSendPrompt(RESUME_INTERRUPTED_TURN_PROMPT)}
              class="shrink-0"
            >
              {tr("Resume")}
            </Button>
          </div>
        </Notice>
      </Show>
      <Show
        when={
          !props.timeline.mobileSyncNotice &&
          !props.timeline.newChat &&
          props.timeline.thread &&
          props.timeline.activeTurn &&
          props.timeline.activeTurn.threadId === props.timeline.thread.id &&
          isEmptyCompletedTurn(
            props.timeline.activeTurn,
            props.timeline.itemIds,
            props.timeline.items,
            (props.model.turnMediaByTurnId().get(props.timeline.activeTurn.id)?.length ?? 0) > 0,
          )
        }
      >
        <Card
          padding="sm"
          role="status"
          data-empty-turn-alert="true"
          class="mx-auto my-4 ap-chat-measure ap-fill-panel text-sm"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <p class="font-medium">{tr("Turn completed with no assistant response.")}</p>
            <Show
              when={findLastUserPromptForTurn(
                props.timeline.activeTurn?.id,
                props.timeline.itemIds,
                props.timeline.items,
              )}
            >
              {(retryPrompt) => (
                <Button
                  size="sm"
                  type="button"
                  data-turn-retry-button="true"
                  disabled={
                    !props.timeline.isConnected ||
                    props.timeline.canControlThread === false ||
                    Boolean(props.timeline.composerBlockedReason) ||
                    !!props.timeline.turnPending
                  }
                  onClick={() => props.timeline.onSendPrompt(retryPrompt())}
                  class="shrink-0"
                >
                  {tr("Retry")}
                </Button>
              )}
            </Show>
          </div>
        </Card>
      </Show>
      <Show when={props.model.pendingThreadPermissions().length > 0}>
        <div class="ap-messages mt-3">
          <For each={props.model.pendingThreadPermissions()}>
            {(perm) => (
              <PermissionCard
                repositories={props.timeline.repositories}
                onGrantFolder={props.timeline.onGrantFolder}
                permission={perm}
                thread={props.timeline.thread}
                project={props.timeline.project}
                authContext={props.timeline.authContext}
                nowMs={props.timeline.circuitNowMs}
                worktreePath={props.timeline.worktreePath}
                subscriptionName={
                  perm.subscriptionId
                    ? props.timeline.subscriptionsById?.[perm.subscriptionId]?.name
                    : undefined
                }
                canResolvePermissions={
                  props.timeline.isConnected && props.timeline.canResolvePermissions
                }
                canUpdateThreadPermissionMode={props.timeline.canUpdateThreadPermissionMode}
                onResolvePermission={props.timeline.onResolvePermission}
                onApproveAndEnableAutoTrusted={props.timeline.onApproveAndEnableAutoTrusted}
                onApproveAndEnableAutoWorktree={props.timeline.onApproveAndEnableAutoWorktree}
              />
            )}
          </For>
        </div>
      </Show>
      <Show when={props.model.isTurnActive() && !props.timeline.mobileSyncNotice}>
        <div class="ap-working" role="status">
          <span class="animate-pulse" />
          <div class="truncate" aria-live="off">
            {props.timeline.thread?.status === "running"
              ? runningLabel(
                  props.timeline.activeTurn,
                  props.timeline.circuitNowMs,
                  props.model.runningTool(),
                )
              : tr("Working…")}
          </div>
        </div>
      </Show>
      <Show when={props.model.isMain()}>
        <WorkSummary
          next={props.model.next()}
          onToggleProgress={props.toggleProgress}
          activity={props.timeline.activity}
          onOpenDiff={props.timeline.onOpenDiff}
          onOpenPanel={props.timeline.onOpenPanel}
          onSelectThread={props.timeline.onSelectThread}
          onSelectArena={props.timeline.onSelectArena}
        />
      </Show>
    </>
  );
}

export function PrivilegedNotice(props: { timeline: ChatTimelineProps; model: TimelineModel }) {
  return (
    <Show
      when={
        props.model.next()?.kind !== "privileged" ||
        props.model.next()?.id !== props.model.currentThreadPrivileged()?.operationId
          ? props.model.currentThreadPrivileged()
          : undefined
      }
    >
      {(command) => (
        <div class="ap-privileged-notice-wrap">
          <Button
            size="sm"
            type="button"
            data-privileged-notice={command().operationId}
            class="w-full min-w-0 justify-between gap-2 ap-line-privileged ap-fill-privileged-surface ap-ink-privileged"
            onClick={() => props.timeline.onOpenPanel("inspector")}
          >
            <span class="truncate">
              {tr("Privileged command")} · {command().argv[0]}
            </span>
            <span class="shrink-0 font-semibold">{tr("Open inbox")}</span>
          </Button>
        </div>
      )}
    </Show>
  );
}

export function TimelineQuestions(props: { timeline: ChatTimelineProps; model: TimelineModel }) {
  return (
    <Show
      when={
        props.model.pendingThreadElicitations().length > 0 && props.timeline.onResolveElicitation
      }
    >
      {(onResolve) => (
        <details class="ap-batch mb-2" open={props.model.hasPendingSyncElicitation()}>
          <summary>
            {tr("Questions")} · {props.model.pendingThreadElicitations().length}
          </summary>
          <ElicitationPromptDock
            elicitations={props.model.pendingThreadElicitations()}
            draftManager={props.model.elicitationDraftManager}
            authContext={props.timeline.authContext}
            isConnected={props.timeline.isConnected}
            isSubmitting={props.timeline.isSubmittingElicitation}
            nowMs={props.timeline.circuitNowMs}
            onResolve={(input) => onResolve()(input)}
          />
        </details>
      )}
    </Show>
  );
}

export function TimelineActions(props: { timeline: ChatTimelineProps; model: TimelineModel }) {
  return (
    <>
      <Show
        when={
          props.timeline.mcpReadiness &&
          props.timeline.mcpReadiness.threadId === props.timeline.thread?.id &&
          props.timeline.mcpReadiness.turnId === props.timeline.activeTurn?.id &&
          props.timeline.mcpReadiness
        }
      >
        {(frame) => (
          <McpReadinessBanner
            auth={props.timeline.authContext}
            frame={frame()}
            resolve={(attempt, action) =>
              props.timeline.onResolveMcpReadiness?.(
                frame().threadId,
                frame().turnId,
                attempt,
                action,
              )
            }
            cancel={() => props.timeline.onCancelTurn(frame().turnId)}
          />
        )}
      </Show>
      <NextAction
        requestTitle={
          props.timeline.activity.requests &&
          actionRequest(props.timeline.activity.requests, props.model.next())?.title
        }
        next={props.model.next()}
        onOpenPanel={props.timeline.onOpenPanel}
        onSelectArena={props.timeline.onSelectArena}
        onSelectThread={props.timeline.onSelectThread}
        onOpenDiff={props.timeline.onOpenDiff}
      />
    </>
  );
}
