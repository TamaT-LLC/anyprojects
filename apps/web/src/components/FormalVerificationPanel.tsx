import type {
  FormalVerificationCatalog,
  ProjectRepository,
  VerificationItem,
} from "@anyprojects/contracts";
import { Maximize2, RefreshCw, X } from "lucide";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { locale, t as tr } from "../i18n/index.js";
import { decodeLabel, parseDiagram } from "../mermaid-diagram.js";
import { buildUiMap, japaneseReport, localizedTitle, mapIndex } from "../ui-map.js";
import type { StartVerificationOnboarding, VerificationLayer } from "../verification-onboarding.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { Icon } from "./Icon.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { UiMap } from "./UiMap.js";
import { Badge, Button, Card, CodeWell, Notice, Select } from "./ui/index.js";
import "./formal-verification.css";

export type VerificationRequest = WorkspaceWsClient["requestVerification"];
const layers = {
  tla: "TLA+",
  lean: "Lean 4",
  get ui() {
    return tr("UI & Feature Map");
  },
  get boundaries() {
    return tr("Boundaries");
  },
};
const keys = Object.keys(layers) as VerificationLayer[];
const guidance = {
  boundaries: () => ({
    title: tr("Catch unwanted dependencies"),
    body: tr(
      "Flag imports that cross module boundaries or create cycles. Useful when parts of an app should stay independent. Skip this for a single script.",
    ),
    effort: tr("Low effort · Start with one import rule."),
  }),
  tla: () => ({
    title: tr("Catch failures caused by timing"),
    body: tr(
      "Explore how retries and overlapping tasks can cause duplicate work or a deadlock. Skip this if operations always run in order.",
    ),
    effort: tr("Moderate effort · Model one workflow and the order of its steps."),
  }),
  lean: () => ({
    title: tr("Prove a rule holds for every input"),
    body: tr(
      "Prove that a calculation or conversion always preserves a critical rule, even at the limits. Skip this if there’s no such rule to prove.",
    ),
    effort: tr("Higher effort · Define the assumptions and write a proof."),
  }),
  ui: () => ({
    title: tr("Find broken paths through the app"),
    body: tr(
      "Try different sequences of clicks to find missing controls or screens that get stuck. Skip this if there’s no web interface.",
    ),
    effort: tr("Moderate effort · Set up a test site and map one user journey."),
  }),
};

function views(item: VerificationItem | undefined, lemma: boolean) {
  const chart = lemma
    ? item?.lemmasChartPath
    : (item?.chartPath ?? item?.proofChartPath ?? item?.lemmasChartPath);
  return new Map<string, string>(
    [
      ["Diagram", chart],
      ["Report", locale() === "ja" ? (item?.reportJaPath ?? item?.reportPath) : item?.reportPath],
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
  onStartOnboarding?: StartVerificationOnboarding | undefined;
  onboardingDisabledReason?: string | undefined;
  onOpenSettings?: (() => void) | undefined;
  onDetected: (() => void) | undefined;
}) {
  const [repo, setRepo] = createSignal("");
  const [worker, setWorker] = createSignal("");
  const [layer, setLayer] = createSignal<VerificationLayer>();
  const [screen, setScreen] = createSignal("");
  const [documents, setDocuments] = createSignal(false);
  const [model, setModel] = createSignal("");
  const [mode, setMode] = createSignal("");
  const [lemma, setLemma] = createSignal(false);
  const [wrap, setWrap] = createSignal(true);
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
  const current = createMemo(() => {
    // 読み込み中にリソースを読むと外側の Suspense がダイアログごと置き換える。
    if (!target() || catalog.loading) return undefined;
    const cat = catalog();
    return cat && cat.repoId === repoId() && cat.threadId === threadId() ? cat : undefined;
  });
  createEffect(
    on([repoId, threadId], () => {
      setLayer(undefined);
      setScreen("");
      setDocuments(false);
      select("");
    }),
  );
  const active = () => layer() ?? keys.find((k) => current()?.[k].length) ?? "boundaries";
  const guide = createMemo(() => guidance[active()]());
  const disabledReason = () =>
    props.onboardingDisabledReason ||
    (!props.connected
      ? tr("Wait for the workspace to connect and finish syncing.")
      : !props.onStartOnboarding
        ? tr("No Coordinator is available for this project.")
        : undefined);
  function start(cat: FormalVerificationCatalog, focus?: VerificationLayer) {
    if (disabledReason() || threadId() || cat !== current()) return;
    setExpanded(false);
    props.onStartOnboarding?.({ catalog: cat, layer: focus });
  }
  const items = () => current()?.[active()] ?? [];
  const index = createMemo(() =>
    active() === "ui" ? items().find((i) => i.reportPath === mapIndex) : undefined,
  );
  const item = createMemo(() => items().find((m) => m.id === model()) ?? index() ?? items()[0]);
  const tabs = createMemo(() => views(item(), lemma() && !!item()?.lemmasChartPath));
  const view = () => (tabs().has(mode()) ? mode() : (tabs().keys().next().value ?? ""));
  const [artifact] = createResource(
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
  const content = createMemo(() => (!target() || artifact.loading ? undefined : artifact()));
  const map = createMemo(() =>
    index() === item() && index() && content() ? buildUiMap(content() ?? "", items()) : undefined,
  );
  function select(id: string) {
    setModel(id);
    setMode("");
    setLemma(false);
  }
  function Diagnosis() {
    return (
      <div data-verify-onboarding-callout="" class="fv-callout">
        <button
          type="button"
          class="ap-ui-button"
          data-size="sm"
          data-verify-diagnose-all=""
          disabled={!!disabledReason()}
          onClick={() => {
            const cat = current();
            if (cat) start(cat);
          }}
        >
          {tr("Diagnose & recommend layers")}
        </button>
        <Show when={disabledReason()}>
          {(reason) => (
            <Notice tone="caution" data-verify-onboarding-disabled-reason="">
              {reason()}
            </Notice>
          )}
        </Show>
      </div>
    );
  }
  function body(cat: FormalVerificationCatalog) {
    if (cat.hasHarness) props.onDetected?.();
    return (
      <>
        <Show when={keys.some((k) => !cat[k].length)}>
          <Show
            when={!threadId()}
            fallback={
              <Card class="fv-guide">
                <p>{tr("Switch from this Worker to the repository to request a diagnosis.")}</p>
                <Button size="sm" data-verify-switch-main="" onClick={() => setWorker("")}>
                  {tr("Switch to Repository (main)")}
                </Button>
              </Card>
            }
          >
            <Diagnosis />
          </Show>
        </Show>
        <div class="fv-layers">
          <For each={keys}>
            {(k) => (
              <Button
                size="sm"
                title={layers[k]}
                aria-label={`${layers[k]} (${cat[k].length})`}
                data-verify-layer={k}
                aria-pressed={active() === k}
                onClick={() => {
                  setScreen("");
                  setDocuments(false);
                  setLayer(k);
                  select("");
                }}
              >
                {k === "ui" ? tr("UI Map") : layers[k]} <span>{cat[k].length}</span>
              </Button>
            )}
          </For>
        </div>
        <Show
          when={items().length}
          fallback={
            <Card class="fv-guide" data-verify-guide={active()}>
              <h4>{guide().title}</h4>
              <p>{guide().body}</p>
              <p class="fv-effort">{guide().effort}</p>
              <Show when={!threadId()}>
                <button
                  type="button"
                  class="ap-ui-button"
                  data-size="sm"
                  data-verify-propose-layer={active()}
                  disabled={!!disabledReason()}
                  onClick={() => start(cat, active())}
                >
                  {tr("Check if this layer fits")}
                </button>
              </Show>
            </Card>
          }
        >
          {populated()}
        </Show>
      </>
    );
  }
  function populated() {
    return (
      <>
        <Show when={index()}>
          <div class="fv-row fv-views">
            <Button
              size="sm"
              aria-pressed={!documents()}
              onClick={() => {
                select("");
                setDocuments(false);
              }}
            >
              {tr("Map")}
            </Button>
            <Button size="sm" aria-pressed={documents()} onClick={() => setDocuments(true)}>
              {tr("Documents")}
            </Button>
          </div>
        </Show>
        <Show
          when={index() && !documents()}
          fallback={
            <div class="fv-layout">
              <div class="fv-models">
                <For each={items()}>
                  {(m) => (
                    <Button size="sm" aria-pressed={item() === m} onClick={() => select(m.id)}>
                      {decodeLabel(localizedTitle(m, locale()))}
                    </Button>
                  )}
                </For>
              </div>
              <div class="fv-detail">
                <Select
                  class="fv-list"
                  aria-label={tr("Verification model")}
                  value={item()?.id}
                  onChange={(e) => select(e.currentTarget.value)}
                >
                  <For each={items()}>
                    {(m) => (
                      <option value={m.id} selected={item() === m}>
                        {decodeLabel(localizedTitle(m, locale()))}
                      </option>
                    )}
                  </For>
                </Select>
                <Show when={item()}>
                  {(m) => (
                    <>
                      <div class="fv-row">
                        <Show when={m().states !== undefined}>
                          {tr("{p0} states · {p1} steps", { p0: m().states, p1: m().steps })}
                        </Show>
                        <Show when={m().ruleCount !== undefined}>
                          {tr("{p0} rules", { p0: m().ruleCount })}
                        </Show>
                        <Show when={m().clean !== undefined}>
                          <span title={m().axioms?.join(", ")}>
                            {tr("{result} · {lemmas} lemmas · {blocks} blocks", {
                              result: m().clean
                                ? tr("Clean · Standard axioms")
                                : tr("Review proof"),

                              lemmas: m().lemmaCount,
                              blocks: m().proofBlockCount,
                            })}
                          </span>
                        </Show>
                        <Show when={m().proofChartPath && m().lemmasChartPath}>
                          <For each={[tr("Proof Tree"), tr("Lemma Graph")]}>
                            {(name, i) => (
                              <Button
                                size="sm"
                                aria-pressed={lemma() === !!i()}
                                onClick={() => {
                                  setLemma(!!i());
                                  setMode("Diagram");
                                }}
                              >
                                {name}
                              </Button>
                            )}
                          </For>
                        </Show>
                      </div>
                      <Show when={tabs().size > 1}>
                        <div class="fv-row fv-views">
                          <For each={[...tabs().keys()]}>
                            {(name) => (
                              <Button
                                size="sm"
                                aria-pressed={view() === name}
                                onClick={() => setMode(name)}
                              >
                                {name === "Raw .mmd"
                                  ? tr("Raw")
                                  : name === "Diagram" ||
                                      name === "Report" ||
                                      name === "Source" ||
                                      name === "Config"
                                    ? tr(name)
                                    : name}
                              </Button>
                            )}
                          </For>
                        </div>
                      </Show>
                      <Show when={!artifact.loading} fallback={<p>{tr("Loading…")}</p>}>
                        <Show
                          when={content() != null}
                          fallback={<p>{tr("File unavailable or over 512 KiB.")}</p>}
                        >
                          <Show
                            when={view() === "Diagram"}
                            fallback={
                              <>
                                <Show when={view() !== "Report"}>
                                  <div class="fv-row fv-file">
                                    <span dir="rtl" title={tabs().get(view())}>
                                      <bdi>{tabs().get(view())?.split("/").pop()}</bdi>
                                    </span>
                                    <Button
                                      size="sm"
                                      aria-pressed={wrap()}
                                      onClick={() => setWrap(!wrap())}
                                    >
                                      {tr("Wrap lines")}
                                    </Button>
                                  </div>
                                </Show>

                                <Show
                                  when={view() === "Report"}
                                  fallback={
                                    <CodeWell class={wrap() ? "fv-source fv-wrap" : "fv-source"}>
                                      {content()}
                                    </CodeWell>
                                  }
                                >
                                  <div class="fv-document">
                                    <MarkdownRenderer
                                      text={
                                        locale() === "ja" &&
                                        !m().reportJaPath &&
                                        (active() === "tla" || active() === "lean")
                                          ? japaneseReport(content() ?? "")
                                          : (content() ?? "")
                                      }
                                    />
                                  </div>
                                </Show>
                              </>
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
                        <h4>{m().invariants ? tr("Rules that hold") : tr("UI properties")}</h4>
                        <div class="fv-row">
                          <For each={m().invariants ?? m().properties}>
                            {(label) => (
                              <Badge
                                tone="success"
                                class="max-w-full shrink whitespace-normal wrap-anywhere"
                              >
                                {label}
                              </Badge>
                            )}
                          </For>
                        </div>
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            </div>
          }
        >
          <Show when={!artifact.loading} fallback={<p>{tr("Loading…")}</p>}>
            <Show
              when={map()?.screens.size ? map() : undefined}
              fallback={
                <p>
                  {tr("No screen map in this revision.")}{" "}
                  <Button size="sm" onClick={() => setDocuments(true)}>
                    {tr("Browse documents")}
                  </Button>
                </p>
              }
            >
              {(data) => (
                <UiMap
                  map={data()}
                  selected={
                    Array.from(data().screens.values()).find((s) => s.selector === screen())
                      ?.name ?? ""
                  }
                  choose={(name) => setScreen(data().screens.get(name)?.selector ?? "")}
                  openDocument={(id) => {
                    select(id);
                    setDocuments(true);
                  }}
                />
              )}
            </Show>
          </Show>
        </Show>
      </>
    );
  }
  function panel() {
    return (
      <section aria-label={tr("Formal verification")} class="fv">
        <Show
          when={repoId()}
          fallback={
            <Card class="fv-guide">
              <h4>{tr("Connect a Git repository")}</h4>
              <p>
                {tr(
                  "Verify shows the checks in a connected Git repository and helps you choose new ones. Local folders alone can’t be checked here.",
                )}
              </p>
              <Show when={props.onOpenSettings}>
                {(open) => (
                  <Button
                    size="sm"
                    data-verify-open-settings=""
                    onClick={() => {
                      setExpanded(false);
                      open()();
                    }}
                  >
                    {tr("Open Settings")}
                  </Button>
                )}
              </Show>
            </Card>
          }
        >
          <div class="fv-row fv-tools">
            <Show when={props.repositories.length > 1}>
              <Select
                data-verification-repository=""
                aria-label={tr("Repository")}
                value={repoId()}
                onChange={(e) => {
                  setRepo(e.currentTarget.value);
                  setWorker("");
                }}
              >
                <For each={props.repositories}>
                  {(r) => <option value={r.id}>{r.rootPath}</option>}
                </For>
              </Select>
            </Show>
            <Select
              aria-label={tr("Verification source")}
              value={threadId() ?? ""}
              onChange={(e) => setWorker(e.currentTarget.value)}
            >
              <option value="">{tr("Repository (main)")}</option>
              <For each={workers()}>
                {(w) => (
                  <option value={w.threadId} selected={threadId() === w.threadId}>
                    {tr("Worker: {p0}", { p0: w.title })}
                  </option>
                )}
              </For>
            </Select>
            <Button
              size="sm"
              aria-label={tr("Refresh")}
              title={tr("Refresh")}
              disabled={!target() || catalog.loading}
              onClick={() => void refetch()}
            >
              <Icon name={RefreshCw} size={17} />
            </Button>
            <Button
              size="sm"
              aria-label={expanded() ? tr("Close") : tr("Expand")}
              title={expanded() ? tr("Close") : tr("Expand")}
              onClick={(e) => {
                if (expanded()) e.currentTarget.closest("dialog")?.close();
                else setExpanded(true);
              }}
            >
              <Show when={expanded()} fallback={<Icon name={Maximize2} size={17} />}>
                <Icon name={X} size={18} />
              </Show>
            </Button>
          </div>
          <Show
            when={current()}
            keyed
            fallback={
              <Show
                when={!props.connected}
                fallback={
                  <p>{catalog.loading ? tr("Loading…") : tr("Verification unavailable.")}</p>
                }
              >
                <Show
                  when={!threadId()}
                  fallback={
                    <Notice tone="caution" data-verify-onboarding-disabled-reason="">
                      {disabledReason()}
                    </Notice>
                  }
                >
                  <Diagnosis />
                </Show>
              </Show>
            }
          >
            {body}
          </Show>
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
        aria-label={tr("Formal verification viewer")}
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
  function focusNode(id: string) {
    const node = graph().nodes.find((n) => n.id === id);
    if (!node) return;
    const ratio = Math.max(1, scale());
    setScale(ratio);
    canvas.scrollTo(
      node.x * ratio - canvas.clientWidth / 2,
      node.y * ratio - canvas.clientHeight / 2,
    );
  }
  function zoom(factor: number) {
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    const base =
      scale() || Math.min(canvas.clientWidth / graph().width, canvas.clientHeight / graph().height);
    const next = Math.max(0.001, Math.min(6, base * factor));
    // In Fit mode the SVG may have empty space on either axis.
    const x =
      ((canvas.scrollLeft + Math.min(graph().width * base, canvas.clientWidth) / 2) * next) / base;
    const y =
      ((canvas.scrollTop + Math.min(graph().height * base, canvas.clientHeight) / 2) * next) / base;
    setScale(next);
    canvas.scrollTo(x - canvas.clientWidth / 2, y - canvas.clientHeight / 2);
  }
  return (
    <>
      <div class="fv-row">
        <For each={graph().legend}>
          {(n) => <span style={{ color: n.color }}>● {n.label}</span>}
        </For>
      </div>
      <div class="fv-row fv-zoom">
        <Button size="sm" aria-label={tr("Zoom out")} onClick={() => zoom(0.75)}>
          −
        </Button>
        <Button size="sm" aria-pressed={scale() === 0} onClick={() => setScale(0)}>
          {tr("Fit")}
        </Button>
        <Button size="sm" aria-label={tr("Zoom in")} onClick={() => zoom(1.4)}>
          +
        </Button>
        <Button
          size="sm"
          aria-pressed={scale() === 1}
          onClick={() => {
            setScale(1);
            focusNode(selected() || graph().nodes[0]?.id || "");
          }}
        >
          100%
        </Button>
        <Show when={props.expand}>
          <Button
            size="sm"
            aria-label={tr("Expand diagram")}
            title={tr("Expand diagram")}
            onClick={() => props.expand?.()}
          >
            <Icon name={Maximize2} size={17} />
          </Button>
        </Show>
      </div>
      <div
        class="fv-canvas"
        role="tree"
        aria-label={tr("Diagram nodes")}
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
          aria-label={graph().title || tr("Verification diagram")}
          viewBox={`0 0 ${graph().width} ${graph().height}`}
          width={scale() ? graph().width * scale() : "100%"}
          height={scale() ? graph().height * scale() : "100%"}
          text-anchor="middle"
        >
          <defs>
            <marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
              <path d="M0 0L6 3L0 6Z" fill="var(--fg-muted)" />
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
                    stroke={lit() ? "var(--accent-fg)" : "var(--fg-subtle)"}
                    stroke-width={lit() || e.style === "==>" ? 3 : 1.5}
                    stroke-dasharray={e.style === "-.->" ? "6 5" : undefined}
                    marker-end={`url(#${marker})`}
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
      <Select
        aria-label={tr("Inspect transitions")}
        value={selected()}
        onChange={(e) => {
          setSelected(e.currentTarget.value);
          focusNode(e.currentTarget.value);
        }}
      >
        <option value="">{tr("Inspect transitions…")}</option>
        <For each={graph().nodes}>{(n) => <option value={n.id}>{n.label}</option>}</For>
      </Select>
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
