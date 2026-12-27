import {
  type buildSpaceFloorViewModel,
  classifySpaceAttention,
  type ProjectThreadSummary,
  type UiLocale,
} from "@anyprojects/contracts";
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { t } from "../../i18n/index.js";
import { Icon } from "../Icon.js";
import { Badge, Button, Card } from "../ui/index.js";
import { type DirectoryTarget, SpaceDirectoryDialog } from "./SpaceDirectoryDialog.js";
import {
  deriveSpaceAgentState,
  excludedForShortcuts,
  focusInitialFloor,
  formatSpaceRoleLabel,
  formatSpaceSlotLabel,
  formatSpaceSummaryStateLabel,
  resolveSpaceBaseAvatarSlot,
  roomSeats,
  spaceIcon,
  spaceText,
} from "./space-meta.js";

type Floor = ReturnType<typeof buildSpaceFloorViewModel>;
type Room = Floor["rooms"][number];
type Seat = Room["commandDesk"][number];
type Agent = Seat["reviewers"][number];
// 投影ごとに変わるオブジェクト参照と、DOM の寿命を決める ID を分離する。
function ById<T extends object>(props: {
  each: readonly T[];
  by: (item: T) => string;
  children: (item: Accessor<T>) => JSX.Element;
  fallback?: JSX.Element;
}) {
  const items = createMemo(
    () => new Map(props.each.map((item) => [props.by(item), item] as const)),
  );
  return (
    <For each={[...items().keys()]} fallback={props.fallback}>
      {(id) => <Show when={items().get(id)}>{(item) => props.children(item)}</Show>}
    </For>
  );
}
const threadKey = (a: Agent) => a.threadId;
export interface FloorView {
  activeFilter: boolean;
  openShelves2d: string[];
  closedShelves2d: string[];
}
export interface Space2DFloorProps {
  floor: Floor;
  initialFloor?: FloorView | null;
  bindFloor?: (read: (() => FloorView) | undefined) => void;
  onAttention?: (step: 1 | -1) => void;
  summariesById: Readonly<Record<string, ProjectThreadSummary>>;
  readyArenas?: ReadonlySet<string>;
  recentCompletedUntilByThreadId?: Readonly<Record<string, number>>;
  nowMs?: number;
  live?: boolean;
  locale: UiLocale;
  selectedThreadId: string | null;
  focusedProjectId: string | null;
  onSelectBooth?: (projectId: string, arenaId: string) => void;
  onSelectRoom: (projectId: string) => void;
  onSelectAgent: (projectId: string, threadId: string) => void;
  onRequestNewWorker?: (projectId: string) => void;
}
const touch = {
  "min-height": "44px",
  "max-width": "100%",
  "white-space": "normal",
  "flex-wrap": "wrap",
  height: "auto",
  "padding-block": "0.375rem",
} as const;
function selectionStyle(selected: boolean) {
  return {
    ...touch,
    background: "var(--bg-raised)",
    border: selected ? "2px solid var(--accent-fg)" : "2px solid var(--border-strong)",
  };
}
const row = "flex flex-wrap items-center gap-2 min-w-0";
export function Space2DFloor(p: Space2DFloorProps) {
  const tr = (key: Parameters<typeof spaceText>[1]) => spaceText(p.locale, key);
  const locks = createMemo(() =>
    Object.fromEntries(
      p.floor.rooms.flatMap((r) => r.folderStudios.map((s) => [s.repoId, s.lock] as const)),
    ),
  );
  const rooms = createMemo(() => [...p.floor.rooms].sort((a, b) => a.index - b.index));
  const [active, setActive] = createSignal(p.initialFloor?.activeFilter ?? false);
  const [directory, setDirectory] = createSignal(false);
  const [located, setLocated] = createSignal<string>();
  let root!: HTMLFieldSetElement;
  let toolbar!: HTMLDivElement;
  const shelves = new Map<string, HTMLDetailsElement>();
  // 絞り込みで DOM が消えても、部屋に棚がある間は開閉状態を保持する。
  const hiddenShelves = new Map<string, boolean>();
  for (const id of p.initialFloor?.openShelves2d ?? []) hiddenShelves.set(id, true);
  for (const id of p.initialFloor?.closedShelves2d ?? []) hiddenShelves.set(id, false);
  createEffect(() => {
    const existing = new Set(
      rooms()
        .filter((r) => r.shelved.length)
        .map((r) => r.projectId),
    );
    for (const id of hiddenShelves.keys()) if (!existing.has(id)) hiddenShelves.delete(id);
  });
  let restoringShelves = !!p.initialFloor;
  onMount(() => {
    restoringShelves = false;
    const bind = p.bindFloor;
    bind?.(() => {
      const openShelves2d: string[] = [],
        closedShelves2d: string[] = [];
      for (const room of rooms()) {
        if (!room.shelved.length) continue;
        const id = room.projectId;
        const open = shelves.get(id)?.open ?? hiddenShelves.get(id);
        if (open !== undefined) (open ? openShelves2d : closedShelves2d).push(id);
      }
      return { activeFilter: active(), openShelves2d, closedShelves2d };
    });
    onCleanup(() => bind?.(undefined));
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const scroller = root.parentElement;
    if (scroller) {
      const measure = () => {
        scroller.style.scrollPaddingTop = `${Math.ceil(toolbar.getBoundingClientRect().height) + 1}px`;
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(toolbar);
      onCleanup(() => {
        observer.disconnect();
        scroller.style.removeProperty("scroll-padding-top");
      });
    }
    focusInitialFloor(root);
    function keydown(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        excludedForShortcuts(root, e.target)
      )
        return;
      if (e.key !== "/" && e.key.toLowerCase() !== "n") return;
      e.preventDefault();
      if (e.key === "/") setDirectory(true);
      else p.onAttention?.(e.shiftKey ? -1 : 1);
    }
    window.addEventListener("keydown", keydown);
    onCleanup(() => window.removeEventListener("keydown", keydown));
  });
  const owners = createMemo(
    () => new Set(Object.values(locks()).map((lock) => lock.ownerThreadId)),
  );
  const visible = (a: Agent) => {
    const id = a.threadId;
    if (
      !active() ||
      owners().has(id) ||
      id === located() ||
      id === p.selectedThreadId ||
      id === p.floor.you?.threadId
    )
      return true;
    const summary = p.summariesById[id];
    if (!summary || (summary.status !== "idle" && summary.status !== "completed")) return true;
    return !["idle", "completed"].includes(
      deriveSpaceAgentState(
        summary,
        locks(),
        p.nowMs ?? Date.now(),
        p.recentCompletedUntilByThreadId,
      ).state,
    );
  };
  const showPair = (a: Seat) => visible(a) || a.reviewers.some(visible);
  const hidden = createMemo(() =>
    rooms().reduce(
      (n, r) =>
        n +
        r.shelved.filter((a) => !visible(a)).length +
        [...r.worktreeDesks, ...r.folderStudios.flatMap((s) => s.agents)].reduce(
          (count, a) => count + (showPair(a) ? 0 : 1 + a.reviewers.length),
          0,
        ),
      0,
    ),
  );
  function locate(target: DirectoryTarget) {
    setLocated(target.threadId);
    queueMicrotask(() => {
      const el = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        target.threadId
          ? b.dataset.spaceThreadId === target.threadId
          : target.arenaId
            ? b.dataset.spaceBoothId === target.arenaId
            : b.dataset.spaceRoomButton === target.projectId,
      );
      const shelf = el?.closest("details");
      if (shelf) shelf.open = true;
      el?.scrollIntoView({ block: "center" });
      el?.focus({ preventScroll: true });
    });
  }
  function project(room: Accessor<Room>) {
    const id = room().projectId;
    const agents = createMemo(() => {
      const seats = [
        ...room().commandDesk,
        ...room().worktreeDesks,
        ...room().folderStudios.flatMap((s) => s.agents),
      ];
      return [
        ...seats.flatMap((s) => [s, ...s.reviewers]),
        ...room().booths.flatMap((b) => b.candidates),
      ];
    });
    const desks = createMemo(() =>
      room()
        .worktreeDesks.filter(showPair)
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0)),
    );
    const shelf = createMemo(() => room().shelved.filter(visible));
    const counts = createMemo(() => {
      let running = 0,
        attention = 0;
      for (const { threadId } of roomSeats(room())) {
        const summary = p.summariesById[threadId];
        if (!summary) continue;
        if (classifySpaceAttention(summary)) attention++;
        if (deriveSpaceAgentState(summary, locks(), p.nowMs ?? Date.now()).state === "running")
          running++;
      }
      return { running, attention };
    });
    function pill(a: Accessor<Agent>, review = false) {
      return (
        <Show when={p.summariesById[a().threadId]}>
          {(summary) => {
            const slot = () => resolveSpaceBaseAvatarSlot(a().slot, summary());
            const state = createMemo(() =>
              deriveSpaceAgentState(
                summary(),
                locks(),
                p.nowMs ?? Date.now(),
                p.recentCompletedUntilByThreadId,
              ),
            );
            return (
              <Button
                class="min-h-11 min-w-0 justify-start gap-2 text-left"
                style={selectionStyle(p.selectedThreadId === a().threadId)}
                data-space-thread-id={a().threadId}
                data-space-model-family={slot()}
                data-space-state={state().state}
                data-space-lod={a().lod}
                aria-pressed={p.selectedThreadId === a().threadId}
                variant="secondary"
                onClick={() => p.onSelectAgent(id, a().threadId)}
              >
                <span
                  aria-hidden="true"
                  classList={{
                    "animate-pulse":
                      !!p.live && (state().state === "running" || state().state === "needs_human"),
                  }}
                >
                  <Show
                    keyed
                    when={typeof document !== "undefined" && spaceIcon(state())}
                    fallback="●"
                  >
                    {(icon) => <Icon name={icon} size={15} />}
                  </Show>
                </span>
                <strong class="min-w-0">{summary().title}</strong>
                <span class="text-xs ap-ink-muted">
                  {formatSpaceSlotLabel(slot(), p.locale)} ·{" "}
                  {formatSpaceRoleLabel(review ? "review" : summary().role, p.locale)}
                </span>
                <Badge tone={state().tone}>
                  {formatSpaceSummaryStateLabel(summary(), state().state, p.locale)}
                </Badge>
                <Show when={summary().conflictCount > 0}>
                  <Badge tone="danger">
                    {tr("Conflicts")} {summary().conflictCount}
                  </Badge>
                </Show>
                <Show when={p.floor.you?.threadId === a().threadId}>
                  <Badge tone="accent">YOU</Badge>
                </Show>
              </Button>
            );
          }}
        </Show>
      );
    }
    function pair(s: Accessor<Seat>) {
      return (
        <div class={row}>
          {pill(s)}
          <Show when={s().reviewers.length}>
            <div
              class={row}
              data-space-review-of={s().threadId}
              style={{ "border-left": "2px solid var(--accent-fg)", "padding-left": "0.5rem" }}
            >
              <ById by={threadKey} each={s().reviewers}>
                {(a) => pill(a, true)}
              </ById>
            </div>
          </Show>
        </div>
      );
    }
    return (
      <section
        aria-label={room().name}
        class="min-w-0"
        data-space-project-id={id}
        data-space-room-slot={room().index}
        data-space-beacon={String(room().beacon)}
      >
        <Card
          style={{
            "border-top":
              p.focusedProjectId === id
                ? "3px solid var(--accent-fg)"
                : "3px solid var(--border-strong)",
          }}
        >
          <div class="grid min-w-0 gap-3">
            <header class={row}>
              <Button
                class="min-h-11"
                style={selectionStyle(p.focusedProjectId === id)}
                aria-pressed={p.focusedProjectId === id}
                data-space-room-button={id}
                onClick={() => p.onSelectRoom(id)}
              >
                <strong>
                  {String(room().index + 1).padStart(2, "0")} · {room().name}
                </strong>
              </Button>
              <Show when={counts().running}>
                <Badge tone="accent">
                  {tr("Running")} {counts().running}
                </Badge>
              </Show>
              <Show when={counts().attention}>
                <Badge tone="privileged">
                  {tr("Attention")} {counts().attention}
                </Badge>
              </Show>
              <Show when={p.floor.you?.projectId === id}>
                <Badge tone="accent">YOU</Badge>
              </Show>
              <Show when={p.onRequestNewWorker}>
                <Button
                  class="min-h-11"
                  style={touch}
                  data-space-add-worker={id}
                  onClick={() => p.onRequestNewWorker?.(id)}
                >
                  + Worker
                </Button>
              </Show>
            </header>
            <Show
              when={
                !room().commandDesk.length &&
                !desks().length &&
                !room().folderStudios.length &&
                !room().booths.length &&
                !shelf().length
              }
            >
              <small class="ap-ink-muted">{tr("Idle")}</small>
            </Show>
            <Show when={room().commandDesk.length > 0}>
              <div data-space-zone="command-desk" class="grid min-w-0 gap-2">
                <strong>{tr("Command Desk")}</strong>
                <ById by={threadKey} each={room().commandDesk}>
                  {pair}
                </ById>
              </div>
            </Show>
            <Show when={desks().length}>
              <div data-space-zone="worktree-desks" class="grid min-w-0 gap-2">
                <ById by={threadKey} each={desks()}>
                  {(desk) => (
                    <div class="grid min-w-0 gap-1" data-space-desk-slot={desk().index}>
                      <Show when={p.summariesById[desk().threadId]?.worktreeBranch?.trim()}>
                        {(branch) => (
                          <small class="truncate text-xs ap-ink-muted">{branch()}</small>
                        )}
                      </Show>
                      {pair(desk)}
                    </div>
                  )}
                </ById>
              </div>
            </Show>
            <ById by={(s) => s.repoId} each={room().folderStudios}>
              {(studio) => {
                const waiting = (a: Agent) => studio().lock.waitingThreadIds?.includes(a.threadId);
                return (
                  <Card
                    padding="sm"
                    data-space-zone="folder-studio"
                    data-space-repo-id={studio().repoId}
                    data-space-desk-slot={studio().index}
                  >
                    <div class="grid min-w-0 gap-2">
                      <div class={row}>
                        <strong>
                          {tr("Folder")} {(studio().index ?? 0) + 1}
                        </strong>
                        <Badge
                          data-space-folder-locked={String(studio().lock.held)}
                          tone={studio().lock.held ? "privileged" : "success"}
                        >
                          ● {studio().lock.held ? tr("LOCKED (1 writer)") : tr("Available")}
                        </Badge>
                      </div>
                      <ById
                        by={threadKey}
                        each={studio().agents.filter((a) => !waiting(a) && showPair(a))}
                      >
                        {pair}
                      </ById>
                      <ById
                        by={threadKey}
                        each={agents().filter(
                          (a) =>
                            a.threadId === studio().lock.ownerThreadId &&
                            !studio().agents.some((s) => s.threadId === a.threadId),
                        )}
                      >
                        {(a) => pill(a)}
                      </ById>
                      <Show when={studio().lock.waitingThreadIds?.length}>
                        <div
                          data-space-waiting-sofa="true"
                          class="grid min-w-0 gap-2 p-2"
                          style={{
                            background: "var(--bg-well)",
                            "border-bottom": "3px solid var(--border-strong)",
                          }}
                        >
                          <small>{tr("Waiting Sofa")}</small>
                          <ById
                            by={threadKey}
                            each={agents()
                              .filter(waiting)
                              .map(
                                (agent) =>
                                  studio().agents.find((s) => s.threadId === agent.threadId) ?? {
                                    ...agent,
                                    reviewers: [],
                                  },
                              )}
                          >
                            {pair}
                          </ById>
                        </div>
                      </Show>
                    </div>
                  </Card>
                );
              }}
            </ById>
            <ById by={(b) => b.id} each={room().booths}>
              {(b) => (
                <Card
                  data-space-zone="compare-booth"
                  data-space-arena-id={b().id}
                  data-space-desk-slot={b().index}
                  style={{
                    background: "var(--accent-surface)",
                    "border-color": "var(--accent-border)",
                  }}
                >
                  <div class="grid min-w-0 gap-2">
                    <Button
                      class="justify-start"
                      data-space-booth-id={b().id}
                      style={touch}
                      onClick={() => p.onSelectBooth?.(id, b().id)}
                    >
                      Compare {(b().index ?? 0) + 1}{" "}
                      <Show when={p.readyArenas?.has(b().id)}>
                        <Badge tone="privileged">{tr("Ready for selection")}</Badge>
                      </Show>
                    </Button>
                    <div class="grid min-w-0 gap-1.5">
                      <ById by={threadKey} each={b().candidates}>
                        {pill}
                      </ById>
                    </div>
                  </div>
                </Card>
              )}
            </ById>
            <Show when={shelf().length}>
              <details
                data-space-shelved="true"
                ref={(el) => {
                  const saved = hiddenShelves.get(id);
                  shelves.set(id, el);
                  onCleanup(() => {
                    hiddenShelves.set(id, el.open);
                    shelves.delete(id);
                  });
                  if (saved) el.open = true;
                  const target = createMemo(
                    () =>
                      [p.selectedThreadId, located(), p.floor.you?.threadId].find(
                        (id) => id && shelf().some((a) => a.threadId === id),
                      ) ?? active(),
                  );
                  // 詳細から復帰した初回だけは、手動で閉じた棚もそのままにする。
                  createEffect(
                    on(
                      target,
                      (value) => {
                        if (value) el.open = true;
                      },
                      { defer: restoringShelves && saved === false },
                    ),
                  );
                }}
              >
                <summary class="py-1 text-xs font-medium ap-ink-muted">
                  {t("Completed & Chats ({p0})", { p0: shelf().length })}
                </summary>
                <div class={row}>
                  <ById by={threadKey} each={shelf()}>
                    {(a) => pill(a)}
                  </ById>
                </div>
              </details>
            </Show>
          </div>
        </Card>
      </section>
    );
  }
  return (
    <fieldset
      aria-label={tr("Space")}
      ref={root}
      tabIndex={-1}
      data-space-floor="true"
      data-space-renderer="2d"
      class="m-0 border-0 grid min-w-0 items-start gap-4 p-3"
      style={{
        outline: "none",
        "grid-template-columns":
          "repeat(auto-fill,minmax(min(100%,max(20rem,calc(25% - 0.75rem))),1fr))",
        "overflow-wrap": "anywhere",
        background: "var(--bg-well)",
      }}
    >
      <div
        ref={toolbar}
        data-space-toolbar="true"
        class={`${row} sticky top-0 z-10 py-1.5`}
        style={{
          "grid-column": "1 / -1",
          background: "var(--bg-well)",
          "border-bottom": "1px solid var(--border-subtle)",
        }}
      >
        <Button
          size="sm"
          aria-keyshortcuts="/"
          data-space-open-directory="true"
          onClick={() => setDirectory(true)}
        >
          {tr("Find room or agent…")} · /
        </Button>
        <For each={["all", "active"] as const}>
          {(mode) => (
            <Button
              size="sm"
              variant={active() === (mode === "active") ? "primary" : "secondary"}
              data-space-2d-filter={mode}
              aria-pressed={active() === (mode === "active")}
              onClick={() => {
                setLocated(undefined);
                setActive(mode === "active");
              }}
            >
              {mode === "all" ? tr("All") : tr("Active & Attention")}
            </Button>
          )}
        </For>
        <Show when={hidden()}>
          <small>{t("{p0} hidden", { p0: hidden() })}</small>
        </Show>
        <Show when={directory()}>
          <SpaceDirectoryDialog {...p} close={() => setDirectory(false)} locate={locate} />
        </Show>
      </div>
      <ById
        by={(r) => r.projectId}
        each={rooms()}
        fallback={<Card>{tr("No active projects.")}</Card>}
      >
        {project}
      </ById>
    </fieldset>
  );
}
