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
} from "../../space/vrm-stage-runtime.js";
import { Badge, Button, Card, Notice, Select } from "../ui/index.js";
import { formatSpaceSlotLabel, formatSpaceStateLabel } from "./space-meta.js";

export interface Space3DStageProps extends StageInput {
  hostId?: string;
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
  const tr = (en: string, ja: string) => (p.locale === "ja" ? ja : en);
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
      setStage(current);
      onCleanup(() => {
        current.dispose();
        setStage(undefined);
      });
    } catch {
      p.onWebGlFallback?.("webgl-unavailable");
    }
  });
  const [selectionToken, bumpSelection] = createSignal(0);
  const onSelectRoom = (id: string) =>
    batch(() => {
      p.onSelectRoom(id);
      bumpSelection((n) => n + 1);
    });
  const onSelectAgent = (project: string, id: string) =>
    batch(() => {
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
        onSelectRoom,
        onSelectAgent,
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
    if (next && current) untrack(() => current.update(next.input, next.layout));
  });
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
          "Space office. Arrow keys to move YOU, Shift and arrow keys to pan, + and − to zoom, Home to recenter.",
          "Space オフィス。矢印キーで YOU を移動、Shift＋矢印キーで視点移動、＋と－で拡大縮小、Home で中央に戻ります。",
        )}
        style={{ "touch-action": "none", cursor: "grab" }}
      />
      <ById each={layout()?.desks}>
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
            <Show when={d().kind !== "studio"}>
              <Badge class="truncate" style={{ "max-width": "9rem" }}>
                {d().label}
              </Badge>
            </Show>
            <Show when={d().kind === "studio"}>
              <Badge
                tone={d().locked ? "privileged" : "success"}
                data-space-folder-locked={String(d().locked)}
              >
                {d().locked
                  ? tr("LOCKED (1 writer)", "ロック中（書き込み1人）")
                  : tr("Available", "利用可能")}
              </Badge>
              <span class="sr-only">
                {d().label} · {tr("Waiting Sofa", "待機ソファ")}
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
              title={`${p.summariesById[id]?.title ?? ""} · ${formatSpaceStateLabel(a().state.state, p.locale)}`}
              aria-label={`${formatSpaceSlotLabel(a().slot, p.locale)} · ${p.summariesById[id]?.title ?? ""} · ${formatSpaceStateLabel(a().state.state, p.locale)}`}
            >
              {formatSpaceSlotLabel(a().slot, p.locale)}
              <Show when={a().state.state !== "idle"}>
                <Badge
                  tone={a().state.tone}
                  style={{
                    padding: "0",
                    border: "0",
                    background: "transparent",
                    "font-size": "var(--text-xs)",
                  }}
                >
                  {a().state.state === "needs_human"
                    ? "!"
                    : a().state.state === "waiting_lock"
                      ? "Ⅱ"
                      : "●"}
                </Badge>
              </Show>
            </Button>
          </Show>
        )}
      </ById>
      <ById each={layout()?.rooms}>
        {(id, r) => (
          <Button
            ref={label(`room:${id}`)}
            class="absolute gap-2"
            style={{ left: "0", top: "0" }}
            data-space-project-id={id}
            data-space-beacon={String(r().beacon)}
            aria-pressed={p.focusedProjectId === id}
            onClick={() => onSelectRoom(id)}
          >
            <strong class="truncate" style={{ "max-width": "12rem" }}>
              {r().name}
            </strong>
            <Show when={r().beacon}>
              <Badge tone="privileged">● {tr("Attention", "要対応")}</Badge>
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
          {tr("Using bundled avatars.", "同梱アバターで代替しています。")}{" "}
          <Show when={fallbacks().has("load")}>
            {tr("A custom VRM could not be loaded.", "一部のカスタム VRM を読み込めませんでした。")}
          </Show>{" "}
          <Show when={fallbacks().has("budget")}>
            {tr(
              "A custom VRM exceeded the GPU memory budget.",
              "一部のカスタム VRM が GPU メモリの上限を超えました。",
            )}
          </Show>
        </Notice>
      </Show>
      <Show
        when={p.floor.rooms.length}
        fallback={
          <div class="absolute inset-0 grid place-items-center">
            <Card>{tr("No active projects.", "アクティブなプロジェクトはありません。")}</Card>
          </div>
        }
      >
        <div
          class="absolute flex flex-wrap items-center justify-center gap-2 p-2"
          style={{ inset: "auto 0 0" }}
        >
          <Select
            aria-label={tr("Go to room or agent", "部屋・担当者を選択")}
            style={{ "max-width": "16rem" }}
            value=""
            onChange={(e) => {
              const value = e.currentTarget.value;
              e.currentTarget.value = "";
              if (value.startsWith("r:")) onSelectRoom(value.slice(2));
              else if (value) select(value.slice(2));
            }}
          >
            <option value="">{tr("Room or agent…", "部屋・担当者を選択…")}</option>
            <ById each={layout()?.rooms}>
              {(roomId, r) => (
                <optgroup label={r().name}>
                  <option value={`r:${roomId}`}>{r().name}</option>
                  <ById each={layout()?.people.filter((a) => a.threadId && a.projectId === roomId)}>
                    {(id, a) => (
                      <option value={`a:${id}`}>
                        {formatSpaceSlotLabel(a().slot, p.locale)} · {p.summariesById[id]?.title} ·{" "}
                        {formatSpaceStateLabel(a().state.state, p.locale)}
                      </option>
                    )}
                  </ById>
                </optgroup>
              )}
            </ById>
          </Select>
          <Button aria-label={tr("Zoom out", "縮小")} onClick={() => stage()?.zoom(0.8)}>
            −
          </Button>
          <Button onClick={() => stage()?.focus()}>{tr("Recenter", "中央に戻す")}</Button>
          <Button aria-label={tr("Zoom in", "拡大")} onClick={() => stage()?.zoom(1.25)}>
            ＋
          </Button>
          <Show when={!!p.focusedProjectId && p.onRequestNewWorker}>
            {(add) => (
              <Button onClick={() => p.focusedProjectId && add()(p.focusedProjectId)}>
                + Worker
              </Button>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
