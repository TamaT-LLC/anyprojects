import { type ProjectThreadSummary, SPACE_TRANSITION_DURATION_MS } from "@anyprojects/contracts";
import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { locale } from "../../i18n/index.js";
import type { SpaceController } from "../../space/controller.js";
import { Space2DFloor } from "./Space2DFloor.js";

export function SpaceStage(props: {
  space: SpaceController;
  summaries: Record<string, ProjectThreadSummary>;
  onOpenDrawer: () => void;
}) {
  const { space } = props;
  let stage: HTMLDivElement | undefined;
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
    if (focus && stage) {
      Array.from(stage.querySelectorAll<HTMLElement>("[data-space-project-id]"))
        .find((el) => el.dataset.spaceProjectId === focus)
        ?.scrollIntoView({ block: "start" });
    }
    onCleanup(() => {
      document.removeEventListener("visibilitychange", visibilityChanged);
    });
  });
  return (
    <div
      ref={stage}
      class="ap-scroll min-h-0 flex-1 overflow-auto"
      data-space-motion={space.motion()}
    >
      <Space2DFloor
        floor={space.floor()}
        live={visible() && space.motion() === "live"}
        summariesById={props.summaries}
        locale={locale()}
        focusedProjectId={space.targetProjectId()}
        selectedThreadId={space.selectedThreadId()}
        recentCompletedUntilByThreadId={until()}
        nowMs={performance.now()}
        onSelectRoom={(id) => space.select(id, null)}
        onSelectAgent={(id, tid) => {
          space.select(id, tid);
          props.onOpenDrawer();
        }}
      />
    </div>
  );
}
