import { createMemo, createSignal, type JSX, onCleanup, onMount, Show } from "solid-js";
import { type PreviewMode, previewGeometry } from "../arena-preview.js";
import { t as tr } from "../i18n/index.js";
import {
  type createPreviewBridge,
  currentHtmlRenderMode,
  isolatedSrcdoc,
} from "./isolated-html.js";

function SandboxedFrame(props: {
  title: string;
  bind: (frame: HTMLIFrameElement) => void;
  onLoad: () => void;
  style?: JSX.CSSProperties;
}) {
  return (
    <iframe
      title={props.title}
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      allow=""
      ref={(frame) => props.bind(frame)}
      onLoad={props.onLoad}
      style={props.style}
    />
  );
}

export function IsolatedHtmlFrame(props: { id: string; html: string; title: string }) {
  // 同じ HTML の別の項目や、同じ項目の更新にクリック許可を引き継がない。
  const item = createMemo(() => ({ id: props.id, html: props.html }));
  return (
    <Show when={item()} keyed>
      {({ html }) => {
        const [state, setState] = createSignal<"source-only" | "click" | "open">(
          currentHtmlRenderMode(),
        );
        let loaded = false;
        return (
          <Show
            when={state() === "open"}
            fallback={
              <>
                <Show when={state() === "click"}>
                  <p>
                    {tr(
                      "This HTML may communicate externally, including via WebRTC. It may send what you see or enter.",
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setState(currentHtmlRenderMode() === "click" ? "open" : "source-only");
                    }}
                  >
                    {tr("Show HTML")}
                  </button>
                </Show>
                <pre>{html}</pre>
              </>
            }
          >
            <SandboxedFrame
              title={props.title}
              bind={(frame) => {
                frame.srcdoc = isolatedSrcdoc(html);
              }}
              onLoad={() => {
                if (loaded) setState("source-only");
                loaded = true;
              }}
            />
          </Show>
        );
      }}
    </Show>
  );
}

interface FrameProps {
  url: string | undefined;
  srcdoc: string | undefined;
  title: string;
  mode: PreviewMode;
  managed: boolean;
  bridge: ReturnType<typeof createPreviewBridge>;
  onRetry: () => void;
}

export function ArenaPreviewFrame(props: FrameProps) {
  let holder!: HTMLDivElement;
  let frame!: HTMLIFrameElement;
  const [status, setStatus] = createSignal<"loading" | "ready" | "error" | "timeout">("loading");
  const [bounds, setBounds] = createSignal({ width: 0, height: 0 });
  const geometry = createMemo(() => previewGeometry(props.mode, bounds().width, bounds().height));
  onMount(() => {
    const bridge = props.managed
      ? props.bridge(frame, (value) => setStatus((prev) => (prev === "error" ? prev : value)))
      : undefined;
    let visible = false;
    let started = false;
    let deadline: AbortSignal | undefined;
    const check = () => setStatus((prev) => (prev === "loading" ? "timeout" : prev));
    const resize = new ResizeObserver(([box]) => {
      const rect = box?.contentRect;
      if (!rect || rect.width < 1 || rect.height < 1) {
        visible = false;
        return;
      }
      setBounds({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
      // Never start a hidden candidate at 0 × 0, or time it out before it's seen.
      if (!visible && started) bridge?.show();
      visible = true;
      if (started) return;
      started = true;
      if (props.managed) {
        deadline = AbortSignal.timeout(9000);
        deadline.addEventListener("abort", check, { once: true });
      }
      if (props.srcdoc) frame.srcdoc = props.srcdoc;
      else if (props.url) frame.src = props.url;
    });
    resize.observe(holder);
    onCleanup(() => {
      resize.disconnect();
      bridge?.dispose();
      deadline?.removeEventListener("abort", check);
    });
  });
  return (
    <div class="ap-preview-frame" data-preview-state={status()} ref={holder}>
      <SandboxedFrame
        title={props.title}
        bind={(element) => {
          frame = element;
        }}
        onLoad={() => {
          if (!props.managed) setStatus("ready");
        }}
        style={{
          width: `${geometry().width}px`,
          height: `${geometry().height}px`,
          transform: `translateX(-50%) scale(${geometry().scale})`,
        }}
      />
      <Show when={status() === "loading" && props.managed}>
        <div class="ap-preview-progress" role="status">
          {tr("Opening preview…")}
        </div>
      </Show>
      <Show when={status() === "error" || status() === "timeout"}>
        <div class="ap-preview-warning" role="status">
          <span>
            {status() === "error"
              ? tr("Some scripts or styles failed to load.")
              : tr("This page didn’t respond.")}
          </span>
          <button type="button" onClick={props.onRetry}>
            {tr("Retry")}
          </button>
        </div>
      </Show>
    </div>
  );
}
