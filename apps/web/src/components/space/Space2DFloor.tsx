import {
  type buildSpaceFloorViewModel,
  classifySpaceAttention,
  type EngineId,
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
import { ProviderIcon } from "../EngineBadge.js";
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
  groupName?: ((id: string) => string | undefined) | undefined;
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
const mix = (color: string, percent: number) =>
  `color-mix(in srgb, var(${color}) ${percent}%, transparent)`;
const hairline = "1px solid var(--border-subtle)";
const wall = "1px solid var(--border-strong)";
// Button の固定高を解き、長い名前と 300px 幅でも折り返せるようにする。
const fluid = {
  height: "auto",
  "min-height": "44px",
  "max-width": "100%",
  "white-space": "normal",
} as const;
const columns = (min: string) => ({
  "grid-template-columns": `repeat(auto-fill,minmax(min(100%,${min}),1fr))`,
});
// 床の方眼。5 目盛りごとの主線で部屋の外側と内側の縮尺をそろえる。
const gridLines = (percent: number, size: string) =>
  ["to right", "to bottom"]
    .map(
      (side) =>
        `linear-gradient(${side},${mix("--fg-default", percent)} 1px,transparent 1px) 0 0 / ${size} ${size}`,
    )
    .join(",");
const plan = `${gridLines(3.5, "80px")},${gridLines(1.5, "16px")}`;
const row = "flex flex-wrap items-center gap-2 min-w-0";
const fixtures = {
  command: "M2 3h16v5H2zM7 10.5a3 2.8 0 0 0 6 0",
  desk: "M3 2h14v6H3zM7.5 11a2.5 2.5 0 0 0 5 0",
  folder: "M2 12V2h5l2 2h9v8z",
  sofa: "M2 12V4a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8zM5 12V6h10v6M10 6v6",
  booth: "M7 2h6v10H7zM4 4.5a2.5 2.5 0 0 0 0 5M16 4.5a2.5 2.5 0 0 1 0 5",
  shelf: "M2 2h16v10H2zM2 7h16M8 2v5M13 7v5",
} as const;
/** 平面図の家具記号。区画の種類を形で見分ける。 */
function Fixture(props: { kind: keyof typeof fixtures }) {
  return (
    <svg
      aria-hidden="true"
      class="shrink-0"
      width="20"
      height="14"
      viewBox="0 0 20 14"
      fill="none"
      stroke="currentColor"
    >
      <path d={fixtures[props.kind]} stroke-width="1.2" stroke-linejoin="round" />
    </svg>
  );
}
function Padlock(props: { held: boolean }) {
  return (
    <svg
      aria-hidden="true"
      class="shrink-0"
      width="12"
      height="14"
      viewBox="0 0 12 14"
      fill="none"
      stroke="currentColor"
    >
      <path
        d={
          props.held
            ? "M3 6V4a3 3 0 0 1 6 0v2M1.5 6h9v6.5h-9z"
            : "M3 6V4a3 3 0 0 1 5.6-1.5M1.5 6h9v6.5h-9z"
        }
        stroke-width="1.3"
        stroke-linejoin="round"
      />
    </svg>
  );
}
type AgentState = ReturnType<typeof deriveSpaceAgentState>["state"];
const stateInk: Record<AgentState, string> = {
  needs_human: "var(--privileged-fg)",
  error: "var(--danger-fg)",
  running: "var(--accent-fg)",
  celebrating: "var(--success-fg)",
  completed: "var(--success-fg)",
  waiting_lock: "var(--fg-muted)",
  queued: "var(--fg-muted)",
  idle: "var(--fg-muted)",
};
const slotEngine: Partial<Record<string, EngineId>> = {
  anthropic: "claude",
  openai: "codex",
  google: "antigravity",
  xai: "grok",
};
/** 上から見た椅子。背もたれと座面の線が状態、中央がモデルを表す。 */
function Chair(props: { state: AgentState; engine: EngineId; pulse: boolean; mirrored: boolean }) {
  return (
    <span class="relative grid size-9 shrink-0 place-items-center">
      <span
        aria-hidden="true"
        class="absolute inset-1.5 rounded-full"
        style={{ background: "var(--bg-well)" }}
      />
      <svg
        aria-hidden="true"
        class="absolute inset-0"
        classList={{ "animate-pulse": props.pulse, "-scale-x-100": props.mirrored }}
        width="36"
        height="36"
        viewBox="0 0 36 36"
        fill="none"
        style={{ color: props.state === "idle" ? "var(--fg-subtle)" : stateInk[props.state] }}
        stroke="currentColor"
      >
        <circle
          cx="18"
          cy="18"
          r="12.5"
          stroke-width="1.25"
          stroke-dasharray={
            props.state === "waiting_lock" || props.state === "queued" ? "3 2.6" : undefined
          }
        />
        <path d="M4.5 25.8a15.6 15.6 0 0 1 0-15.6" stroke-width="2.5" stroke-linecap="round" />
      </svg>
      <span class="relative inline-flex">
        <ProviderIcon engine={props.engine} size={15} />
      </span>
    </span>
  );
}
type Place = "lead" | "desk" | "review" | "sofa" | "booth" | "shelf";
const seatButton = {
  ...fluid,
  padding: "0",
  background: "transparent",
  "border-width": "0",
} as const;
/** 天板。ソファと棚には天板がなく、選択時だけ面を敷く。 */
function worktop(place: Place, state: AgentState, selected: boolean) {
  const bare = place === "sofa" || place === "shelf";
  return {
    background: selected
      ? "color-mix(in srgb, var(--accent-fg) 12%, var(--bg-raised))"
      : bare
        ? "transparent"
        : place === "review"
          ? "var(--bg-canvas)"
          : "var(--bg-raised)",
    border: `1px solid ${
      selected
        ? "var(--accent-fg)"
        : state === "needs_human"
          ? "var(--privileged-border)"
          : state === "error"
            ? "var(--danger-border)"
            : bare
              ? "transparent"
              : "var(--border-strong)"
    }`,
    "border-radius": "var(--radius-sm)",
  };
}
/** 廊下側に開く扉。部屋に要対応があると灯る。 */
function Door(props: { lit: boolean }) {
  return (
    <svg
      aria-hidden="true"
      class="pointer-events-none absolute top-full right-6"
      width="22"
      height="20"
      viewBox="0 0 22 20"
      fill="none"
      style={{
        "margin-top": "-5px",
        color: props.lit ? "var(--privileged-fg)" : "var(--fg-subtle)",
      }}
      stroke="currentColor"
    >
      <path d="M1 0h20v5H1z" fill="var(--bg-well)" stroke="none" />
      <path d="M1 0v5M21 0v5M21 5v14" stroke-width="1.25" />
      <path d="M21 19A20 14 0 0 1 1 5" stroke-width="1" stroke-dasharray="2 2" />
    </svg>
  );
}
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
      // 縦スクロールバーの出入りで床の幅と部屋の列数が変わらないようにする。
      scroller.style.setProperty("scrollbar-gutter", "stable");
      const measure = () => {
        scroller.style.scrollPaddingTop = `${Math.ceil(toolbar.getBoundingClientRect().height) + 1}px`;
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(toolbar);
      onCleanup(() => {
        observer.disconnect();
        scroller.style.removeProperty("scroll-padding-top");
        scroller.style.removeProperty("scrollbar-gutter");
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
    function pill(a: Accessor<Agent>, place: Place, mirrored: Accessor<boolean> = () => false) {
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
            const selected = () => p.selectedThreadId === a().threadId;
            const urgent = () => state().state === "needs_human" || state().state === "error";
            const label = () => (
              <>
                <span aria-hidden="true" class="inline-flex shrink-0">
                  <Show
                    keyed
                    when={typeof document !== "undefined" && spaceIcon(state())}
                    fallback="●"
                  >
                    {(icon) => <Icon name={icon} size={12} />}
                  </Show>
                </span>
                {formatSpaceSummaryStateLabel(summary(), state().state, p.locale)}
              </>
            );
            return (
              <Button
                class={`relative w-full min-w-0 justify-start text-left hover:brightness-110 ${mirrored() ? "flex-row-reverse" : ""}`}
                style={seatButton}
                data-space-thread-id={a().threadId}
                data-space-model-family={slot()}
                data-space-state={state().state}
                data-space-lod={a().lod}
                aria-pressed={selected()}
                variant="secondary"
                onClick={() => p.onSelectAgent(id, a().threadId)}
              >
                <span
                  aria-hidden="true"
                  class="absolute inset-y-0"
                  classList={{
                    "left-4 right-0": !mirrored(),
                    "left-0 right-4": mirrored(),
                  }}
                  style={worktop(place, state().state, selected())}
                />
                <Chair
                  mirrored={mirrored()}
                  state={state().state}
                  engine={slotEngine[slot()] ?? summary().preferredEngine}
                  pulse={
                    !!p.live && (state().state === "running" || state().state === "needs_human")
                  }
                />
                <span
                  class="relative grid min-w-0 flex-1 gap-1 py-2"
                  classList={{ "pr-2.5": !mirrored(), "pl-2.5": mirrored() }}
                >
                  <span class="flex min-w-0 items-start justify-between gap-2">
                    <strong
                      class="line-clamp-2 min-w-0 leading-snug"
                      style={{
                        "font-weight": "var(--weight-semibold)",
                        color: place === "shelf" ? "var(--fg-muted)" : undefined,
                      }}
                      title={summary().title}
                    >
                      {summary().title}
                    </strong>
                    <Show when={p.floor.you?.threadId === a().threadId}>
                      <Badge tone="accent" class="font-mono">
                        YOU
                      </Badge>
                    </Show>
                  </span>
                  <span class="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs font-normal">
                    <span class="ap-ink-muted">
                      {formatSpaceSlotLabel(slot(), p.locale)} ·{" "}
                      {formatSpaceRoleLabel(
                        place === "review" ? "review" : summary().role,
                        p.locale,
                      )}
                    </span>
                    <span class="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Show when={summary().conflictCount > 0}>
                        <Badge tone="danger">
                          {tr("Conflicts")} {summary().conflictCount}
                        </Badge>
                      </Show>
                      <Show
                        when={urgent()}
                        fallback={
                          <span
                            class="inline-flex items-center gap-1"
                            style={{ color: stateInk[state().state] }}
                          >
                            {label()}
                          </span>
                        }
                      >
                        <Badge tone={state().tone} class="gap-1">
                          {label()}
                        </Badge>
                      </Show>
                    </span>
                  </span>
                </span>
              </Button>
            );
          }}
        </Show>
      );
    }
    function pair(s: Accessor<Seat>, place: Place) {
      return (
        <div class="min-w-0">
          {pill(s, place)}
          <Show when={s().reviewers.length}>
            <div class="min-w-0" data-space-review-of={s().threadId}>
              <ById by={threadKey} each={s().reviewers}>
                {(a) => (
                  // 担当者の椅子の中心から降りた配線が、レビュー席の側面に入る。
                  <div class="relative min-w-0 pt-2 pl-10">
                    <Show when={s().reviewers.at(-1)?.threadId !== a().threadId}>
                      <span
                        aria-hidden="true"
                        class="absolute inset-y-0 left-4.5"
                        style={{ "border-left": "1px solid var(--accent-border)" }}
                      />
                    </Show>
                    <span
                      aria-hidden="true"
                      class="absolute top-0 left-4.5 w-6 rounded-bl-lg"
                      style={{
                        height: "calc(50% + 0.25rem)",
                        "border-left": "1px solid var(--accent-border)",
                        "border-bottom": "1px solid var(--accent-border)",
                      }}
                    />
                    {pill(a, "review")}
                  </div>
                )}
              </ById>
            </div>
          </Show>
        </div>
      );
    }
    // 部屋番号と席番号をつないだ所番地。席番号は投影の安定スロットと一致する。
    const address = (index: number | undefined) =>
      `${String(room().index + 1).padStart(2, "0")}.${String((index ?? 0) + 1).padStart(2, "0")}`;
    const focused = () => p.focusedProjectId === id;
    const here = () => p.floor.you?.projectId === id;
    return (
      <section
        aria-label={room().name}
        class="relative grid min-w-0"
        data-space-project-id={id}
        data-space-room-slot={room().index}
        data-space-beacon={String(room().beacon)}
      >
        <Card
          class="min-w-0"
          disableBodyContainment
          style={{
            "--card-padding": "0",
            // 二重線の壁。内側の線は box-shadow で引き、寸法を変えない。
            padding: "4px",
            background: `${gridLines(1.5, "16px")},var(--bg-panel)`,
            "border-color": focused() ? "var(--accent-fg)" : "var(--border-strong)",
            "border-radius": "2px",
            "box-shadow": `inset 0 0 0 3px var(--bg-canvas), inset 0 0 0 4px ${focused() ? "var(--accent-border)" : "var(--border-subtle)"}`,
          }}
        >
          <header
            class="flex min-w-0 flex-wrap items-stretch"
            style={{
              background: focused()
                ? "color-mix(in srgb, var(--accent-fg) 7%, var(--bg-canvas))"
                : "var(--bg-canvas)",
              "border-bottom": wall,
            }}
          >
            <Button
              class="min-w-0 items-stretch justify-start text-left hover:brightness-125"
              variant="ghost"
              style={{
                ...fluid,
                flex: "1 1 11rem",
                padding: "0",
                gap: "0",
                "border-width": "0",
                "border-radius": "0",
                "outline-offset": "-2px",
              }}
              aria-pressed={focused()}
              data-space-room-button={id}
              onClick={() => p.onSelectRoom(id)}
            >
              <span
                class="relative grid w-11 shrink-0 place-items-center font-mono"
                style={{
                  "border-right": wall,
                  background: here() ? "var(--accent-fg)" : undefined,
                  color: here() ? "var(--bg-well)" : "var(--fg-muted)",
                }}
              >
                {String(room().index + 1).padStart(2, "0")}
              </span>
              <strong
                class="min-w-0 self-center px-3 py-2 text-sm leading-snug"
                style={{ "font-weight": "var(--weight-semibold)" }}
              >
                {room().name}
              </strong>
            </Button>
            <span class="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1.5 text-xs">
              <Show when={p.groupName?.(id)}>
                {(name) => (
                  <Badge data-space-group="" class="max-w-24 truncate" title={name()}>
                    {name()}
                  </Badge>
                )}
              </Show>
              <Show when={counts().running}>
                <span class="tabular-nums" style={{ color: "var(--accent-fg)" }}>
                  {tr("Running")} {counts().running}
                </span>
              </Show>
              <Show when={counts().attention}>
                <Badge tone="privileged" class="tabular-nums">
                  {tr("Attention")} {counts().attention}
                </Badge>
              </Show>
              <Show when={here()}>
                <Badge tone="accent" class="font-mono">
                  YOU
                </Badge>
              </Show>
              <Show when={p.onRequestNewWorker}>
                <Button
                  size="sm"
                  data-space-add-worker={id}
                  onClick={() => p.onRequestNewWorker?.(id)}
                >
                  + Worker
                </Button>
              </Show>
            </span>
          </header>
          <Show when={room().commandDesk.length > 0}>
            {/* 入口に面した統括席。部屋の幅いっぱいのカウンターとして床から切り分ける。 */}
            <div
              data-space-zone="command-desk"
              class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5"
              style={{ background: "var(--bg-canvas)", "border-bottom": hairline }}
            >
              <span class="flex items-center gap-2 text-xs font-medium ap-ink-muted">
                <Fixture kind="command" />
                {tr("Command Desk")}
              </span>
              <div class="grid min-w-0 gap-2" style={{ flex: "1 1 15rem", ...columns("15rem") }}>
                <ById by={threadKey} each={room().commandDesk}>
                  {(s) => pair(s, "lead")}
                </ById>
              </div>
            </div>
          </Show>
          <div class="grid min-w-0 gap-4 p-3">
            <Show
              when={
                !room().commandDesk.length &&
                !desks().length &&
                !room().folderStudios.length &&
                !room().booths.length &&
                !shelf().length
              }
            >
              <span class="flex items-center gap-2 py-1 text-xs ap-ink-muted">
                <Fixture kind="desk" />
                {tr("Idle")}
              </span>
            </Show>
            <Show when={desks().length}>
              <div
                data-space-zone="worktree-desks"
                class="grid min-w-0 items-start gap-x-3 gap-y-4"
                style={columns("15rem")}
              >
                <ById by={threadKey} each={desks()}>
                  {(desk) => (
                    <div class="grid min-w-0 gap-1.5" data-space-desk-slot={desk().index}>
                      <span class="flex min-w-0 items-center gap-2 pl-4 font-mono text-xs ap-ink-muted">
                        <span class="shrink-0 tabular-nums">{address(desk().index)}</span>
                        <Show when={p.summariesById[desk().threadId]?.worktreeBranch?.trim()}>
                          {(branch) => (
                            <span
                              class="min-w-0 truncate"
                              style={{ color: "var(--fg-default)" }}
                              title={branch()}
                            >
                              {branch()}
                            </span>
                          )}
                        </Show>
                      </span>
                      {pair(desk, "desk")}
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
                    class="min-w-0 overflow-hidden"
                    disableBodyContainment
                    data-space-zone="folder-studio"
                    data-space-repo-id={studio().repoId}
                    data-space-desk-slot={studio().index}
                    style={{
                      "--card-padding": "0",
                      background: "var(--bg-panel)",
                      "border-color": "var(--border-strong)",
                      "border-radius": "2px",
                    }}
                  >
                    <div
                      class="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                      style={{ "border-bottom": hairline }}
                    >
                      <span class="flex items-center gap-2 font-medium ap-ink-muted">
                        <Fixture kind="folder" />
                        {tr("Folder")} {(studio().index ?? 0) + 1}
                      </span>
                      <span
                        class="inline-flex items-center gap-1.5"
                        style={{
                          color: studio().lock.held ? "var(--privileged-fg)" : "var(--success-fg)",
                        }}
                        data-space-folder-locked={String(studio().lock.held)}
                      >
                        <Padlock held={studio().lock.held} />
                        {studio().lock.held ? tr("LOCKED (1 writer)") : tr("Available")}
                      </span>
                    </div>
                    <div class="flex min-w-0 flex-wrap">
                      <div
                        class="grid min-w-0 content-start gap-3 p-3"
                        style={{ flex: "3 1 15rem", ...columns("14rem") }}
                      >
                        <ById
                          by={threadKey}
                          each={studio().agents.filter((a) => !waiting(a) && showPair(a))}
                        >
                          {(s) => pair(s, "desk")}
                        </ById>
                        <ById
                          by={threadKey}
                          each={agents().filter(
                            (a) =>
                              a.threadId === studio().lock.ownerThreadId &&
                              !studio().agents.some((s) => s.threadId === a.threadId),
                          )}
                        >
                          {(a) => pill(a, "desk")}
                        </ById>
                      </div>
                      <Show when={studio().lock.waitingThreadIds?.length}>
                        {/* 背もたれと肘掛けで三方を囲み、手前だけ開けたソファ。 */}
                        <div
                          data-space-waiting-sofa="true"
                          class="m-3 grid min-w-0 content-start gap-1 p-2"
                          style={{
                            flex: "2 1 13rem",
                            background: "var(--bg-well)",
                            border: "6px solid var(--bg-raised)",
                            "border-bottom-width": "0",
                            "border-radius": "var(--radius-lg) var(--radius-lg) 4px 4px",
                            outline: hairline,
                          }}
                        >
                          <span class="flex items-center gap-2 px-1 text-xs font-medium ap-ink-muted">
                            <Fixture kind="sofa" />
                            {tr("Waiting Sofa")}
                          </span>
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
                            {(s) => pair(s, "sofa")}
                          </ById>
                        </div>
                      </Show>
                    </div>
                  </Card>
                );
              }}
            </ById>
            <ById by={(b) => b.id} each={room().booths}>
              {(b) => {
                const ready = () => !!p.readyArenas?.has(b().id);
                return (
                  <Card
                    class="min-w-0 overflow-hidden"
                    disableBodyContainment
                    data-space-zone="compare-booth"
                    data-space-arena-id={b().id}
                    data-space-desk-slot={b().index}
                    style={{
                      "--card-padding": "0",
                      background: "var(--bg-panel)",
                      "border-radius": "2px",
                      "border-color": ready() ? "var(--privileged-border)" : "var(--border-strong)",
                    }}
                  >
                    <Button
                      class="w-full min-w-0 flex-wrap justify-between text-xs hover:brightness-125"
                      variant="ghost"
                      data-space-booth-id={b().id}
                      style={{
                        ...fluid,
                        padding: "0.375rem 0.75rem",
                        "border-width": "0 0 1px",
                        "border-color": "var(--border-subtle)",
                        "border-radius": "0",
                        "outline-offset": "-2px",
                      }}
                      onClick={() => p.onSelectBooth?.(id, b().id)}
                    >
                      <span class="flex items-center gap-2">
                        <span class="inline-flex ap-ink-muted">
                          <Fixture kind="booth" />
                        </span>
                        Compare {(b().index ?? 0) + 1}
                      </span>
                      <span class="flex items-center gap-2">
                        <Show when={ready()}>
                          <Badge tone="privileged">{tr("Ready for selection")}</Badge>
                        </Show>
                        <svg
                          aria-hidden="true"
                          width="8"
                          height="12"
                          viewBox="0 0 8 12"
                          fill="none"
                          stroke="currentColor"
                        >
                          <path d="m2 2 4 4-4 4" stroke-width="1.4" />
                        </svg>
                      </span>
                    </Button>
                    <div class="grid min-w-0 gap-2 p-3" style={columns("13rem")}>
                      <ById by={threadKey} each={b().candidates}>
                        {(a) =>
                          // 候補を左右交互に座らせ、机を挟んで向かい合わせる。
                          pill(
                            a,
                            "booth",
                            () =>
                              b().candidates.findIndex((c) => c.threadId === a().threadId) % 2 ===
                              1,
                          )
                        }
                      </ById>
                    </div>
                  </Card>
                );
              }}
            </ById>
            <Show when={shelf().length}>
              <details
                class="group min-w-0"
                style={{ "border-top": hairline }}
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
                <summary class="flex min-h-11 list-none items-center gap-2 text-xs font-medium ap-ink-muted">
                  <Fixture kind="shelf" />
                  {t("Completed & Chats ({p0})", { p0: shelf().length })}
                  <svg
                    aria-hidden="true"
                    class="ml-auto group-open:rotate-90"
                    width="8"
                    height="12"
                    viewBox="0 0 8 12"
                    fill="none"
                    stroke="currentColor"
                  >
                    <path d="m2 2 4 4-4 4" stroke-width="1.4" />
                  </svg>
                </summary>
                <div class="grid min-w-0 gap-2 pt-1" style={columns("13rem")}>
                  <ById by={threadKey} each={shelf()}>
                    {(a) => pill(a, "shelf")}
                  </ById>
                </div>
              </details>
            </Show>
          </div>
        </Card>
        <Door lit={room().beacon} />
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
      class="m-0 min-h-full min-w-0 border-0 p-0"
      style={{
        outline: "none",
        "overflow-wrap": "anywhere",
        background: `${plan},var(--bg-well)`,
      }}
    >
      <div
        ref={toolbar}
        data-space-toolbar="true"
        class={`${row} sticky top-0 z-10 px-3 py-2`}
        style={{ background: "var(--bg-well)", "border-bottom": hairline }}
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
          <small class="text-xs ap-ink-muted">{t("{p0} hidden", { p0: hidden() })}</small>
        </Show>
        <Show when={directory()}>
          <SpaceDirectoryDialog {...p} close={() => setDirectory(false)} locate={locate} />
        </Show>
      </div>
      {/* 列は床の幅だけで決まる均等割り（最大4列）。机が増減しても隣室は動かない。 */}
      <div
        class="grid min-w-0 gap-5 px-3 pt-3 pb-6"
        style={columns("max(28rem,calc(25% - 0.9375rem))")}
      >
        <ById
          by={(r) => r.projectId}
          each={rooms()}
          fallback={<Card style={{ "grid-column": "1 / -1" }}>{tr("No active projects.")}</Card>}
        >
          {project}
        </ById>
      </div>
    </fieldset>
  );
}
