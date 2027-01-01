import { classifySpaceAttention } from "@anyprojects/contracts";
import {
  type Accessor,
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import type {
  SpaceAvatarFallback,
  SpaceAvatarTarget,
  StageInput,
  StageView,
} from "../../space/vrm-stage-runtime.js";
import { Icon } from "../Icon.js";
import { Badge, Button, Card, Notice } from "../ui/index.js";
import { SpaceDirectoryDialog } from "./SpaceDirectoryDialog.js";
import {
  deriveSpaceAgentState,
  focusInitialFloor,
  formatSpaceRoleLabel,
  formatSpaceSlotLabel,
  formatSpaceSummaryStateLabel,
  roomSeats,
  type SpaceJump,
  type SpaceTarget,
  spaceIcon,
  spaceText,
} from "./space-meta.js";
export interface Space3DStageProps extends StageInput {
  groupName?: ((id: string) => string | undefined) | undefined;
  bindStageView?: (read: (() => StageView) | undefined) => void;
  takeStageView?: () => StageView | null | undefined;
  hostId?: string;
  jumpTarget?: () => SpaceJump | undefined;
  drawerOpen?: () => boolean;
  avatarTarget?: SpaceAvatarTarget | null;
  onWebGlFallback?: (reason: string) => void;
}
type Runtime = typeof import("../../space/vrm-stage-runtime.js");

// 投影が変わっても、同じ ID のラベルと選択肢は DOM とフォーカスを保つ。
function ById<T extends { id: string }>(props: {
  each: readonly T[] | undefined;
  children: (id: string, item: Accessor<T>) => JSX.Element;
}) {
  const items = createMemo(() => new Map(props.each?.map((item) => [item.id, item])));
  return (
    <For each={[...items().keys()]}>
      {(id) => <Show when={items().get(id)}>{(item) => props.children(id, item)}</Show>}
    </For>
  );
}

export function Space3DStage(p: Space3DStageProps) {
  const tr = (key: Parameters<typeof spaceText>[1]) => spaceText(p.locale, key);
  const labels = new Map<string, HTMLElement>();
  const label = (key: string) => (el: HTMLElement) => {
    labels.set(key, el);
    onCleanup(() => {
      if (labels.get(key) === el) labels.delete(key);
    });
  };
  let canvas!: HTMLCanvasElement;
  const [runtime, setRuntime] = createSignal<Runtime>();
  const [stage, setStage] = createSignal<ReturnType<Runtime["createSpaceStage"]>>();
  const [fallbacks, setFallbacks] = createSignal<ReadonlySet<SpaceAvatarFallback>>(new Set());
  const host = createMemo(() => ({ id: p.hostId, target: p.avatarTarget }), undefined, {
    equals: (a, b) =>
      !!a &&
      a.id === b.id &&
      a?.target?.url === b.target?.url &&
      JSON.stringify(a?.target?.headers) === JSON.stringify(b.target?.headers),
  });
  onMount(() => {
    let closed = false;
    onCleanup(() => {
      closed = true;
    });
    void import("../../space/vrm-stage-runtime.js").then(
      (module) => {
        if (!closed) setRuntime(module);
      },
      () => {
        if (!closed) p.onWebGlFallback?.("webgl-import");
      },
    );
  });
  createEffect(() => {
    const module = runtime();
    const connection = host();
    if (!module || !connection) return;
    try {
      const current = module.createSpaceStage(
        canvas,
        connection.target,
        labels,
        (reason) => p.onWebGlFallback?.(reason),
        setFallbacks,
      );
      const bind = untrack(() => p.bindStageView);
      bind?.(current.getView);
      setStage(current);
      onCleanup(() => {
        bind?.(undefined);
        current.dispose();
        setStage(undefined);
      });
    } catch {
      p.onWebGlFallback?.("webgl-unavailable");
    }
  });
  const [selectionToken, bumpSelection] = createSignal(0);
  const [proximateTarget, setTarget] = createSignal<SpaceTarget | null>(null);
  let origin: NonNullable<StageInput["selectionOrigin"]> = "pointer";
  const sameDrawer = () => {
    const target = proximateTarget();
    return !!(
      target &&
      p.drawerOpen?.() &&
      target.projectId === p.focusedProjectId &&
      (target.arenaId
        ? !p.selectedThreadId && target.arenaId === p.selectedArenaId
        : target.threadId === p.selectedThreadId && (!!target.threadId || !p.selectedArenaId))
    );
  };
  const inspect = () => {
    const target = proximateTarget();
    if (!target) return;
    if (sameDrawer()) {
      const panel = document.getElementById("ap-right");
      if (panel) {
        (
          panel.querySelector<HTMLElement>("[data-space-reply-input]:not(:disabled)") ?? panel
        ).focus({ preventScroll: true });
      }
      return;
    }
    batch(() => {
      origin = "proximity";
      if (target.threadId) p.onSelectAgent(target.projectId, target.threadId);
      else if (target.arenaId) p.onSelectBooth?.(target.projectId, target.arenaId);
      else p.onSelectRoom(target.projectId);
      bumpSelection((n) => n + 1);
    });
  };
  const [readyStage, setReadyStage] = createSignal<ReturnType<Runtime["createSpaceStage"]>>();
  const [jumpRequest, requestJump] = createSignal<SpaceJump>();
  // 再投影で同じ巡回先が再通知されても Directory の移動を上書きしない。
  createEffect(() => {
    if (readyStage()) focusInitialFloor(canvas);
  });
  const attentionTarget = createMemo(() => p.jumpTarget?.());
  createEffect(() => {
    requestJump(attentionTarget());
  });
  createEffect(() => {
    const target = jumpRequest();
    const current = readyStage();
    if (target && current) {
      requestJump(undefined);
      origin = "jump";
      untrack(() => current.jump(target));
      if (target.focusFloor !== false) canvas.focus({ preventScroll: true });
    }
  });
  const onSelectBooth = (pid: string, aid: string) =>
    batch(() => {
      origin = "pointer";
      p.onSelectBooth?.(pid, aid);
      bumpSelection((n) => n + 1);
    });
  const onSelectRoom = (id: string) =>
    batch(() => {
      origin = "pointer";
      p.onSelectRoom(id);
      bumpSelection((n) => n + 1);
    });
  const onSelectAgent = (project: string, id: string) =>
    batch(() => {
      origin = "pointer";
      p.onSelectAgent(project, id);
      bumpSelection((n) => n + 1);
    });
  const snapshot = createMemo(
    (
      previous:
        | {
            connection: ReturnType<typeof host>;
            layout: ReturnType<Runtime["layoutSpaceOffice"]>;
            input: StageInput;
          }
        | undefined,
    ) => {
      const module = runtime();
      if (!module) return;
      const input: StageInput = {
        ...p,
        onSelectBooth,
        onSelectRoom,
        onSelectAgent,
        selectionOrigin: previous?.input.selectionToken === selectionToken() ? "pointer" : origin,
        onProximity: setTarget,
        onInspect: inspect,
        onOpenDirectory: () => setDirectory(true),
        selectionToken: selectionToken(),
        avatarState: p.avatarTarget ? (p.avatarState ?? null) : null,
      };
      const connection = host();
      return {
        input,
        connection,
        layout: module.layoutSpaceOffice(
          input,
          previous && previous.connection === connection ? previous.layout.rowCounts : undefined,
        ),
      };
    },
  );
  const layout = () => snapshot()?.layout;
  createEffect(() => {
    const next = snapshot(),
      current = stage();
    if (next && current)
      untrack(() => {
        current.update(next.input, next.layout);
        const saved = next.layout.rooms.length ? p.takeStageView?.() : null;
        if (saved) current.restoreView(saved);
      });
    // 初回配置前の要求を保持し、同じランタイムの再投影では再実行しない。
    setReadyStage(next ? current : undefined);
  });
  const near = () =>
    layout()?.people.find((a) => a.threadId && a.threadId === proximateTarget()?.threadId);
  const locks = createMemo(() =>
    Object.fromEntries(
      p.floor.rooms.flatMap((r) => r.folderStudios.map((s) => [s.repoId, s.lock])),
    ),
  );
  const counts = createMemo(
    () =>
      new Map(
        p.floor.rooms.map((r) => {
          const states = roomSeats(r).flatMap(({ threadId }) => {
            const t = p.summariesById[threadId];
            return t
              ? [
                  deriveSpaceAgentState(
                    t,
                    locks(),
                    p.nowMs ?? Date.now(),
                    p.recentCompletedUntilByThreadId,
                  ).state,
                ]
              : [];
          });
          return [
            r.projectId,
            {
              running: states.filter((s) => s === "running").length,
              attention: roomSeats(r).filter(({ threadId }) => {
                const t = p.summariesById[threadId];
                return t && classifySpaceAttention(t) !== null;
              }).length,
            },
          ];
        }),
      ),
  );
  const roomStatus = (id: string) => {
    const count = counts().get(id);
    return (
      [
        count?.running && `${tr("Running")} ${count.running}`,
        count?.attention && `${tr("Attention")} ${count.attention}`,
      ]
        .filter(Boolean)
        .join(" · ") || tr("Idle")
    );
  };
  const nearBooth = () =>
    proximateTarget()?.arenaId
      ? layout()?.desks.find(
          (d) =>
            d.arenaId === proximateTarget()?.arenaId &&
            d.projectId === proximateTarget()?.projectId,
        )
      : undefined;
  // 描画側の desk ID は中央の Coordinator 席を飛ばす。
  const booths = createMemo(
    () =>
      new Map<string, { projectId: string; id: string }>(
        p.floor.rooms.flatMap((room) =>
          room.booths.map((b) => {
            const index = b.index ?? 0;
            return [
              `${room.projectId}:${index >= 4 ? index + 1 : index}`,
              { projectId: room.projectId, id: b.id },
            ] as const;
          }),
        ),
      ),
  );
  const [stackedHud, setStackedHud] = createSignal(false);
  const [directory, setDirectory] = createSignal(false);
  const select = (id: string) => {
    const a = layout()?.people.find((person) => person.id === id);
    if (a?.threadId) onSelectAgent(a.projectId, a.threadId);
  };
  return (
    <div
      data-space-floor="true"
      data-space-renderer="3d"
      class="relative min-w-0 overflow-hidden"
      style={{ height: "100%", "min-height": "24rem", background: "var(--bg-well)" }}
    >
      <canvas
        ref={canvas}
        tabIndex={0}
        class="absolute inset-0 h-full w-full"
        aria-label={tr(
          "Space office. Arrow keys to move YOU, Shift and arrow keys to pan, + and − to zoom, Home to recenter. N or Shift+N to jump, Enter to inspect.",
        )}
        style={{ "touch-action": "none", cursor: "grab" }}
      />
      <ById each={layout()?.desks.filter((d) => d.kind !== "worktree" || d.label)}>
        {(id, d) => (
          <div
            ref={label(`desk:${id}`)}
            class="pointer-events-none absolute flex items-center gap-1"
            data-space-zone={d().kind}
            style={{
              "white-space": "nowrap",
              left: "0",
              top: "0",
              background: "var(--bg-panel)",
              "border-radius": "var(--radius-md)",
            }}
          >
            <Show
              when={d().kind === "booth" && booths().get(id)}
              fallback={
                <Badge class="block truncate" style={{ "max-width": "9rem" }}>
                  {d().label}
                </Badge>
              }
            >
              {(b) => (
                <Button
                  class="pointer-events-auto"
                  size="sm"
                  data-space-booth-id={b().id}
                  onClick={() => onSelectBooth(b().projectId, b().id)}
                >
                  {d().label} · {d().ready ? tr("Ready for selection") : tr("Running")}
                </Button>
              )}
            </Show>

            <Show when={d().kind === "studio"}>
              <Badge
                tone={d().locked ? "privileged" : "success"}
                data-space-folder-locked={String(d().locked)}
              >
                {d().locked ? tr("LOCKED (1 writer)") : tr("Available")}
              </Badge>
              <span class="sr-only">
                {d().label} · {tr("Waiting Sofa")}
              </span>
            </Show>
          </div>
        )}
      </ById>
      <ById each={layout()?.people}>
        {(id, a) => (
          <Show
            when={a().threadId}
            fallback={
              <div
                ref={label(`agent:${id}`)}
                data-space-you="true"
                class="pointer-events-none absolute"
                style={{
                  left: "0",
                  top: "0",
                  background: "var(--bg-panel)",
                  "border-radius": "var(--radius-md)",
                }}
              >
                <Badge tone="privileged">YOU</Badge>
              </div>
            }
          >
            <Button
              ref={label(`agent:${id}`)}
              size="sm"
              class="absolute gap-1"
              style={{
                padding: "0 6px",
                left: "0",
                top: "0",
                height: "24px",
                "font-size": "var(--text-xs)",
                "border-color":
                  p.selectedThreadId === id ? "var(--accent-fg)" : "var(--border-strong)",
              }}
              data-space-thread-id={id}
              data-space-state={a().state.state}
              data-space-lod={a().full ? "full" : "orb"}
              aria-pressed={p.selectedThreadId === id}
              onClick={() => select(id)}
              title={`${p.summariesById[id]?.title ?? ""} · ${formatSpaceSummaryStateLabel(p.summariesById[id], a().state.state, p.locale)}`}
              aria-label={`${formatSpaceSlotLabel(a().slot, p.locale)} · ${p.summariesById[id]?.title ?? ""} · ${formatSpaceSummaryStateLabel(p.summariesById[id], a().state.state, p.locale)}`}
            >
              <Badge tone={a().state.tone} style={{ padding: "0", border: "0" }}>
                <Show keyed when={spaceIcon(a().state)}>
                  {(icon) => <Icon name={icon} size={14} />}
                </Show>
              </Badge>
              <span class="truncate" data-plate-detail style={{ "max-width": "9.5rem" }}>
                {p.summariesById[id]?.title || formatSpaceSlotLabel(a().slot, p.locale)}
              </span>
              <small data-plate-detail>{formatSpaceSlotLabel(a().slot, p.locale)}</small>
              <span class="sr-only">
                {formatSpaceSummaryStateLabel(p.summariesById[id], a().state.state, p.locale)}
              </span>
            </Button>
          </Show>
        )}
      </ById>
      <ById each={layout()?.rooms}>
        {(id, r) => (
          <Button
            ref={label(`room:${id}`)}
            class="absolute gap-2"
            style={{ left: "0", top: "0", "max-width": "95%" }}
            data-space-project-id={id}
            data-space-beacon={String(r().beacon)}
            aria-pressed={p.focusedProjectId === id}
            onClick={() => onSelectRoom(id)}
          >
            <strong class="truncate" style={{ "max-width": "12rem" }}>
              {r().name}
            </strong>
            <span class="sr-only">{tr("Space")}</span>
            <Show when={p.groupName?.(id)}>
              {(name) => (
                <Badge data-space-group="" class="max-w-24 truncate" title={name()}>
                  {name()}
                </Badge>
              )}
            </Show>
            <Show when={counts().get(id)?.running}>
              <Badge tone="accent">
                {tr("Running")} {counts().get(id)?.running}
              </Badge>
            </Show>
            <Show when={counts().get(id)?.attention}>
              <Badge tone="privileged">
                {tr("Attention")} {counts().get(id)?.attention}
              </Badge>
            </Show>
          </Button>
        )}
      </ById>
      <Show when={fallbacks().size}>
        <Notice
          tone="caution"
          data-space-avatar-fallback-notice="true"
          class="pointer-events-none absolute"
          style={{
            top: "0.75rem",
            left: "0.75rem",
            "max-width": "min(22rem, calc(100% - 1.5rem))",
            background: "var(--bg-panel)",
          }}
        >
          {tr("Using bundled avatars.")}{" "}
          <Show when={fallbacks().has("load")}>{tr("A custom VRM could not be loaded.")}</Show>{" "}
          <Show when={fallbacks().has("budget")}>
            {tr("A custom VRM exceeded the GPU memory budget.")}
          </Show>
        </Notice>
      </Show>
      <Show
        when={p.floor.rooms.length}
        fallback={
          <div class="absolute inset-0 grid place-items-center">
            <Card>{tr("No active projects.")}</Card>
          </div>
        }
      >
        <div
          data-space-hud="true"
          ref={(hud) => {
            createEffect(() => {
              const current = stage();
              if (!current) return;
              const measure = () => {
                setStackedHud(hud.clientWidth > 0 && hud.clientWidth < 580);
                const height = hud.offsetHeight;
                current.setBottomInset(height ? Math.max(56, height + 8) : 76);
              };
              const observer = new ResizeObserver(measure);
              observer.observe(hud);
              measure();
              onCleanup(() => observer.disconnect());
            });
          }}
          class="absolute flex flex-wrap items-center justify-between gap-2 p-2"
          style={{ inset: "auto 0 0" }}
        >
          <Button
            size="sm"
            aria-keyshortcuts="/"
            data-space-open-directory="true"
            aria-label={tr("Find room or agent…")}
            onClick={() => setDirectory(true)}
          >
            {tr("Find")} · /
          </Button>
          <Show when={directory()}>
            <SpaceDirectoryDialog
              is3d
              {...p}
              onSelectRoom={onSelectRoom}
              onSelectAgent={onSelectAgent}
              onSelectBooth={onSelectBooth}
              close={() => setDirectory(false)}
              locate={(target) => {
                requestJump({
                  arenaId: target.arenaId ?? null,
                  focusFloor: true,
                  projectId: target.projectId,
                  threadId:
                    target.threadId && !p.floor.shelvedIds.has(target.threadId)
                      ? target.threadId
                      : null,
                });
              }}
            />
          </Show>
          <Show when={proximateTarget()}>
            {(target) => (
              <Card
                padding="sm"
                data-space-context-dock="true"
                disableBodyContainment={sameDrawer()}
                class={sameDrawer() ? "min-w-0 flex-initial" : "min-w-0 flex-1"}
                style={{
                  order: stackedHud() ? -1 : undefined,
                  "max-width": stackedHud() ? "100%" : "34rem",
                  "flex-basis": stackedHud() ? "100%" : sameDrawer() ? "auto" : "15rem",
                  "--card-padding": sameDrawer() ? "0" : undefined,
                  background: sameDrawer() ? "transparent" : undefined,
                  "border-color": sameDrawer() ? "transparent" : undefined,
                  contain: sameDrawer() ? "none" : undefined,
                  overflow: sameDrawer() ? "visible" : undefined,
                  "box-shadow": sameDrawer() ? "none" : undefined,
                }}
              >
                <div class="flex min-w-0 items-center justify-between gap-2">
                  <Show when={!sameDrawer()}>
                    <div class="min-w-0 text-xs">
                      <Show when={nearBooth()}>
                        {(b) => (
                          <strong>
                            {b().label} · {b().ready ? tr("Ready for selection") : tr("Running")}
                          </strong>
                        )}
                      </Show>
                      <Show when={!nearBooth()}>
                        <Show
                          when={near()}
                          fallback={
                            <>
                              <strong>
                                {layout()?.rooms.find((r) => r.id === target().projectId)?.name}
                              </strong>
                              <div class="truncate">{roomStatus(target().projectId)}</div>
                            </>
                          }
                        >
                          {(agent) => (
                            <Show when={p.summariesById[agent().id]}>
                              {(summary) => (
                                <>
                                  <div class="flex items-center gap-1">
                                    <strong class="truncate">{summary().title}</strong>
                                    <Badge
                                      class="shrink-0 items-center gap-1 whitespace-nowrap"
                                      tone={agent().state.tone}
                                    >
                                      <Show keyed when={spaceIcon(agent().state)}>
                                        {(icon) => <Icon name={icon} size={13} />}
                                      </Show>
                                      {formatSpaceSummaryStateLabel(
                                        summary(),
                                        agent().state.state,
                                        p.locale,
                                      )}
                                    </Badge>
                                  </div>
                                  <div class="truncate">
                                    {formatSpaceRoleLabel(
                                      agent().review ? "review" : summary().role,
                                      p.locale,
                                    )}{" "}
                                    · {formatSpaceSlotLabel(agent().slot, p.locale)}
                                    {summary().worktreeBranch
                                      ? ` · ${summary().worktreeBranch}`
                                      : ""}
                                    <Show when={summary().conflictCount > 0}>
                                      {" "}
                                      · {tr("Conflicts")} {summary().conflictCount}
                                    </Show>
                                    <For
                                      each={[
                                        [
                                          tr("Privileged command"),
                                          summary().pendingPrivilegedCount,
                                        ],
                                        [tr("Approval"), summary().pendingPermissionCount],
                                        [tr("Question"), summary().pendingElicitationCount],
                                        [
                                          tr("Interactive surface"),
                                          summary().pendingInteractiveCount,
                                        ],
                                      ]}
                                    >
                                      {(pair) => (
                                        <Show when={pair[1]}>
                                          {" "}
                                          · {pair[0]} {pair[1]}
                                        </Show>
                                      )}
                                    </For>
                                  </div>
                                </>
                              )}
                            </Show>
                          )}
                        </Show>
                      </Show>
                    </div>
                  </Show>
                  <Button
                    class={
                      stackedHud() && sameDrawer()
                        ? "w-full justify-center whitespace-nowrap"
                        : "shrink-0 whitespace-nowrap"
                    }
                    size="sm"
                    data-space-dock-open="true"
                    onClick={inspect}
                  >
                    {sameDrawer()
                      ? tr("Focus drawer · Enter")
                      : target().threadId || target().arenaId
                        ? tr("Inspect · Enter")
                        : tr("Open room · Enter")}
                  </Button>
                </div>
              </Card>
            )}
          </Show>
          <div class="flex gap-1">
            {" "}
            <Button size="sm" aria-label={tr("Zoom out")} onClick={() => stage()?.zoom(0.8)}>
              −
            </Button>
            <Show when={p.floor.rooms.length > 1}>
              <Button
                size="sm"
                data-space-all-rooms="true"
                aria-keyshortcuts="Shift+Home"
                onClick={() => stage()?.focusAll()}
              >
                {tr("All rooms")}
              </Button>
            </Show>
            <Button size="sm" onClick={() => stage()?.focus()}>
              {tr("Recenter")}
            </Button>
            <Button size="sm" aria-label={tr("Zoom in")} onClick={() => stage()?.zoom(1.25)}>
              ＋
            </Button>
          </div>
        </div>
      </Show>
    </div>
  );
}
