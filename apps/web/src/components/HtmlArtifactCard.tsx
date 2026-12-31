import type { HtmlArtifactSummary } from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  ErrorBoundary,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { t as tr } from "../i18n/index.js";
import { declarativeDiagram, diagramSelection, mountDiagram } from "./diagram.js";
import { IsolatedHtmlFrame } from "./IsolatedHtmlFrame.js";
import { currentHtmlRenderMode } from "./isolated-html.js";
import { AskSelection, type Quote, selectionText } from "./selection.js";
import { Button } from "./ui/index.js";

interface CardBodyProps {
  artifact: HtmlArtifactSummary;
  onQuoteSelection?: ((quote: Quote) => void) | undefined;
  request: ((item: HtmlArtifactSummary) => Promise<string>) | undefined;
}

export function HtmlArtifactCard(props: CardBodyProps & { ready: boolean }) {
  return (
    <ErrorBoundary fallback={() => <p role="alert">{tr("Could not display this HTML card.")}</p>}>
      <Show
        when={props.ready && props.artifact}
        keyed
        fallback={<p role="status">{tr("Loading HTML…")}</p>}
      >
        {(artifact) => (
          <CardBody
            onQuoteSelection={props.onQuoteSelection}
            artifact={artifact}
            request={props.request}
          />
        )}
      </Show>
    </ErrorBoundary>
  );
}

function CardBody(props: CardBodyProps) {
  const item = props.artifact;
  const marker = `anyprojects.html.loading.${item.id}`;
  const [crashed, setCrashed] = createSignal(false);
  const [navigated, setNavigated] = createSignal(false);
  const [html, setHtml] = createSignal("");
  const diagram = createMemo(() => {
    const result = declarativeDiagram(html(), item.untrusted);
    return result && !result.lossless && currentHtmlRenderMode() === "click" ? null : result;
  });
  const [source, setSource] = createSignal(false);
  const [selected, setSelected] = createSignal("");
  const canQuote = () => item.untrusted === false && !!props.onQuoteSelection;
  const select = (text: string) => setSelected(selectionText(text));
  const bindDiagram = (host: HTMLDivElement, body: HTMLElement) => {
    const root = mountDiagram(host, body);
    createEffect(() => {
      if (!canQuote()) return;
      const read = () => select(diagramSelection(root));
      document.addEventListener("selectionchange", read);
      root.addEventListener("pointerup", read);
      root.addEventListener("touchend", read);
      onCleanup(() => {
        document.removeEventListener("selectionchange", read);
        root.removeEventListener("pointerup", read);
        root.removeEventListener("touchend", read);
        setSelected("");
      });
    });
  };
  const ask = (text: string) => {
    if (!canQuote() || !text) return;
    if (expanded()) toggle();
    setSelected("");
    props.onQuoteSelection?.({ text, sourceTitle: item.title });
  };
  const [failed, setFailed] = createSignal(false);
  const [inlineHeight, setInlineHeight] = createSignal<number>();
  const expanded = () => inlineHeight() !== undefined;
  const [copy, setCopy] = createSignal<"Copied" | "Copy failed" | "Copy HTML">("Copy HTML");
  let panel!: HTMLDivElement;
  let expandButton!: HTMLButtonElement;
  let stop: (() => void) | undefined;
  let disposed = false;
  let requested = false;
  let visible = true;

  function mark(loading: boolean) {
    try {
      if (loading) sessionStorage.setItem(marker, "1");
      else sessionStorage.removeItem(marker);
    } catch {
      // ストレージ使用不可でも毎回の明示操作は必須。
    }
  }

  async function load() {
    if (requested || disposed) return;
    requested = true;
    setFailed(false);
    try {
      const source = await props.request?.(item);
      if (disposed) return;
      if (!source) throw new Error();
      setHtml(source);
    } catch {
      if (!disposed) setFailed(true);
    }
  }
  onMount(() => {
    try {
      setCrashed(sessionStorage.getItem(marker) === "1");
    } catch {
      setCrashed(false);
    }
    if (typeof IntersectionObserver === "undefined") {
      void load();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      visible = entries.at(-1)?.isIntersecting === true;
      if (visible) void load();
      else stop?.();
    });
    observer.observe(panel);
    onCleanup(() => observer.disconnect());
  });
  onCleanup(() => {
    disposed = true;
  });

  // iframe の親を変えず、元の高さを確保してタイムラインのスクロール位置を保つ。
  function toggle() {
    setInlineHeight(expanded() ? undefined : panel.offsetHeight);
    expandButton.focus({ preventScroll: true });
  }
  function closeOnEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    toggle();
  }
  const panelProps = () =>
    expanded()
      ? ({
          role: "dialog",
          "aria-modal": "true",
          "aria-label": item.title,
        } as const)
      : ({ role: "group", "aria-label": item.title } as const);
  createEffect(() => {
    if (!expanded()) return;
    // テキスト選択などでフォーカスが body に移っても背後のパネルを閉じない。
    document.addEventListener("keydown", closeOnEscape, true);
    const background: HTMLElement[] = [];
    for (let node: HTMLElement = panel; node.parentElement; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling !== node && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.inert = true;
          background.push(sibling);
        }
      }
      if (node.parentElement === document.body) break;
    }
    onCleanup(() => {
      document.removeEventListener("keydown", closeOnEscape, true);
      for (const sibling of background) sibling.inert = false;
    });
  });
  async function copyHtml() {
    try {
      await navigator.clipboard.writeText(html());
      setCopy("Copied");
    } catch {
      setCopy("Copy failed");
    }
  }

  return (
    <div
      class="ap-html-slot"
      data-timeline-item-id={item.id}
      style={{ height: expanded() ? `${inlineHeight()}px` : undefined }}
    >
      <div
        ref={panel}
        class="ap-html-card"
        tabindex="-1"
        {...panelProps()}
        data-html-artifact={item.id}
      >
        <header>
          <strong>{item.title}</strong>
          <span>HTML · {Math.ceil(item.byteLength / 1024)} KiB</span>
          <Show when={diagram()}>
            <Button
              size="sm"
              variant="ghost"
              data-html-view="true"
              onClick={() => setSource(!source())}
            >
              {source() ? tr("Diagram view") : tr("Source")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-live="polite"
              onClick={copyHtml}
              onBlur={() => setCopy("Copy HTML")}
            >
              {tr(copy())}
            </Button>
          </Show>
          <Show when={diagram()?.lossless === false && !source()}>
            <span data-html-omitted="true" role="status">
              {tr("Some unsupported HTML elements were omitted.")}
            </span>
          </Show>
          <button type="button" ref={expandButton} onClick={toggle}>
            {expanded() ? tr("Close") : tr("Expand")}
          </button>
        </header>
        <Show when={item.untrusted}>
          <p class="ap-html-warning">
            {tr("This HTML came from an untrusted source. Review the code before running it.")}
          </p>
        </Show>
        <Show when={crashed()}>
          <p class="ap-html-warning">{tr("The previous preview did not finish loading.")}</p>
        </Show>
        <Show when={navigated()}>
          <p role="alert">{tr("Preview stopped after navigation.")}</p>
        </Show>
        <Show
          when={html()}
          fallback={
            <Show when={failed()} fallback={<p role="status">{tr("Loading HTML…")}</p>}>
              <p role="status">
                {tr("Could not load HTML.")}{" "}
                <button
                  type="button"
                  onClick={() => {
                    requested = false;
                    void load();
                  }}
                >
                  {tr("Retry")}
                </button>
              </p>
            </Show>
          }
        >
          <Show
            when={diagram()}
            keyed
            fallback={
              <IsolatedHtmlFrame
                onSelection={canQuote() ? select : undefined}
                id={item.id}
                title={item.title}
                html={html()}
                onStarting={() => {
                  setCrashed(false);
                  mark(true);
                }}
                onSettled={() => mark(false)}
                onNavigation={() => setNavigated(true)}
                controls={(controls) => {
                  stop = controls.stop;
                  const start = () => {
                    if (visible) controls.start();
                  };
                  return (
                    <>
                      <p>
                        {controls.mode() === "click"
                          ? tr(
                              "This HTML may communicate externally, including via WebRTC. It may send what you see or enter.",
                            )
                          : tr("Only the HTML source is available in this environment.")}
                      </p>
                      <div class="ap-html-actions">
                        <Show when={controls.mode() === "click"}>
                          <Show
                            when={controls.running()}
                            fallback={
                              <button type="button" data-html-start onClick={start}>
                                {crashed() ? tr("Retry preview") : tr("Show preview")}
                              </button>
                            }
                          >
                            <button type="button" onClick={controls.stop}>
                              {tr("Source")}
                            </button>
                            <button type="button" onClick={start}>
                              {tr("Reload preview")}
                            </button>
                            <button type="button" onClick={controls.stop}>
                              {tr("Stop preview")}
                            </button>
                          </Show>
                        </Show>
                        <button
                          type="button"
                          aria-live="polite"
                          onClick={copyHtml}
                          onBlur={() => setCopy("Copy HTML")}
                        >
                          {tr(copy())}
                        </button>
                      </div>
                    </>
                  );
                }}
              />
            }
          >
            {({ body }) => (
              <Show when={!source()} fallback={<pre>{html()}</pre>}>
                <div data-html-diagram="true" ref={(host) => bindDiagram(host, body)} />
              </Show>
            )}
          </Show>
        </Show>
        <Show when={canQuote()}>
          <AskSelection text={selected()} ask={ask} />
        </Show>
      </div>
    </div>
  );
}
