import type { PullRequestInfo, WorkRequestView } from "@anyprojects/contracts";
import {
  ArrowUpRight,
  Check,
  GitCompare,
  MessageSquare,
  Pause,
  Play,
  Reply,
  RotateCcw,
  User,
} from "lucide";
import { createMemo, createSignal, For, onCleanup, onMount, Show, useContext } from "solid-js";
import { t as tr } from "../i18n/index.js";
import {
  closeExplanation,
  PlanControlContext,
  type PlanSummary,
  reasonLabel,
  statusLabel,
} from "../work-requests.js";
import { Icon } from "./Icon.js";
import { Badge, Button, Card, Dialog } from "./ui/index.js";

export type RequestDialog = "all" | "closed" | undefined;

export interface RequestActions {
  dialog: RequestDialog;
  setDialog: (dialog: RequestDialog) => void;
  canManage: boolean;
  prs: Readonly<Record<string, readonly PullRequestInfo[]>>;
  onLocate: (messageId: string) => void;
  onClose: (projectId: string, id: string) => void;
  onReopen: (projectId: string, id: string) => void;
}

const tones = {
  waiting_on_user: "privileged",
  running: "accent",
  waiting: "neutral",
  closed: "success",
} as const;

export function RequestBadge(props: {
  request: WorkRequestView;
  detail?: boolean;
  compact?: boolean;
}) {
  const status = () => props.request.derivedStatus;
  return (
    <Badge
      data-request-status={status()}
      tone={tones[status()]}
      title={`${props.request.title} · ${tr(statusLabel[status()])}`}
    >
      <span class="block min-w-0 truncate">
        {status() === "closed" && "✓ "}
        {tr(props.compact ? reasonLabel[props.request.subStatus] : statusLabel[status()])}
        <Show when={props.detail && !props.compact && status() !== "closed"}>
          {" "}
          · {tr(reasonLabel[props.request.subStatus])}
        </Show>
      </span>
    </Badge>
  );
}

function prLink(r: WorkRequestView, prs: RequestActions["prs"]) {
  // waits には終了した監視も残る。サーバーが稼働中と判定した世代を優先する。
  const active = r.closeBlockers.filter((key) => key.startsWith("pr_watch:"));
  if (active.length > 1) return;
  const current = active[0];
  const watches = r.waits.filter((w) => w.kind === "pr_watch");
  if (current) {
    const watch = watches.find((w) =>
      w.runId
        ? current === `pr_watch:${w.subscriptionId}:${w.runId}`
        : current.slice(0, current.lastIndexOf(":")) === `pr_watch:${w.subscriptionId}`,
    );
    return watch ? `https://github.com/${watch.repo}/pull/${watch.prNumber}` : undefined;
  }
  const urls = new Set(
    r.threadIds
      .flatMap((id) => (prs[id] ?? []).map((p) => p.prUrl.trim()))
      .filter((url) => /^https?:\/\//i.test(url)),
  );
  for (const watch of watches) urls.add(`https://github.com/${watch.repo}/pull/${watch.prNumber}`);
  return urls.size === 1 ? [...urls][0] : undefined;
}

function canToggleHold(s: PlanSummary) {
  return s.status === "running" || (s.status === "blocked" && s.hold);
}

function visibleSummary(s: PlanSummary | undefined) {
  return s && (s.totalShards > 0 || canToggleHold(s)) ? s : undefined;
}

export function PlanControls(props: {
  projectId: string;
  summary: PlanSummary;
  compact?: boolean;
  disabled?: boolean;
}) {
  const controls = useContext(PlanControlContext);
  const s = () => props.summary;
  const progress = () =>
    tr("Approved {p0}/{p1} · Rounds {p2}/{p3}", {
      p0: s().approvedShards,
      p1: s().totalShards,
      p2: s().usedReviewRounds,
      p3: s().maxReviewRounds,
    });
  const label = () => tr(s().hold ? "Resume" : "Hold at next boundary");
  return (
    <Show when={visibleSummary(s())}>
      <div class="flex min-w-0 flex-wrap items-center gap-1 text-xs">
        <Show when={s().totalShards > 0}>
          <Badge data-request-swarm-progress={s().planId} title={progress()} tone="accent">
            <span class="block min-w-0 truncate">
              {props.compact
                ? tr("Approved {p0}/{p1}", { p0: s().approvedShards, p1: s().totalShards })
                : progress()}
            </span>
          </Badge>
        </Show>
        <Show when={canToggleHold(s())}>
          <Show when={s().hold}>
            <Badge tone="privileged">
              {tr(s().draining ? "Stopping at next boundary" : "Paused at boundary")}
            </Badge>
          </Show>
          <Button
            size="sm"
            variant="ghost"
            data-request-plan-hold={s().planId}
            disabled={props.disabled || !controls?.canManage}
            aria-label={label()}
            title={label()}
            onClick={() => controls?.setHold(props.projectId, s().planId, !s().hold)}
          >
            <Show when={props.compact} fallback={label()}>
              <Icon name={s().hold ? Play : Pause} size={15} />
            </Show>
          </Button>
        </Show>
      </div>
    </Show>
  );
}

interface StripProps {
  requests: readonly WorkRequestView[];
  actions: RequestActions;
  target: WorkRequestView | undefined;
  onReply: (id?: string) => void;
  onSelectThread: (id: string) => void;
  onSelectArena: (id: string) => void;
}

export function WorkRequestStrip(props: StripProps) {
  const dialog = () => props.actions.dialog;
  const { setDialog } = props.actions;
  const [mobile, setMobile] = createSignal(false);
  const [narrow, setNarrow] = createSignal(false);
  function observeStrip(strip: HTMLElement) {
    const observer = new ResizeObserver(() => {
      const workspace = strip.closest(".ap-main");
      setNarrow((workspace ?? strip).clientWidth < 600);
    });
    observer.observe(strip);
    onCleanup(() => observer.disconnect());
  }
  onMount(() => {
    const media = window.matchMedia("(width < 640px)");
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener("change", sync);
    onCleanup(() => media.removeEventListener("change", sync));
  });
  const closed = createMemo(() => props.requests.filter((r) => r.derivedStatus === "closed"));
  const open = createMemo(() => props.requests.filter((r) => r.derivedStatus !== "closed"));
  const summary = createMemo(() => {
    const parts = [tr("Requests")];
    for (const state of ["waiting_on_user", "running", "waiting"] as const) {
      const count = open().filter((r) => r.derivedStatus === state).length;
      if (count) parts.push(`${tr(statusLabel[state])} ${count}`);
    }
    return parts.join(" · ");
  });
  const dismiss = () => setDialog(undefined);
  onCleanup(dismiss);
  function row(r: WorkRequestView, expanded: boolean) {
    const compact = () => !expanded && narrow();
    const done = () => r.derivedStatus === "closed";
    const blocker = () => (!done() && !r.canClose ? closeExplanation(r.closeBlockers) : undefined);
    const message = () => r.latestReportMessageId ?? r.originMessageId;
    const locate = (id: string) => {
      dismiss();
      props.actions.onLocate(id);
    };
    const title = () =>
      [r.title, r.next && tr("Next: {p0}", { p0: r.next })].filter(Boolean).join(" · ");
    return (
      <div
        data-request-id={r.id}
        class={
          expanded
            ? "min-w-0 space-y-2"
            : visibleSummary(r.planSummary)
              ? "flex min-w-0 flex-wrap items-center gap-1 text-xs"
              : "flex min-w-0 items-center gap-1 text-xs"
        }
      >
        <RequestBadge request={r} detail compact={compact()} />
        <Show
          when={message()}
          fallback={
            <div class={expanded ? "wrap-anywhere" : "min-w-0 flex-1 truncate"} title={title()}>
              {title()}
            </div>
          }
        >
          {(id) => (
            <Button
              variant="ghost"
              size="sm"
              data-request-jump={id()}
              class={
                expanded
                  ? "h-auto! w-full justify-start! px-0! text-left"
                  : "min-w-0 flex-1 justify-start! px-1!"
              }
              title={`${r.latestReportMessageId ? tr("Latest report") : tr("Original message")} · ${title()}`}
              onClick={() => locate(id())}
            >
              <span
                class={
                  expanded
                    ? "block min-w-0 whitespace-normal wrap-anywhere"
                    : "block min-w-0 truncate"
                }
              >
                {title()}
              </span>
              <Icon name={ArrowUpRight} size={13} class="shrink-0" />
            </Button>
          )}
        </Show>
        <Show when={expanded && r.closure?.summary}>
          {(s) => <div class="ap-help wrap-anywhere">{s()}</div>}
        </Show>
        <div
          class={
            expanded ? "flex flex-wrap items-center gap-1" : "flex shrink-0 items-center gap-1"
          }
        >
          <Show when={r.latestReportMessageId && r.originMessageId}>
            {(id) => (
              <Button
                variant="ghost"
                size="sm"
                class="px-1!"
                title={tr("Original message")}
                aria-label={tr("Original message")}
                data-request-jump={id()}
                onClick={() => locate(id())}
              >
                <Icon name={MessageSquare} size={15} />
                {expanded && tr("Original message")}
              </Button>
            )}
          </Show>
          <Show when={r.threadIds.length === 1 && r.threadIds[0]}>
            {(id) => (
              <Button
                size="sm"
                variant="ghost"
                class="px-1!"
                aria-label={tr("Worker")}
                title={tr("Worker")}
                onClick={() => {
                  dismiss();
                  props.onSelectThread(id());
                }}
              >
                <Show when={compact()} fallback={tr("Worker")}>
                  <Icon name={User} size={15} />
                </Show>
              </Button>
            )}
          </Show>
          <Show when={r.arenaIds.length === 1 && r.arenaIds[0]}>
            {(id) => (
              <Button
                size="sm"
                variant="ghost"
                class="px-1!"
                title={tr("Compare")}
                aria-label={tr("Compare")}
                onClick={() => {
                  dismiss();
                  props.onSelectArena(id());
                }}
              >
                <Icon name={GitCompare} size={15} />
                {expanded && tr("Compare")}
              </Button>
            )}
          </Show>
          <Show when={prLink(r, props.actions.prs)}>
            {(url) => (
              <a class="ap-link px-1" href={url()} target="_blank" rel="noopener noreferrer">
                PR ↗
              </a>
            )}
          </Show>
          <Button
            size="sm"
            class={compact() ? "px-1!" : ""}
            aria-label={tr("Reply")}
            title={tr("Reply")}
            data-request-reply
            disabled={!props.actions.canManage}
            onClick={() => {
              dismiss();
              props.onReply(r.id);
            }}
          >
            <Show when={compact()} fallback={tr("Reply")}>
              <Icon name={Reply} size={15} />
            </Show>
          </Button>
          <div title={blocker()}>
            <Button
              size="sm"
              variant="ghost"
              class={compact() ? "px-1!" : ""}
              aria-label={done() ? tr("Reopen") : tr("Close")}
              title={blocker() ?? (done() ? tr("Reopen") : tr("Close"))}
              data-request-toggle
              singleClick
              disabled={!props.actions.canManage || (!done() && !r.canClose)}
              onClick={() => {
                dismiss();
                if (done()) props.actions.onReopen(r.projectId, r.id);
                else props.actions.onClose(r.projectId, r.id);
              }}
            >
              <Show when={compact()} fallback={done() ? tr("Reopen") : tr("Close")}>
                <Show when={done()} fallback={<Icon name={Check} size={15} />}>
                  <Icon name={RotateCcw} size={15} />
                </Show>
              </Show>
            </Button>
          </div>
        </div>
        <Show when={visibleSummary(r.planSummary)}>
          {(summary) => (
            <div class="min-w-0 basis-full">
              <PlanControls
                projectId={r.projectId}
                summary={summary()}
                compact={compact()}
                disabled={!props.actions.canManage}
              />
            </div>
          )}
        </Show>
        <Show when={expanded && blocker()}>
          {(why) => <div class="ap-help wrap-anywhere">{why()}</div>}
        </Show>
      </div>
    );
  }
  return (
    <>
      <Show when={open().length > 0}>
        <section
          ref={observeStrip}
          data-request-strip
          aria-label={tr("Requests")}
          class="mb-1 min-w-0"
        >
          <Show
            when={mobile()}
            fallback={
              <Card tone="inset" padding="sm">
                <div class="flex min-w-0 items-center justify-between text-xs">
                  <Button
                    size="sm"
                    variant="ghost"
                    data-request-all
                    onClick={() => setDialog("all")}
                  >
                    {tr("Requests")} ·{" "}
                    {open().length > 3
                      ? tr("{p0} more", { p0: open().length - 3 })
                      : tr("Show all")}
                  </Button>
                  <Show when={closed().length}>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-request-closed
                      onClick={() => setDialog("closed")}
                    >
                      {tr("Completed ({p0})", { p0: closed().length })}
                    </Button>
                  </Show>
                </div>
                <For each={open().slice(0, 3)}>{(r) => row(r, false)}</For>
              </Card>
            }
          >
            <Button
              class="min-h-11 w-full min-w-0 text-xs"
              data-request-summary
              onClick={() => setDialog("all")}
            >
              <span class="block min-w-0 truncate">{summary()}</span>
            </Button>
          </Show>
        </section>
      </Show>
      <Show when={props.target}>
        {(r) => (
          <Button
            size="sm"
            class="mb-1 max-w-full"
            data-request-target
            title={tr("Clear reply target")}
            onClick={() => props.onReply()}
          >
            <span class="block min-w-0 truncate">{tr("Reply to: {p0}", { p0: r().title })}</span> ×
          </Button>
        )}
      </Show>
      <Show when={dialog()}>
        <Dialog
          open
          onClose={dismiss}
          sheetOnMobile
          data-request-dialog
          title={
            dialog() === "closed" ? tr("Completed ({p0})", { p0: closed().length }) : tr("Requests")
          }
        >
          <div class="space-y-2">
            <For
              each={dialog() === "closed" ? closed() : props.requests}
              fallback={<p>{tr("No completed requests")}</p>}
            >
              {(r) => <Card padding="sm">{row(r, true)}</Card>}
            </For>
          </div>
          <footer>
            <Button onClick={dismiss}>{tr("Dismiss")}</Button>
          </footer>
        </Dialog>
      </Show>
    </>
  );
}
