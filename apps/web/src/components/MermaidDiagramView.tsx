import { createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { parseDiagram } from "../mermaid-diagram.js";
import { Button, CodeWell, Notice } from "./ui/index.js";

export function MermaidDiagramView(props: {
  readonly text: string;
  readonly compact?: boolean | undefined;
}) {
  const graph = createMemo(() => parseDiagram(props.text));
  const hasNodes = createMemo(() => graph().nodes.length > 0);
  const [viewMode, setViewMode] = createSignal<"diagram" | "source">("diagram");
  const [scale, setScale] = createSignal(0);
  const [selected, setSelected] = createSignal("");
  const [hover, setHover] = createSignal("");
  const marker = createUniqueId();
  const focus = () => hover() || selected();
  let canvas: HTMLDivElement | undefined;
  let drag: { x: number; y: number } | undefined;

  function zoom(factor: number) {
    if (!canvas?.clientWidth || !canvas.clientHeight) return;
    const g = graph();
    const base = scale() || Math.min(canvas.clientWidth / g.width, canvas.clientHeight / g.height);
    const next = Math.max(0.05, Math.min(6, base * factor));
    const x =
      ((canvas.scrollLeft + Math.min(g.width * base, canvas.clientWidth) / 2) * next) / base;
    const y =
      ((canvas.scrollTop + Math.min(g.height * base, canvas.clientHeight) / 2) * next) / base;
    setScale(next);
    canvas.scrollTo(x - canvas.clientWidth / 2, y - canvas.clientHeight / 2);
  }

  onMount(() => {
    const el = canvas;
    if (!el || typeof el.addEventListener !== "function") return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    onCleanup(() => el.removeEventListener("wheel", handleWheel));
  });

  return (
    <div
      class={
        props.compact
          ? "relative flex max-h-96 min-h-56 flex-1 flex-col overflow-hidden border-t ap-line-subtle ap-fill-panel"
          : "relative flex min-h-0 flex-1 flex-col overflow-hidden ap-fill-panel"
      }
      data-preview-diagram="true"
    >
      <Show
        when={hasNodes()}
        fallback={
          <div class="ap-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto p-3 ap-fill-panel">
            <Notice tone="info">
              {tr("Showing raw Mermaid source (diagram type is not rendered graphically).")}
            </Notice>
            <CodeWell>{props.text}</CodeWell>
          </div>
        }
      >
        <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-2.5 py-1.5 ap-line-subtle ap-fill-raised">
          <Show when={viewMode() === "diagram"}>
            <div class="flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                aria-label={tr("Zoom out")}
                onClick={() => zoom(0.75)}
              >
                −
              </Button>
              <Button
                type="button"
                size="sm"
                aria-pressed={scale() === 0}
                onClick={() => setScale(0)}
              >
                {tr("Fit")}
              </Button>
              <Button type="button" size="sm" aria-label={tr("Zoom in")} onClick={() => zoom(1.4)}>
                +
              </Button>
              <Button
                type="button"
                size="sm"
                aria-pressed={scale() === 1}
                onClick={() => setScale(1)}
              >
                100%
              </Button>
            </div>
          </Show>
          <Show when={!props.compact}>
            <div class="ml-auto flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                aria-pressed={viewMode() === "diagram"}
                onClick={() => setViewMode("diagram")}
              >
                {tr("Diagram")}
              </Button>
              <Button
                type="button"
                size="sm"
                aria-pressed={viewMode() === "source"}
                onClick={() => setViewMode("source")}
              >
                {tr("Source")}
              </Button>
            </div>
          </Show>
        </div>
        <Show when={!graph().complete && viewMode() === "diagram"}>
          <div class="px-3 pt-2">
            <Notice tone="caution">
              {tr(
                "Some Mermaid statements are unsupported in this view. Switch to Source to inspect the full diagram.",
              )}
            </Notice>
          </div>
        </Show>
        <Show
          when={viewMode() === "diagram"}
          fallback={
            <div class="ap-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto p-3 ap-fill-panel">
              <CodeWell>{props.text}</CodeWell>
            </div>
          }
        >
          <div
            class="ap-scroll min-h-0 flex-1 cursor-grab overflow-auto p-3 active:cursor-grabbing ap-fill-well"
            role="tree"
            aria-label={graph().title || tr("Diagram")}
            ref={(el) => {
              canvas = el;
            }}
            onPointerDown={(e) => {
              if (
                !canvas ||
                e.pointerType !== "mouse" ||
                e.button !== 0 ||
                (e.target as Element).closest("[role=treeitem]")
              )
                return;
              canvas.setPointerCapture(e.pointerId);
              drag = { x: e.clientX + canvas.scrollLeft, y: e.clientY + canvas.scrollTop };
            }}
            onPointerMove={(e) => {
              if (drag && canvas) canvas.scrollTo(drag.x - e.clientX, drag.y - e.clientY);
            }}
            onLostPointerCapture={() => {
              drag = undefined;
            }}
          >
            <svg
              class="mx-auto block"
              aria-label={graph().title || tr("Diagram")}
              viewBox={`0 0 ${graph().width} ${graph().height}`}
              width={scale() ? graph().width * scale() : "100%"}
              height={scale() ? graph().height * scale() : "100%"}
              text-anchor="middle"
            >
              <defs>
                <marker
                  id={marker}
                  markerWidth="7"
                  markerHeight="7"
                  refX="6"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0 0L6 3L0 6Z" fill="var(--fg-muted)" />
                </marker>
              </defs>
              <For each={graph().edges}>
                {(e) => {
                  const lit = () => focus() === e.from || focus() === e.to;
                  const undirected = e.style === "---" || e.style === "===" || e.style === "-.-";
                  const thick = e.style === "==>" || e.style === "===";
                  const dashed = e.style === "-.->" || e.style === "-.-";
                  return (
                    <g opacity={focus() && !lit() ? 0.15 : 1}>
                      <title>{e.label}</title>
                      <path
                        fill="none"
                        d={e.d}
                        stroke={lit() ? "var(--accent-fg)" : "var(--fg-subtle)"}
                        stroke-width={lit() || thick ? 3 : 1.5}
                        stroke-dasharray={dashed ? "6 5" : undefined}
                        marker-end={undirected ? undefined : `url(#${marker})`}
                      />
                      <Show when={e.label && (lit() || graph().edges.length < 22)}>
                        <text
                          x={e.x}
                          y={e.y}
                          font-size="12"
                          fill="var(--fg-default)"
                          stroke="var(--bg-well)"
                          stroke-width="4"
                          paint-order="stroke"
                        >
                          {e.label}
                        </text>
                      </Show>
                    </g>
                  );
                }}
              </For>
              <For each={graph().nodes}>
                {(n) => {
                  const toggle = () => setSelected(selected() === n.id ? "" : n.id);
                  return (
                    <g
                      role="treeitem"
                      aria-level={n.rank + 1}
                      tabindex="0"
                      aria-label={n.label}
                      aria-selected={selected() === n.id}
                      transform={`translate(${n.x},${n.y})`}
                      onClick={toggle}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggle();
                        }
                      }}
                      onFocus={() => setHover(n.id)}
                      onBlur={() => setHover("")}
                      onMouseEnter={() => setHover(n.id)}
                      onMouseLeave={() => setHover("")}
                      stroke={n.color}
                      stroke-width={focus() === n.id ? 4 : 1.5}
                      fill="var(--bg-raised)"
                    >
                      <Show
                        when={n.shape === "{{" || n.shape === "{"}
                        fallback={
                          <rect
                            x={-n.w / 2}
                            y={-n.h / 2}
                            width={n.w}
                            height={n.h}
                            rx={n.shape === "[" ? 3 : n.shape === "(" ? 12 : n.h / 2}
                          />
                        }
                      >
                        <Show
                          when={n.shape === "{"}
                          fallback={
                            <polygon
                              points={`${-n.w / 2},0 ${-n.w / 2 + 14},${-n.h / 2} ${n.w / 2 - 14},${-n.h / 2} ${n.w / 2},0 ${n.w / 2 - 14},${n.h / 2} ${-n.w / 2 + 14},${n.h / 2}`}
                            />
                          }
                        >
                          <polygon
                            points={`0,${-n.h / 2} ${n.w / 2},0 0,${n.h / 2} ${-n.w / 2},0`}
                          />
                        </Show>
                      </Show>
                      <For each={n.lines}>
                        {(line, i) => (
                          <text
                            y={(i() - (n.lines.length - 1) / 2) * 19 + 5}
                            stroke="none"
                            fill={i() === 0 ? n.color : "var(--fg-default)"}
                            font-size="14"
                          >
                            {line}
                          </text>
                        )}
                      </For>
                    </g>
                  );
                }}
              </For>
            </svg>
          </div>
        </Show>
      </Show>
    </div>
  );
}
