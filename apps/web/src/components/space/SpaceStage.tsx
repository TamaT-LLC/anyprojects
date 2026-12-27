import { type ProjectThreadSummary, SPACE_TRANSITION_DURATION_MS } from "@anyprojects/contracts";
import { createEffect, createSignal, lazy, onCleanup, onMount, Show } from "solid-js";
import { locale, t as tr } from "../../i18n/index.js";
import type { SpaceController } from "../../space/controller.js";
import { LazyPanelBoundary } from "../LazyBoundary.js";
import { Button, Notice } from "../ui/index.js";
import { Space2DFloor, type Space2DFloorProps } from "./Space2DFloor.js";
import { Space3DStage } from "./Space3DStage.js";

const SpaceAvatarSettingsDialog = lazy(async () => ({
  default: (await import("./SpaceAvatarSettingsDialog.js")).SpaceAvatarSettingsDialog,
}));

export function SpaceStage(props: {
  space: SpaceController;
  summaries: Record<string, ProjectThreadSummary>;
  drawerOpen?: () => boolean;
  onOpenDrawer: () => void;
}) {
  const { space } = props;
  // ローカルの Space に入った時点で先読みし、失敗は開いたときに境界で表示する。
  createEffect(() => {
    if (space.avatarTarget()) void SpaceAvatarSettingsDialog.preload().catch(() => undefined);
  });
  let stage: HTMLFieldSetElement | undefined;
  let previous = new Map<string, string>();
  const [until, setUntil] = createSignal<Record<string, number>>({});
  const [visible, setVisible] = createSignal(typeof document === "undefined" || !document.hidden);
  createEffect(() => {
    const next = new Map(Object.values(props.summaries).map((t) => [t.id, t.status]));
    const now = performance.now();
    setUntil((current) => {
      const updated: Record<string, number> = {};
      for (const [id, status] of next) {
        if (status !== "completed") continue;
        const end =
          previous.has(id) && previous.get(id) !== "completed"
            ? now + SPACE_TRANSITION_DURATION_MS
            : current[id];
        if (end && end > now) updated[id] = end;
      }
      return updated;
    });
    previous = next;
  });
  createEffect(() => {
    const deadlines = Object.entries(until());
    if (typeof document === "undefined" || !visible() || !deadlines.length) return;
    let frame: number | undefined;
    const tick = (now: number) => {
      if (document.hidden) return;
      if (deadlines.some(([, end]) => end <= now)) {
        setUntil(Object.fromEntries(deadlines.filter(([, end]) => end > now)));
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
    onCleanup(() => {
      if (frame !== undefined) cancelAnimationFrame(frame);
    });
  });
  onMount(() => {
    if (typeof document === "undefined") return;
    const visibilityChanged = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibilityChanged);
    const focus = space.targetProjectId();
    if (stage && space.restoredView() && space.effectiveRenderer() === "2d")
      stage.scrollTop = space.restoredView()?.scrollTop2d ?? 0;
    else if (focus && stage) {
      Array.from(stage.querySelectorAll<HTMLElement>("[data-space-project-id]"))
        .find((el) => el.dataset.spaceProjectId === focus)
        ?.scrollIntoView({ block: "start" });
    }
    onCleanup(() => {
      document.removeEventListener("visibilitychange", visibilityChanged);
    });
  });
  createEffect(() => {
    if (space.effectiveRenderer() !== "2d") return;
    const target = space.jump();
    if (typeof document === "undefined" || !target || !stage) return;
    const el = Array.from(stage.querySelectorAll<HTMLElement>("[data-space-thread-id]")).find(
      (e) => e.dataset.spaceThreadId === target.threadId,
    );
    el?.scrollIntoView({ block: "center" });
    el?.focus({ preventScroll: true });
  });
  const shared: Space2DFloorProps = {
    get readyArenas() {
      return space.readyArenas();
    },
    get floor() {
      return space.floor();
    },
    get live() {
      return visible() && space.motion() === "live";
    },
    get summariesById() {
      return props.summaries;
    },
    get locale() {
      return locale();
    },
    get focusedProjectId() {
      return space.targetProjectId();
    },
    get selectedThreadId() {
      return space.selectedThreadId();
    },
    get recentCompletedUntilByThreadId() {
      return until();
    },
    get nowMs() {
      return performance.now();
    },
    onSelectBooth: (pid, aid) => {
      space.select(pid, null, aid);
      props.onOpenDrawer();
    },
    onSelectRoom: (id) => {
      space.select(id, null);
      props.onOpenDrawer();
    },
    onSelectAgent: (id, tid) => {
      space.select(id, tid);
      props.onOpenDrawer();
    },
  };
  return (
    <fieldset
      ref={stage}
      aria-label={tr("Space")}
      onScroll={(e) => {
        if (space.effectiveRenderer() === "2d") space.saveScroll(e.currentTarget.scrollTop);
      }}
      onKeyDown={(e) => {
        if (
          space.effectiveRenderer() !== "2d" ||
          e.repeat ||
          e.isComposing ||
          e.metaKey ||
          e.ctrlKey ||
          e.altKey ||
          e.key.toLowerCase() !== "n" ||
          e.target.closest("input,textarea,select,[contenteditable],dialog[open],#ap-right")
        )
          return;
        e.preventDefault();
        space.nextAttention(e.shiftKey ? -1 : 1);
      }}
      class="ap-scroll m-0 border-0 p-0 min-h-0 min-w-0 flex-1 overflow-auto"
      data-space-motion={space.motion()}
      data-space-renderer={space.effectiveRenderer()}
    >
      <Show when={space.showFallback()}>
        <Notice
          class="flex flex-wrap items-center justify-between gap-2"
          data-space-webgl-notice="true"
        >
          {tr("WebGL is unavailable. Select 3D to retry.")}
          <Button size="sm" onClick={space.dismissFallback}>
            {tr("Dismiss")}
          </Button>
        </Notice>
      </Show>
      <Show when={space.effectiveRenderer() === "3d"} fallback={<Space2DFloor {...shared} />}>
        <Space3DStage
          {...shared}
          selectedArenaId={space.selectedArenaId()}
          bindStageView={space.bindStageView}
          takeStageView={space.takeStageView}
          jumpTarget={space.jump}
          drawerOpen={() => !!props.drawerOpen?.()}
          onAttention={(step) => space.nextAttention(step)}
          hostId={space.currentHostId() ?? ""}
          avatarTarget={space.avatarTarget()}
          avatarState={space.avatarState()}
          visible={visible()}
          motionMode={space.motion()}
          onWebGlFallback={space.onWebGlFallback}
        />
      </Show>
      <Show when={space.avatarsOpen()}>
        <LazyPanelBoundary
          modal
          label={tr("Loading…")}
          onDismiss={() => space.setAvatarsOpen(false)}
        >
          <SpaceAvatarSettingsDialog
            modelSuggestions={[
              ...new Set(
                Object.values(props.summaries)
                  .map((t) => t.executionModel?.trim() ?? "")
                  .filter(Boolean),
              ),
            ].sort()}
            open
            onClose={() => space.setAvatarsOpen(false)}
            locale={locale()}
            authContext={space.authContext()}
            avatarTarget={
              space.avatarsOpen() && !space.avatarsLoading() ? space.avatarTarget() : null
            }
            onStateChange={space.updateAvatars}
          />
        </LazyPanelBoundary>
      </Show>
    </fieldset>
  );
}
