import {
  HTML_ARTIFACT_MAX_CONCURRENT_FRAMES,
  HTML_ARTIFACT_MAX_HEIGHT_PX,
  HTML_ARTIFACT_MIN_HEIGHT_PX,
  HTML_ARTIFACT_RESIZE_MAX_PER_SEC,
} from "@anyprojects/contracts";
import { createMemo, createSignal, type JSX, onCleanup, onMount, Show } from "solid-js";
import { type PreviewMode, previewGeometry } from "../arena-preview.js";
import { t as tr } from "../i18n/index.js";
import {
  type createPreviewBridge,
  createSurfaceBridge,
  currentHtmlRenderMode,
  type InteractiveBridge,
  isolatedSrcdoc,
  surfaceBridgeScript,
} from "./isolated-html.js";

function SandboxedFrame(props: {
  title: string;
  bind: (frame: HTMLIFrameElement) => void;
  onLoad: () => void;
  style?: JSX.CSSProperties;
  inert?: boolean;
}) {
  return (
    <iframe
      title={props.title}
      inert={props.inert ?? false}
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      allow=""
      ref={(frame) => props.bind(frame)}
      onLoad={props.onLoad}
      style={props.style}
    />
  );
}

const runningFrames = new Set<() => void>();

interface FrameControls {
  running: () => boolean;
  mode: () => "source-only" | "click";
  start: () => void;
  stop: () => void;
  flushDraft: (finish: (ok: boolean) => void) => void;
}

export function IsolatedHtmlFrame(props: {
  id: string;
  html: string;
  title: string;
  controls?: (controls: FrameControls) => JSX.Element;
  onSelection?: ((text: string) => void) | undefined;
  onStarting?: () => void;
  onSettled?: () => void;
  onNavigation?: () => void;
  interactive?: InteractiveBridge;
}) {
  // 同じ HTML の別の項目や、同じ項目の更新にクリック許可を引き継がない。
  const item = createMemo(() => ({ id: props.id, html: props.html }));
  return (
    <Show when={item()} keyed>
      {({ html }) => {
        const [mode, setMode] = createSignal(currentHtmlRenderMode());
        const [generation, setGeneration] = createSignal(0);
        let sequence = 0;
        let surface: ReturnType<typeof createSurfaceBridge> | undefined;
        function flushDraft(finish: (ok: boolean) => void) {
          if (surface) surface.flushDraft(finish);
          else finish(false);
        }
        function stop() {
          if (runningFrames.delete(stop)) {
            props.onSelection?.("");
            props.onSettled?.();
            props.interactive?.stop();
          }
          setGeneration(0);
        }
        function start() {
          stop();
          if (mode() !== "click" || currentHtmlRenderMode() !== "click") {
            setMode("source-only");
            return;
          }
          if (runningFrames.size >= HTML_ARTIFACT_MAX_CONCURRENT_FRAMES)
            runningFrames.values().next().value?.();
          runningFrames.add(stop);
          props.onStarting?.();
          setGeneration(++sequence);
        }
        onCleanup(stop);
        const running = () => generation() !== 0;
        return (
          <>
            {props.controls ? (
              props.controls({ running, mode, start, stop, flushDraft })
            ) : (
              <Show when={mode() === "click" && !running()}>
                <p>
                  {tr(
                    "This HTML may communicate externally, including via WebRTC. It may send what you see or enter.",
                  )}
                </p>
                <button type="button" onClick={start}>
                  {tr("Show HTML")}
                </button>
              </Show>
            )}
            <Show when={generation()} keyed fallback={<pre>{html}</pre>}>
              {(key) => {
                let loaded = false;
                const [height, setHeight] = createSignal(240);
                return (
                  <SandboxedFrame
                    title={props.title}
                    inert={props.interactive?.readOnly() ?? false}
                    style={{ height: `${height()}px` }}
                    bind={(frame) => {
                      if (props.controls || props.interactive) {
                        let lastResize = -Infinity;
                        let pendingHeight: number | undefined;
                        let resizeFrame: number | undefined;
                        const applyHeight = () => {
                          resizeFrame = undefined;
                          if (key !== generation() || pendingHeight === undefined) return;
                          const now = performance.now();
                          if (now - lastResize < 1000 / HTML_ARTIFACT_RESIZE_MAX_PER_SEC) {
                            resizeFrame = requestAnimationFrame(applyHeight);
                            return;
                          }
                          lastResize = now;
                          setHeight(pendingHeight);
                          pendingHeight = undefined;
                        };
                        const resize = (value: number) => {
                          pendingHeight = Math.max(
                            HTML_ARTIFACT_MIN_HEIGHT_PX,
                            Math.min(HTML_ARTIFACT_MAX_HEIGHT_PX, Math.ceil(value)),
                          );
                          if (resizeFrame === undefined) applyHeight();
                        };
                        const token = props.interactive ? crypto.randomUUID() : "";
                        const receiveSurface = props.interactive
                          ? createSurfaceBridge(frame, token, props.interactive, resize)
                          : undefined;
                        surface = receiveSurface;
                        const receive = (event: MessageEvent) => {
                          if (key !== generation()) return;
                          if (receiveSurface) return receiveSurface(event);
                          if (
                            !frame.contentWindow ||
                            event.source !== frame.contentWindow ||
                            event.origin !== "null"
                          )
                            return;
                          if (event.data?.type === "anyprojects.html.selection") {
                            const text: unknown = event.data.text;
                            if (typeof text === "string" && text.length <= 800)
                              props.onSelection?.(text);
                            return;
                          }
                          if (event.data?.type !== "anyprojects.html.height") return;
                          const value: unknown = event.data.height;
                          if (typeof value !== "number" || !Number.isFinite(value)) return;
                          resize(value);
                        };
                        window.addEventListener("message", receive);
                        onCleanup(() => {
                          receiveSurface?.cancel();
                          if (surface === receiveSurface) surface = undefined;
                          window.removeEventListener("message", receive);
                          if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
                        });
                        frame.srcdoc = isolatedSrcdoc(
                          (receiveSurface
                            ? surfaceBridgeScript(token)
                            : htmlHeightReporter(!!props.onSelection)) + html,
                        );
                      } else frame.srcdoc = isolatedSrcdoc(html);
                    }}
                    onLoad={() => {
                      if (key !== generation()) return;
                      if (loaded) {
                        stop();
                        setMode("source-only");
                        props.onNavigation?.();
                      } else {
                        loaded = true;
                        props.onSettled?.();
                      }
                    }}
                  />
                );
              }}
            </Show>
          </>
        );
      }}
    </Show>
  );
}

// 親で送信元と opaque origin を検証する。選択文字はユーザーが引用を選んだ時だけ下書きに渡す。
const htmlHeightReporter = (selection: boolean) => `<script>
${
  selection
    ? `document.addEventListener("selectionchange", () => {
  const text = Array.from(String(document.getSelection() ?? "").trim().replace(/\\s+/g," ").slice(0,800)).slice(0,400).join("");
  parent.postMessage({type:"anyprojects.html.selection",text},"*");
});`
    : ""
}
addEventListener("DOMContentLoaded", () => {
  const body = document.body;
  if (!body) return;
  new ResizeObserver(() => parent.postMessage({
    type: "anyprojects.html.height", height: body.scrollHeight + 16
  }, "*")).observe(body);
}, {once:true});
</script>`;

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
