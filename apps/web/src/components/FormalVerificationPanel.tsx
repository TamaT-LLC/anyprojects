import type {
  FormalVerificationCatalog,
  ProjectRepository,
  VerificationItem,
} from "@anyprojects/contracts";
import {
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { decodeLabel, parseDiagram } from "../mermaid-diagram.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import "./formal-verification.css";

export type VerificationRequest = WorkspaceWsClient["requestVerification"];
const layers = { tla: "TLA+", lean: "Lean 4", ui: "UI & Feature Map", boundaries: "Boundaries" };
const keys = Object.keys(layers) as (keyof typeof layers)[];
function views(item: VerificationItem | undefined, lemma: boolean) {
  const chart = lemma
    ? item?.lemmasChartPath
    : (item?.chartPath ?? item?.proofChartPath ?? item?.lemmasChartPath);
  return new Map<string, string>(
    [
      ["Diagram", chart],
      ["Report", item?.reportPath],
      ["Source", item?.specPath ?? item?.sourcePath],
      ["Config", item?.cfgPath],
      ["Raw .mmd", chart],
    ].flatMap(([label, path]) => (label && path ? [[label, path] as const] : [])),
  );
}

export function FormalVerificationPanel(props: {
  request: VerificationRequest | undefined;
  connected: boolean;
  repositories: readonly ProjectRepository[];
  workers: readonly { threadId: string; repoId: string; title: string }[];
  onDetected: (() => void) | undefined;
}) {
  const [repo, setRepo] = createSignal("");
  const [worker, setWorker] = createSignal("");
  const [layer, setLayer] = createSignal<keyof typeof layers>("tla");
  const [model, setModel] = createSignal("");
  const [mode, setMode] = createSignal("");
  const [lemma, setLemma] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const repoId = createMemo(
    () => props.repositories.find((r) => r.id === repo())?.id ?? props.repositories[0]?.id,
  );
  const workers = () => props.workers.filter((w) => w.repoId === repoId());
  const threadId = createMemo(() => workers().find((w) => w.threadId === worker())?.threadId);
  const target = createMemo(() => {
    const id = repoId(),
      tid = threadId();
    return props.connected && id ? { repoId: id, ...(tid && { threadId: tid }) } : false;
  });
  const [catalog, { refetch }] = createResource(target, async (t) => {
    const reply = await props.request?.(t);
    if (reply?.t !== "verificationCatalog") return null;
    return reply.catalog;
  });
  const current = createMemo(() => (!target() || catalog.loading ? undefined : catalog()));
  const active = () =>
    current()?.[layer()].length ? layer() : (keys.find((k) => current()?.[k].length) ?? "tla");
  const items = () => current()?.[active()] ?? [];
  const item = createMemo(() => items().find((m) => m.id === model()) ?? items()[0]);
  const tabs = createMemo(() => views(item(), lemma() && !!item()?.lemmasChartPath));
  const view = () => (tabs().has(mode()) ? mode() : (tabs().keys().next().value ?? ""));
  const [content] = createResource(
    () => {
      const path = tabs().get(view()),
        t = target();
      return path && t ? { path, t } : false;
    },
    async ({ path, t }) => {
      const reply = await props.request?.(t, path);
      return reply?.t === "verificationArtifact" && reply.path === path ? reply.content : null;
    },
  );
  function select(id: string) {
    setModel(id);
    setMode("");
    setLemma(false);
  }
  function body(cat: FormalVerificationCatalog) {
    if (cat.hasHarness) props.onDetected?.();
    return (
      <Show
        when={cat.hasHarness}
        fallback={
          <p>
            No verification harness configured. Add verification/ or boundary rules to this
            repository.
          </p>
        }
      >
        <div class="fv-row">
          <For each={keys}>
            {(k) => (
              <button
                type="button"
                disabled={!cat[k].length}
                aria-pressed={active() === k}
                onClick={() => {
                  setLayer(k);
                  select("");
                }}
              >
                {layers[k]} ({cat[k].length})
              </button>
            )}
          </For>
        </div>
        <div class="fv-layout">
          <div class="fv-models">
            <For each={items()}>
              {(m) => (
                <button type="button" aria-pressed={item() === m} onClick={() => select(m.id)}>
                  {decodeLabel(m.title)}
                </button>
              )}
            </For>
          </div>
          <div class="fv-detail">
            <select
              class="fv-list"
              aria-label="Verification model"
              value={item()?.id}
              onChange={(e) => select(e.currentTarget.value)}
            >
              <For each={items()}>
                {(m) => (
                  <option value={m.id} selected={item() === m}>
                    {decodeLabel(m.title)}
                  </option>
                )}
              </For>
            </select>
            <Show when={item()}>
              {(m) => (
                <>
                  <div class="fv-row fv-info">
                    <Show when={m().states !== undefined}>
                      {m().states} states · {m().steps} steps
                    </Show>
                    <Show when={m().ruleCount !== undefined}>{m().ruleCount} rules</Show>
                    <Show when={m().clean !== undefined}>
                      <span title={m().axioms?.join(", ")}>
                        {m().clean ? "Clean · Standard axioms" : "Review proof"} · {m().lemmaCount}{" "}
                        lemmas · {m().proofBlockCount} blocks
                      </span>
                    </Show>
                    <Show when={m().proofChartPath && m().lemmasChartPath}>
                      <For each={["Proof Tree", "Lemma Graph"]}>
                        {(name, i) => (
                          <button
                            type="button"
                            aria-pressed={lemma() === !!i()}
                            onClick={() => {
                              setLemma(!!i());
                              setMode("Diagram");
                            }}
                          >
                            {name}
                          </button>
                        )}
                      </For>
                    </Show>
                  </div>
                  <div class="fv-row">
                    <For each={[...tabs().keys()]}>
                      {(name) => (
                        <button
                          type="button"
                          aria-pressed={view() === name}
                          onClick={() => setMode(name)}
                        >
                          {name}
                        </button>
                      )}
                    </For>
                  </div>
                  <Show when={!content.loading} fallback={<p>Loading…</p>}>
                    <Show
                      when={content() != null}
                      fallback={<p>File unavailable or over 512 KiB.</p>}
                    >
                      <Show
                        when={view() === "Diagram"}
                        fallback={
                          <div class="fv-document">
                            <Show when={view() === "Report"} fallback={<pre>{content()}</pre>}>
                              <MarkdownRenderer text={content() ?? ""} />
                            </Show>
                          </div>
                        }
                      >
                        <Diagram
                          text={content() ?? ""}
                          expand={expanded() ? undefined : () => setExpanded(true)}
                        />
                      </Show>
                    </Show>
                  </Show>
                  <Show when={m().invariants?.length || m().properties?.length}>
                    <h4>{m().invariants ? "Rules that hold" : "UI properties"}</h4>
                    <div class="fv-row fv-tags">
                      <For each={m().invariants ?? m().properties}>
                        {(label) => <span>{label}</span>}
                      </For>
                    </div>
                  </Show>
                </>
              )}
            </Show>
          </div>
        </div>
      </Show>
    );
  }
  function panel() {
    return (
      <section aria-label="Formal verification" class="fv">
        <div class="fv-row">
          <Show when={props.repositories.length > 1}>
            <select
              aria-label="Repository"
              value={repoId()}
              onChange={(e) => {
                setRepo(e.currentTarget.value);
                setWorker("");
              }}
            >
              <For each={props.repositories}>
                {(r) => <option value={r.id}>{r.rootPath}</option>}
              </For>
            </select>
          </Show>
          <select
            aria-label="Verification source"
            value={threadId() ?? ""}
            onChange={(e) => setWorker(e.currentTarget.value)}
          >
            <option value="">Repository (main)</option>
            <For each={workers()}>
              {(w) => (
                <option value={w.threadId} selected={threadId() === w.threadId}>
                  Worker: {w.title}
                </option>
              )}
            </For>
          </select>
          <button
            type="button"
            disabled={!target() || catalog.loading}
            onClick={() => void refetch()}
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={(e) => {
              if (expanded()) e.currentTarget.closest("dialog")?.close();
              else setExpanded(true);
            }}
          >
            {expanded() ? "Close" : "Expand"}
          </button>
        </div>
        <Show
          when={current()}
          keyed
          fallback={
            <p>
              {catalog.loading
                ? "Loading…"
                : !repoId()
                  ? "No repository connected."
                  : "Verification unavailable."}
            </p>
          }
        >
          {body}
        </Show>
      </section>
    );
  }
  function Expanded() {
    let dialog!: HTMLDialogElement;
    onMount(() => dialog.showModal());
    return (
      <dialog
        ref={dialog}
        class="fv-dialog"
        aria-label="Formal verification viewer"
        onClose={() => setExpanded(false)}
      >
        {panel()}
      </dialog>
    );
  }
  return (
    <Show when={expanded()} fallback={panel()}>
      <Expanded />
    </Show>
  );
}

function Diagram(props: { text: string; expand: (() => void) | undefined }) {
  const graph = createMemo(() => parseDiagram(props.text));
  const marker = createUniqueId();
  const [scale, setScale] = createSignal(0);
  const [selected, setSelected] = createSignal("");
  const [hover, setHover] = createSignal("");
  const focus = () => hover() || selected();
  const label = (id: string) => graph().nodes.find((n) => n.id === id)?.label ?? id;
  let canvas!: HTMLDivElement;
  let drag: { x: number; y: number } | undefined;
  onMount(() => {
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
    };
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    onCleanup(() => canvas.removeEventListener("wheel", handleWheel));
  });
  function zoom(factor: number) {
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    const base =
      scale() || Math.min(canvas.clientWidth / graph().width, canvas.clientHeight / graph().height);
    const next = Math.max(0.001, Math.min(6, base * factor));
    const x = ((canvas.scrollLeft + canvas.clientWidth / 2) * next) / base;
    const y = ((canvas.scrollTop + canvas.clientHeight / 2) * next) / base;
    setScale(next);
    canvas.scrollTo(x - canvas.clientWidth / 2, y - canvas.clientHeight / 2);
  }
  return (
    <>
      <div class="fv-row">
        <For each={graph().legend}>
          {(n) => <span style={{ color: n.color }}>● {n.label}</span>}
        </For>
        <button type="button" aria-label="Zoom out" onClick={() => zoom(0.75)}>
          −
        </button>
        <button type="button" onClick={() => setScale(0)}>
          Fit
        </button>
        <button type="button" aria-label="Zoom in" onClick={() => zoom(1.4)}>
          +
        </button>
        <Show when={props.expand}>
          <button type="button" onClick={() => props.expand?.()}>
            Expand diagram
          </button>
        </Show>
      </div>
      <div
        class="fv-canvas"
        role="tree"
        aria-label="Diagram nodes"
        ref={canvas}
        onPointerDown={(e) => {
          if (
            e.pointerType !== "mouse" ||
            e.button !== 0 ||
            (e.target as Element).closest("[role=treeitem]")
          )
            return;
          canvas.setPointerCapture(e.pointerId);
          drag = { x: e.clientX + canvas.scrollLeft, y: e.clientY + canvas.scrollTop };
        }}
        onPointerMove={(e) => {
          if (drag) canvas.scrollTo(drag.x - e.clientX, drag.y - e.clientY);
        }}
        onLostPointerCapture={() => {
          drag = undefined;
        }}
      >
        <svg
          aria-label={graph().title || "Verification diagram"}
          viewBox={`0 0 ${graph().width} ${graph().height}`}
          width={scale() ? graph().width * scale() : "100%"}
          height={scale() ? graph().height * scale() : "100%"}
          text-anchor="middle"
        >
          <defs>
            <marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
              <path d="M0 0L6 3L0 6Z" fill="#94b7dd" />
            </marker>
          </defs>
          <For each={graph().edges}>
            {(e) => {
              const lit = () => focus() === e.from || focus() === e.to;
              return (
                <g opacity={focus() && !lit() ? 0.1 : 1}>
                  <title>{e.label}</title>
                  <path
                    fill="none"
                    d={e.d}
                    stroke={lit() ? "#6edbff" : "#728ba8"}
                    stroke-width={lit() || e.style === "==>" ? 3 : 1.5}
                    stroke-dasharray={e.style === "-.->" ? "6 5" : undefined}
                    marker-end={`url(#${marker})`}
                  />
                  <Show when={e.label && (lit() || graph().edges.length < 22)}>
                    <text
                      x={e.x}
                      y={e.y}
                      font-size="12"
                      fill="#e0ebfc"
                      stroke="#101722"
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
                  fill="#192738"
                >
                  <Show
                    when={n.shape === "{{"}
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
                    <polygon
                      points={`${-n.w / 2},0 ${-n.w / 2 + 14},${-n.h / 2} ${n.w / 2 - 14},${-n.h / 2} ${n.w / 2},0 ${n.w / 2 - 14},${n.h / 2} ${-n.w / 2 + 14},${n.h / 2}`}
                    />
                  </Show>
                  <For each={n.lines}>
                    {(line, i) => (
                      <text
                        y={(i() - (n.lines.length - 1) / 2) * 19 + 5}
                        stroke="none"
                        fill={i() === 0 ? n.color : "#e4edf9"}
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
      <select
        aria-label="Inspect transitions"
        value={selected()}
        onChange={(e) => setSelected(e.currentTarget.value)}
      >
        <option value="">Inspect transitions…</option>
        <For each={graph().nodes}>{(n) => <option value={n.id}>{n.label}</option>}</For>
      </select>
      <Show when={selected()}>
        <ul>
          <For each={graph().edges.filter((e) => e.from === selected() || e.to === selected())}>
            {(e) => (
              <li>
                {label(e.from)} → {label(e.to)} <strong>{e.label}</strong>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </>
  );
}
