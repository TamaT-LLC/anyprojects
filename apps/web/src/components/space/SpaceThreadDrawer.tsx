import {
  type PermissionDecision,
  pendingInteractiveSurfaces,
  type TimelineItem,
} from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  useContext,
} from "solid-js";
import { prefersNewlineOnEnter, shouldSubmitOnComposerEnter } from "../../composer-input.js";
import type { ElicitationDraftManager } from "../../elicitation-form.js";
import { locale, t as tr } from "../../i18n/index.js";
import { isLiveTurn } from "../../running-turn.js";
import type { SpaceController } from "../../space/controller.js";
import { isPrivilegedTerminal, type WorkspaceStore } from "../../store.js";
import { groupCompletedSteps } from "../../timeline-groups.js";
import type { WorkspaceWsClient } from "../../ws-client.js";
import {
  ElicitationPromptDock,
  type ResolveElicitationDockInput,
} from "../ElicitationPromptDock.js";
import { EngineBadge, ToolCallStatusBadge } from "../EngineBadge.js";
import { Icon } from "../Icon.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { PermissionCard } from "../PermissionCard.js";
import { PrivilegedCommandCard } from "../PrivilegedCommandCard.js";
import { ResumeContext } from "../ProjectActivity.js";
import { Badge, Button, Card, CodeWell, Notice, Textarea } from "../ui/index.js";
import {
  deriveSpaceAgentState,
  formatSpaceRoleLabel,
  formatSpaceSummaryStateLabel,
  roomSeats,
  spaceIcon,
} from "./space-meta.js";

function PreviewItem(props: { item: TimelineItem }) {
  const item = props.item;
  if (item.kind === "message" && item.role === "thought")
    return (
      <details data-space-message={item.id}>
        <summary class="py-1 text-xs font-medium ap-ink-muted">{tr("Thought")}</summary>
        <p class="whitespace-pre-wrap wrap-anywhere">{item.text}</p>
      </details>
    );
  if (item.kind === "message")
    return (
      <Card padding="sm" class="min-w-0" data-space-message={item.id}>
        <strong>{item.role === "user" ? tr("You") : tr("Assistant")}</strong>
        <Show
          when={item.role === "assistant"}
          fallback={<p class="mt-1 whitespace-pre-wrap wrap-anywhere">{item.text}</p>}
        >
          <MarkdownRenderer
            text={item.text}
            streaming={item.status === "streaming"}
            turnId={item.turnId}
          />
        </Show>
      </Card>
    );
  if (item.kind === "toolCall")
    return (
      <Card padding="sm" tone="inset" data-space-tool={item.id}>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <strong>{item.toolName}</strong>
          <ToolCallStatusBadge status={item.status} />
        </div>
        <CodeWell class="mt-1 whitespace-pre-wrap wrap-anywhere">{item.inputSummary}</CodeWell>
        <Show when={item.outputSummary}>
          <p class="mt-1 whitespace-pre-wrap wrap-anywhere">{item.outputSummary}</p>
        </Show>
      </Card>
    );
  return null;
}

export function SpaceThreadDrawer(props: {
  onView?: (id: string, away: boolean) => void;
  space: SpaceController;
  store: WorkspaceStore;
  privileged: WorkspaceWsClient["privileged"];
  drafts: ElicitationDraftManager;
  submitting: boolean;
  onOpenDiff: (tid: string) => void;
  getDraft: (tid: string) => string;
  setDraft: (tid: string, value: string) => void;
  hasAttachments: (tid: string) => boolean;
  canSendPrompt: (pid: string, tid: string) => boolean;
  onSendPrompt: (pid: string, tid: string, text: string) => boolean;
  onCancelTurn: (pid: string, tid: string, turnId: string) => void;
  onOpenCompare: (arenaId: string) => void;
  onOpenFull: () => void;
  onResolvePermission: (id: string, decision: PermissionDecision) => void;
  onGrantFolder: (id: string, repoId: string, stillCurrent: () => boolean) => void;
  onApproveAndEnableAutoWorktree: (id: string, threadId: string) => void;
  onApproveAndEnableAutoTrusted: (id: string, threadId: string) => void;
  onResolveElicitation: (input: ResolveElicitationDockInput) => void;
}) {
  const { space, store } = props;
  const { state } = store;
  const resumeActions = useContext(ResumeContext);
  const summary = (id: string) => state.threadSummaries[id];
  const status = (id: string) => {
    const t = summary(id);
    return t ? deriveSpaceAgentState(t, state.spaceFolderLocksByRepoId, 0) : undefined;
  };
  const heading = (id: string) => (
    <Show when={summary(id)}>
      {(t) => (
        <div class="flex min-w-0 flex-wrap items-center gap-1 wrap-anywhere">
          <strong>{t().title}</strong>
          <Show when={status(id)}>
            {(s) => (
              <Badge class="items-center gap-1" tone={s().tone}>
                <Show keyed when={spaceIcon(s())}>
                  {(icon) => <Icon name={icon} size={14} />}
                </Show>
                {formatSpaceSummaryStateLabel(t(), s().state, locale())}
              </Badge>
            )}
          </Show>
          <Badge>
            {formatSpaceRoleLabel(t().reviewOfThreadId ? "review" : t().role, locale())}
          </Badge>
          <EngineBadge engine={t().preferredEngine} compact />
          {t().executionModel}
          <Show when={t().conflictCount > 0}>
            <Badge tone="danger">
              {tr("Conflicts")} {t().conflictCount}
            </Badge>
          </Show>
        </div>
      )}
    </Show>
  );
  const booths = createMemo(() => {
    const room = space.floor().rooms.find((r) => r.projectId === space.targetProjectId());
    return [...(room?.booths ?? [])].sort(
      (a, b) => Number(b.id === space.selectedArenaId()) - Number(a.id === space.selectedArenaId()),
    );
  });
  const roomReady = () =>
    !space.syncing() &&
    space.activeSubGen() === space.latestReqGen() &&
    state.loadedProjectId === space.targetProjectId();
  const rosterButton = (id: string) => (
    <Button
      class="justify-start"
      style={{ height: "auto", "padding-block": "0.375rem", "white-space": "normal" }}
      data-space-roster-thread={id}
      onClick={() => {
        const t = summary(id);
        if (t) space.select(t.projectId, id);
      }}
    >
      {heading(id)}
    </Button>
  );
  const shelf = createMemo(
    () =>
      space
        .floor()
        .rooms.find((r) => r.projectId === space.targetProjectId())
        ?.shelved.map((a) => a.threadId) ?? [],
  );
  const roster = createMemo(() => {
    const room = space.floor().rooms.find((r) => r.projectId === space.targetProjectId());
    const rank = (id: string) =>
      ["needs_human", "error", "running", "waiting_lock", "queued", "completed", "idle"].indexOf(
        status(id)?.state ?? "idle",
      );
    return room
      ? roomSeats(room)
          .map((a) => a.threadId)
          .filter(
            (id) =>
              !space.floor().shelvedIds.has(id) &&
              summary(id) &&
              !booths().some((b) => b.candidates.some((c) => c.threadId === id)),
          )
          .sort((a, b) => rank(a) - rank(b))
      : [];
  });
  let drawerRoot!: HTMLElement;
  const hasNextAttention = createMemo(() =>
    space.queue().some((q) => q.threadId !== space.selectedThreadId()),
  );
  const showTopBar = createMemo(() => Boolean(space.selectedThreadId()) || hasNextAttention());
  const [topBar, setTopBar] = createSignal<HTMLDivElement>();
  const [replyBar, setReplyBar] = createSignal<HTMLDivElement>();
  const [pinned, setPinned] = createSignal(true);
  const [padTop, setPadTop] = createSignal("0.875rem");
  const [padBottom, setPadBottom] = createSignal("0.875rem");
  createEffect(() => {
    const top = topBar();
    const reply = replyBar();
    const scroll = drawerRoot.closest?.<HTMLElement>("#ap-panel-content, .ap-scroll");
    if (!scroll) return;
    const measure = () => {
      const style = getComputedStyle(scroll);
      setPadTop(style.paddingTop);
      setPadBottom(style.paddingBottom);
      const topHeight = top?.offsetHeight ?? 0;
      const replyHeight = reply?.offsetHeight ?? 0;
      // 44px の操作対象と上下 8px の余白を確保できない場合は本文と一緒に流す。
      const fits = scroll.clientHeight - topHeight - replyHeight >= 44 + 2 * 8;
      setPinned(fits);
      if (fits && top) scroll.style.scrollPaddingTop = `${topHeight + 8}px`;
      else scroll.style.removeProperty("scroll-padding-top");
      if (fits && reply) scroll.style.scrollPaddingBottom = `${replyHeight + 8}px`;
      else scroll.style.removeProperty("scroll-padding-bottom");
    };
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    if (top) observer.observe(top);
    if (reply) observer.observe(reply);
    measure();
    onCleanup(() => {
      observer.disconnect();
      scroll.style.removeProperty("scroll-padding-top");
      scroll.style.removeProperty("scroll-padding-bottom");
    });
  });
  let initialKey: string | undefined;
  let savedScroll = 0;
  createEffect(
    on([space.targetProjectId, space.selectedThreadId], () => {
      initialKey = undefined;
      if (!space.selectedThreadId()) {
        const scroll = drawerRoot?.closest?.<HTMLElement>("#ap-panel-content, .ap-scroll");
        if (scroll) scroll.scrollTop = 0;
      }
    }),
  );
  function backToRoster() {
    const pid = space.targetProjectId(),
      tid = space.selectedThreadId();
    if (!pid || !tid) return;
    space.select(pid, null);
    queueMicrotask(() => {
      if (!drawerRoot?.querySelectorAll) return;
      const button = Array.from(
        drawerRoot.querySelectorAll<HTMLElement>("[data-space-roster-thread]"),
      ).find((el) => el.dataset.spaceRosterThread === tid);
      const shelf = button?.closest("details");
      if (shelf) shelf.open = true;
      (button ?? drawerRoot.closest<HTMLElement>("#ap-right"))?.focus({ preventScroll: true });
      const scroll = drawerRoot.closest<HTMLElement>("#ap-panel-content, .ap-scroll");
      if (!button || !scroll) return;
      const bounds = scroll.getBoundingClientRect();
      const bar = topBar();
      const topEdge = pinned() && bar ? bar.getBoundingClientRect().bottom + 8 : bounds.top;
      const rect = button.getBoundingClientRect();
      if (rect.top < topEdge) scroll.scrollTop += rect.top - topEdge;
      else if (rect.bottom > bounds.bottom) scroll.scrollTop += rect.bottom - bounds.bottom;
    });
  }
  const disabled = () => space.syncing() || (!!space.selectedThreadId() && !synced());
  const synced = createMemo(() => {
    const item = space.stamp();
    return item && space.canAct(item) ? item : undefined;
  });
  return (
    <section
      ref={drawerRoot}
      tabIndex={-1}
      data-space-thread-drawer="true"
      data-target-project={space.targetProjectId()}
      data-selected-thread={space.selectedThreadId()}
      data-loaded-project={state.loadedProjectId}
      data-loaded-thread={state.selectedThreadId}
      data-request-generation={space.latestReqGen()}
      data-active-generation={space.activeSubGen()}
    >
      <Show when={showTopBar()}>
        <div
          ref={(el) => {
            setTopBar(el);
            onCleanup(() => setTopBar(undefined));
          }}
          data-space-drawer-topbar="true"
          classList={{ sticky: pinned() }}
          class="z-10 flex flex-wrap items-center justify-between gap-2 mb-2"
          style={{
            top: `-${padTop()}`,
            "margin-top": `-${padTop()}`,
            "padding-top": padTop(),
            "padding-bottom": "0.5rem",
            background: "var(--bg-panel)",
            "border-bottom": "1px solid var(--border-subtle)",
          }}
        >
          <Show when={space.selectedThreadId()}>
            {(id) => (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  class="shrink-0"
                  data-space-back-to-roster="true"
                  onClick={backToRoster}
                >
                  ← {state.projects[space.targetProjectId() ?? ""]?.name ?? tr("Room roster")}
                </Button>
                <strong class="min-w-0 flex-1 truncate text-xs" style={{ "flex-basis": "5rem" }}>
                  {summary(id())?.title ?? state.threads[id()]?.title}
                </strong>
              </>
            )}
          </Show>
          <Show when={hasNextAttention()}>
            <Button
              size="sm"
              class="shrink-0"
              data-space-drawer-next-attention="true"
              aria-disabled={disabled()}
              onClick={() => {
                if (disabled()) return;
                space.nextAttention(1, true);
                queueMicrotask(() => {
                  if (!drawerRoot.isConnected) return;
                  const panel = drawerRoot.closest<HTMLElement>("#ap-right");
                  if ((panel ?? drawerRoot).contains(document.activeElement)) return;
                  const back = drawerRoot.querySelector<HTMLElement>("[data-space-back-to-roster]");
                  (back ?? panel ?? drawerRoot).focus({ preventScroll: true });
                });
              }}
            >
              {tr("Open next attention")}
            </Button>
          </Show>
        </div>
      </Show>
      <Show
        when={space.selectedThreadId()}
        fallback={
          <div class="grid gap-2" data-space-room-roster="true">
            <h2>{tr("Room roster")}</h2>
            <Show when={space.targetProjectId() && !roomReady()}>
              <p role="status" data-space-drawer-syncing="true">
                {tr("Syncing…")}
              </p>
            </Show>
            <For each={booths().map((b) => b.id)}>
              {(boothId) => {
                const booth = () => booths().find((b) => b.id === boothId);
                const ready = () =>
                  roomReady() &&
                  !!booth() &&
                  !!state.arenas[boothId] &&
                  state.arenas[boothId]?.projectId === space.targetProjectId();
                const title = () => ready() && state.arenas[boothId]?.title?.trim();
                return (
                  <Card padding="sm">
                    <div class="grid min-w-0 gap-2">
                      <strong>
                        Compare {(booth()?.index ?? 0) + 1}
                        <Show when={title()}>{(value) => <> · {value()}</>}</Show>
                      </strong>
                      <For each={booth()?.candidates.map((c) => c.threadId) ?? []}>
                        {(candidateId) => (
                          <Button
                            class="justify-start"
                            data-space-roster-thread={candidateId}
                            style={{
                              height: "auto",
                              "padding-block": "0.375rem",
                              "white-space": "normal",
                            }}
                            onClick={() => {
                              const t = summary(candidateId);
                              if (t && t.projectId === space.targetProjectId())
                                space.select(t.projectId, t.id);
                            }}
                          >
                            {heading(candidateId)}
                          </Button>
                        )}
                      </For>
                      <Button
                        data-space-open-compare={boothId}
                        disabled={!ready()}
                        onClick={() => {
                          if (ready()) props.onOpenCompare(boothId);
                        }}
                      >
                        {tr("Open Compare")}
                      </Button>
                    </div>
                  </Card>
                );
              }}
            </For>
            <For
              each={roster()}
              fallback={
                <Show when={!booths().length && !shelf().length}>
                  <p>{tr("Select an agent in Space to view its thread.")}</p>
                </Show>
              }
            >
              {rosterButton}
            </For>
            <Show when={shelf().length}>
              <details
                ref={(el) =>
                  createEffect(
                    on(space.targetProjectId, () => {
                      el.open = !roster().some((id) => summary(id)?.role !== "coordinator");
                    }),
                  )
                }
              >
                <summary class="py-1 text-xs font-medium ap-ink-muted">
                  {tr("Completed & Chats ({p0})", { p0: shelf().length })}
                </summary>
                <div class="grid gap-1">
                  <For each={shelf()}>{rosterButton}</For>
                </div>
              </details>
            </Show>
          </div>
        }
      >
        <Show
          keyed
          when={synced()}
          fallback={
            <>
              <Show keyed when={space.selectedThreadId()}>
                {heading}
              </Show>
              <p role="status" data-space-drawer-syncing="true">
                {tr("Syncing…")}
              </p>
            </>
          }
        >
          {(item) => {
            const { itemThreadId: tid, itemProjectId: pid } = item;
            let mounted = true;
            onCleanup(() => {
              mounted = false;
            });
            const current = () => mounted && space.canAct(item);
            const thread = () => state.threads[tid];
            const related = createMemo(() => {
              const links = new Map<string, { id: string; label: string; danger: boolean }>();
              let hidden = false;
              const add = (
                key:
                  | "Reviews: {p0}"
                  | "Reviewer: {p0}"
                  | "Lock holder: {p0}"
                  | "Waiting: {p0}"
                  | "Conflict: {p0}"
                  | "Coordinator: {p0}",
                id?: string | null,
              ) => {
                if (!id || id === tid) return;
                const peer = summary(id);
                if (
                  peer?.projectId !== pid ||
                  peer.status === "archived" ||
                  (peer.library && peer.library.status !== "active")
                )
                  return;
                links.set(`${key}:${id}`, {
                  id,
                  label: tr(key, { p0: peer.title }),
                  danger: key === "Conflict: {p0}",
                });
              };
              const self = summary(tid);
              const loaded = thread();
              const target =
                loaded && "reviewOfThreadId" in loaded ? loaded.reviewOfThreadId : null;
              add("Reviews: {p0}", typeof target === "string" ? target : self?.reviewOfThreadId);
              const peers = Object.values(state.threadSummaries).filter((t) => t.projectId === pid);
              for (const t of peers) if (t.reviewOfThreadId === tid) add("Reviewer: {p0}", t.id);
              // sharedWrite の参加者はスレッドの明示的な書き込み先に含まれない。
              for (const lock of Object.values(state.spaceFolderLocksByRepoId)) {
                if (lock.waitingThreadIds?.includes(tid)) {
                  if (lock.ownerThreadId) add("Lock holder: {p0}", lock.ownerThreadId);
                  else if (lock.held) hidden = true;
                }
                if (lock.ownerThreadId === tid)
                  for (const id of lock.waitingThreadIds ?? []) add("Waiting: {p0}", id);
              }
              for (const id of thread()?.conflictThreadIds ?? []) add("Conflict: {p0}", id);
              if (thread()?.role === "worker")
                for (const t of peers) if (t.role === "coordinator") add("Coordinator: {p0}", t.id);
              return { links, hidden };
            });
            const entries = createMemo(() =>
              (state.timeline[tid] ?? []).flatMap((id) => {
                const entry = state.items[id];
                return entry?.threadId === tid ? [entry] : [];
              }),
            );
            const groups = createMemo(() =>
              groupCompletedSteps(state.timeline[tid] ?? [], state.items),
            );
            const visible = createMemo(() =>
              groups()
                .visible.filter((id) => {
                  const item = state.items[id];
                  return (
                    item?.threadId === tid && (item.kind === "message" || item.kind === "toolCall")
                  );
                })
                .slice(-12),
            );
            const surface = createMemo(() => {
              const pending = new Set(pendingInteractiveSurfaces(entries()));
              return entries().findLast((e) => e.kind === "interactive" && pending.has(e));
            });
            const permissions = createMemo(() =>
              Object.values(state.permissions).filter(
                (p) => p.threadId === tid && p.status === "pending",
              ),
            );
            const commands = createMemo(() =>
              Object.values(state.privilegedCommands).filter(
                (c) => c.projectId === pid && c.threadId === tid && !isPrivilegedTerminal(c),
              ),
            );
            const interactivePending = () => (summary(tid)?.pendingInteractiveCount ?? 0) > 0;
            const reason = () => {
              const s = status(tid)?.state;
              const interactive = surface();
              if (interactivePending())
                return (
                  tr("An interactive surface needs input.") +
                  " " +
                  ((interactive?.kind === "interactive" ? interactive.title : undefined) ??
                    pendingInteractiveSurfaces(summary(tid)?.pendingInteractive ?? []).at(-1)
                      ?.title ??
                    "")
                );
              if (permissions().length || commands().length || questions().length) return null;
              if (s === "waiting_lock")
                return tr("Waiting for another writer to release this folder.");
              if (s === "error" || thread()?.status === "needs_input")
                return (
                  state.turns[state.latestTurnIdByThread[tid] ?? ""]?.errorDetail ||
                  thread()?.finishNextSteps ||
                  thread()?.finishSummary ||
                  thread()?.latestCheckpointSummary ||
                  (summary(tid)?.interruptedByRestart && thread()?.status === "idle"
                    ? tr("Interrupted by daemon restart.")
                    : null)
                );
              return null;
            };
            const privileged: WorkspaceWsClient["privileged"] = {
              ...props.privileged,
              canSend: () => current() && props.privileged.canSend(),
              request: (command, kind, input) =>
                current() &&
                command.projectId === pid &&
                command.threadId === tid &&
                props.privileged.request(command, kind, input),
              dismiss: (id) => {
                if (current() && state.privilegedCommands[id]?.threadId === tid)
                  props.privileged.dismiss(id);
              },
            };
            const questions = createMemo(() =>
              Object.values(state.elicitations)
                .filter((e) => e.threadId === tid && e.status === "pending")
                .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
            );
            let zone!: HTMLDivElement;
            let follow = false;
            const [position, setPosition] = createSignal<HTMLElement | undefined>(undefined, {
              equals: false,
            });
            const nearBottom = (scroll: HTMLElement) =>
              scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 48;
            const measure = (scroll: HTMLElement) => {
              follow = nearBottom(scroll);
              setPosition(scroll);
            };
            createEffect(() => {
              const scroll = position();
              if (scroll && props.onView && current() && !space.syncing())
                props.onView(tid, !nearBottom(scroll));
            });
            let firstRender = true;
            const key = `${pid}:${tid}`;
            createEffect(() => {
              const scroll = drawerRoot?.closest?.<HTMLElement>("#ap-panel-content, .ap-scroll");
              if (!scroll) return;
              const track = () => {
                savedScroll = scroll.scrollTop;
                measure(scroll);
              };
              scroll.addEventListener("scroll", track);
              onCleanup(() => scroll.removeEventListener("scroll", track));
            });
            createEffect(() => {
              const ids = visible(),
                last = ids.at(-1);
              const tail = last ? state.items[last] : undefined;
              // 同じメッセージへの追記も追従対象にする。
              if (tail?.kind === "message") void tail.text;
              else if (tail?.kind === "toolCall") void tail.status;
              queueMicrotask(() => {
                if (!mounted || !zone) return;
                const scroll = drawerRoot.closest?.<HTMLElement>("#ap-panel-content, .ap-scroll");
                if (!scroll) return;
                if (initialKey !== key) {
                  initialKey = key;
                  scroll.scrollTop = zone.childElementCount
                    ? Math.max(
                        0,
                        zone.offsetTop -
                          scroll.offsetTop -
                          (pinned() ? (topBar()?.offsetHeight ?? 0) + 8 : 0),
                      )
                    : ids.length
                      ? scroll.scrollHeight
                      : 0;
                } else if (firstRender) scroll.scrollTop = savedScroll;
                else if (follow && !zone.childElementCount) scroll.scrollTop = scroll.scrollHeight;
                firstRender = false;
                savedScroll = scroll.scrollTop;
                measure(scroll);
              });
            });
            return (
              <div
                class="grid min-w-0 gap-3"
                data-item-host={item.itemHostId}
                data-item-project={pid}
                data-item-thread={tid}
                data-item-gen={item.itemGen}
              >
                <header class="grid min-w-0 gap-2">
                  <Show when={summary(tid)} fallback={<h2>{thread()?.title}</h2>}>
                    {heading(tid)}
                  </Show>
                  <small class="wrap-anywhere">
                    {state.repositories[
                      thread()?.repoId ?? state.worktrees[tid]?.repoId ?? ""
                    ]?.rootPath
                      .split(/[\\/]/)
                      .filter(Boolean)
                      .at(-1)}{" "}
                    {state.worktrees[tid]?.branchName ?? summary(tid)?.worktreeBranch}{" "}
                    {state.arenas[thread()?.arenaGroupId ?? ""]?.title}
                  </small>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <Show keyed when={thread()?.arenaGroupId}>
                      {(id) => (
                        <Show when={state.arenas[id]?.projectId === pid}>
                          <Button
                            size="sm"
                            data-space-open-compare={id}
                            onClick={() => {
                              if (
                                current() &&
                                thread()?.arenaGroupId === id &&
                                state.arenas[id]?.projectId === pid
                              )
                                props.onOpenCompare(id);
                            }}
                          >
                            {tr("Open Compare")}
                          </Button>
                        </Show>
                      )}
                    </Show>
                    <Show when={state.worktrees[tid] || thread()?.repoId}>
                      <Button
                        size="sm"
                        data-space-open-changes="true"
                        onClick={() => current() && props.onOpenDiff(tid)}
                      >
                        {tr("View changes")}
                      </Button>
                    </Show>
                    <Show when={!interactivePending()}>
                      <Button
                        size="sm"
                        data-space-open-full-thread="true"
                        onClick={() => {
                          if (current()) props.onOpenFull();
                        }}
                      >
                        {tr("Open full thread")}
                      </Button>
                    </Show>
                  </div>
                  <Show when={related().hidden || related().links.size}>
                    <div
                      class="flex flex-wrap items-center gap-1.5"
                      data-space-related-agents="true"
                    >
                      <For each={[...related().links.keys()]}>
                        {(key) => (
                          <Show when={related().links.get(key)}>
                            {(link) => (
                              <Button
                                size="sm"
                                variant="secondary"
                                class="min-w-0"
                                data-space-related-thread={link().id}
                                onClick={() => {
                                  if (current()) space.select(pid, link().id);
                                }}
                              >
                                <span
                                  class="truncate"
                                  style={{ color: link().danger ? "var(--danger-fg)" : undefined }}
                                >
                                  {link().label}
                                </span>
                              </Button>
                            )}
                          </Show>
                        )}
                      </For>
                      <Show when={related().hidden}>
                        <Badge tone="privileged">{tr("In use by another writer")}</Badge>
                      </Show>
                    </div>
                  </Show>
                </header>{" "}
                <div class="grid min-w-0 gap-2" data-space-timeline={tid}>
                  <For each={visible()}>
                    {(id) => (
                      <Show
                        when={groups().groups.get(id)}
                        fallback={
                          <Show when={state.items[id]}>
                            {(entry) => <PreviewItem item={entry()} />}
                          </Show>
                        }
                      >
                        {(group) => (
                          <details>
                            <summary class="py-1 text-xs font-medium ap-ink-muted">
                              {tr("{p0} completed tool calls", { p0: group().length })}
                            </summary>
                            <For each={group()}>{(entry) => <PreviewItem item={entry} />}</For>
                          </details>
                        )}
                      </Show>
                    )}
                  </For>
                </div>
                <div ref={zone} data-space-decision-zone="true" class="grid gap-2 empty:hidden">
                  <For each={permissions()}>
                    {(permission) => {
                      const valid = () =>
                        current() &&
                        state.permissions[permission.id] === permission &&
                        permission.status === "pending" &&
                        permission.threadId === tid;
                      return (
                        <PermissionCard
                          permission={permission}
                          thread={thread()}
                          project={state.projects[pid]}
                          authContext={state.authContext}
                          nowMs={store.circuitNowMs()}
                          worktreePath={state.worktrees[tid]?.worktreePath}
                          subscriptionName={
                            permission.subscriptionId
                              ? state.subscriptions[permission.subscriptionId]?.name
                              : undefined
                          }
                          repositories={Object.values(state.repositories)}
                          canResolvePermissions={store.isCommandAllowed("ResolvePermission")}
                          canUpdateThreadPermissionMode={store.isCommandAllowed(
                            "UpdateThreadPermissionMode",
                          )}
                          onResolvePermission={(id, decision) => {
                            if (valid()) props.onResolvePermission(id, decision);
                          }}
                          onApproveAndEnableAutoWorktree={(id, threadId) => {
                            if (valid() && threadId === tid)
                              props.onApproveAndEnableAutoWorktree(id, threadId);
                          }}
                          onGrantFolder={(id, repoId) => {
                            if (valid()) props.onGrantFolder(id, repoId, valid);
                          }}
                          onApproveAndEnableAutoTrusted={(id, threadId) => {
                            if (valid() && threadId === tid)
                              props.onApproveAndEnableAutoTrusted(id, threadId);
                          }}
                        />
                      );
                    }}
                  </For>
                  <Show when={commands().length}>
                    <div data-privileged-command-tray="true" class="grid gap-2 empty:hidden">
                      <For each={commands()}>
                        {(command) => (
                          <PrivilegedCommandCard
                            command={command}
                            client={privileged}
                            threadTitle={thread()?.title ?? ""}
                            now={store.circuitNowMs()}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                  <Show when={questions().length}>
                    <ElicitationPromptDock
                      elicitations={questions()}
                      draftManager={props.drafts}
                      authContext={state.authContext}
                      isConnected={current() && store.isCommandAllowed("ResolveElicitation")}
                      isSubmitting={props.submitting}
                      nowMs={store.circuitNowMs()}
                      onResolve={(input) => {
                        if (current() && questions()[0]?.id === input.elicitationId)
                          props.onResolveElicitation(input);
                      }}
                    />
                  </Show>
                  <Show when={reason()}>
                    {(text) => (
                      <Notice
                        data-space-stop-reason="true"
                        class="wrap-anywhere"
                        tone={status(tid)?.state === "error" ? "danger" : "privileged"}
                      >
                        {text()}{" "}
                        <Show when={interactivePending()}>
                          <Button
                            size="sm"
                            data-space-open-full-thread="true"
                            onClick={() => current() && props.onOpenFull()}
                          >
                            {tr("Open full thread")}
                          </Button>
                        </Show>
                      </Notice>
                    )}
                  </Show>
                </div>
              </div>
            );
          }}
        </Show>
        <Show keyed when={space.selectedThreadId()}>
          {(tid) => {
            let composing = false;
            let mounted = true;
            onCleanup(() => {
              mounted = false;
            });
            const draft = () => props.getDraft(tid);
            const blocked = () =>
              props.hasAttachments(tid) ||
              (state.threads[tid]?.role !== "chat" && draft().trimStart().startsWith("/"));
            const enabled = () => {
              const item = synced();
              return (
                mounted &&
                item?.itemThreadId === tid &&
                space.canAct(item) &&
                !blocked() &&
                !!draft().trim() &&
                props.canSendPrompt(item.itemProjectId, tid)
              );
            };
            const send = () => {
              const item = synced();
              if (!item || !enabled()) return;
              const text = draft();
              if (props.onSendPrompt(item.itemProjectId, tid, text) && draft() === text)
                props.setDraft(tid, "");
            };
            return (
              <div
                ref={(el) => {
                  setReplyBar(el);
                  onCleanup(() => setReplyBar(undefined));
                }}
                data-space-reply-bar="true"
                classList={{ sticky: pinned() }}
                class="z-10 mt-2 grid min-w-0 gap-2"
                style={{
                  background: "var(--bg-panel)",
                  bottom: `-${padBottom()}`,
                  "margin-bottom": `-${padBottom()}`,
                  "padding-bottom": padBottom(),
                  "padding-top": "0.5rem",
                  "border-top": "1px solid var(--border-subtle)",
                }}
              >
                <Textarea
                  data-space-reply-input="true"
                  aria-label={tr("Quick reply")}
                  enterkeyhint={prefersNewlineOnEnter() ? "enter" : undefined}
                  placeholder={
                    prefersNewlineOnEnter()
                      ? tr("Quick reply")
                      : tr("Quick reply (Enter to send, Shift+Enter for newline)")
                  }
                  rows={2}
                  class="min-w-0 w-full"
                  style={{ "max-height": "7.5rem" }}
                  value={draft()}
                  onInput={(e) => props.setDraft(tid, e.currentTarget.value)}
                  onCompositionStart={() => {
                    composing = true;
                  }}
                  onCompositionEnd={() => {
                    composing = false;
                  }}
                  onBlur={() => {
                    composing = false;
                  }}
                  onKeyDown={(e) => {
                    if (shouldSubmitOnComposerEnter(e, composing)) {
                      e.preventDefault();
                      send();
                    }
                  }}
                />
                <Show when={blocked()}>
                  <Notice>
                    {tr("Open the full thread to send attachments or use slash commands.")}
                  </Notice>
                </Show>
                <div class="flex flex-wrap justify-end gap-2">
                  <Show
                    keyed
                    when={synced()}
                    fallback={
                      <Button variant="primary" data-space-reply-send="true" disabled>
                        {tr("Send")}
                      </Button>
                    }
                  >
                    {(item) => {
                      const live = () => {
                        const turn = state.turns[state.latestTurnIdByThread[tid] ?? ""];
                        return turn?.threadId === tid && isLiveTurn(turn) ? turn.id : undefined;
                      };
                      return (
                        <>
                          <Show keyed when={live()}>
                            {(turnId) => (
                              <Button
                                data-space-reply-stop="true"
                                disabled={
                                  !space.canAct(item) || !store.isCommandAllowed("CancelTurn")
                                }
                                onClick={() => {
                                  if (
                                    space.canAct(item) &&
                                    live() === turnId &&
                                    store.isCommandAllowed("CancelTurn")
                                  )
                                    props.onCancelTurn(item.itemProjectId, tid, turnId);
                                }}
                              >
                                {tr("Stop")}
                              </Button>
                            )}
                          </Show>
                          <Show when={resumeActions?.interrupted(tid)}>
                            <Button
                              data-space-reply-resume="true"
                              disabled={!space.canAct(item) || !resumeActions?.canResume(tid)}
                              onClick={() => {
                                if (space.canAct(item) && resumeActions?.canResume(tid))
                                  resumeActions.onResumeInterruptedThread(tid);
                              }}
                            >
                              {tr("Resume")}
                            </Button>
                          </Show>
                          <Button
                            variant="primary"
                            data-space-reply-send="true"
                            disabled={!enabled()}
                            onClick={() => {
                              if (space.canAct(item)) send();
                            }}
                          >
                            {tr("Send")}
                          </Button>
                        </>
                      );
                    }}
                  </Show>
                </div>
              </div>
            );
          }}
        </Show>
      </Show>
    </section>
  );
}
