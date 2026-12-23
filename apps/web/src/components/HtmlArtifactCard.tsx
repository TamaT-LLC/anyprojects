import type { HtmlArtifactSummary } from "@anyprojects/contracts";
import { createSignal, ErrorBoundary, onCleanup, onMount, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { IsolatedHtmlFrame } from "./IsolatedHtmlFrame.js";

interface Props {
  artifact: HtmlArtifactSummary;
  request: ((item: HtmlArtifactSummary) => Promise<string>) | undefined;
}

export function HtmlArtifactCard(props: Props) {
  return (
    <ErrorBoundary fallback={() => <p role="alert">{tr("Could not display this HTML card.")}</p>}>
      <Show when={props.artifact} keyed>
        {(artifact) => <CardBody artifact={artifact} request={props.request} />}
      </Show>
    </ErrorBoundary>
  );
}

function CardBody(props: Props) {
  const item = props.artifact;
  const marker = `anyprojects.html.loading.${item.id}`;
  const [crashed, setCrashed] = createSignal(false);
  const [navigated, setNavigated] = createSignal(false);
  const [html, setHtml] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const [copy, setCopy] = createSignal<"Copied" | "Copy failed" | "Copy HTML">("Copy HTML");
  let panel!: HTMLDialogElement;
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

  function toggle() {
    // 同じ DOM のままトップレイヤーへ移す。拡大・縮小でスクリプトを再実行しない。
    panel.close();
    if (expanded()) panel.open = true;
    else panel.showModal();
    setExpanded(!expanded());
  }
  async function copyHtml() {
    try {
      await navigator.clipboard.writeText(html());
      setCopy("Copied");
    } catch {
      setCopy("Copy failed");
    }
  }

  return (
    <dialog
      open
      ref={panel}
      class="ap-html-card"
      aria-label={item.title}
      data-html-artifact={item.id}
      onCancel={(event) => {
        event.preventDefault();
        if (expanded()) toggle();
      }}
    >
      <header>
        <strong>{item.title}</strong>
        <span>HTML · {Math.ceil(item.byteLength / 1024)} KiB</span>
        <button type="button" onClick={toggle}>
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
        <IsolatedHtmlFrame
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
      </Show>
    </dialog>
  );
}
