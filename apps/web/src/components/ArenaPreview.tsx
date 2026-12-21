import type { ArenaPreviewResult } from "@anyprojects/contracts";
import { AppWindow, Link2, MessageSquarePlus, Unlink } from "lucide";
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import {
  localAppUrl,
  type PreviewMode,
  previewGeometry,
  previewUnavailableMessage,
  scrollRatio,
} from "../arena-preview.js";
import { tParts, t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";
import { TextOnlyPreview, textOnlyPreview } from "./TextOnlyPreview.js";

export function createPreviewBridge(sync: () => boolean) {
  const frames = new Set<HTMLIFrameElement>();
  // A phone shows one version at a time. The other frame may still be unloaded
  // when a user scrolls, so align it when it first reports ready.
  let position: number | undefined;
  function align(frame: HTMLIFrameElement) {
    if (position !== undefined && sync()) {
      frame.contentWindow?.postMessage(
        { type: "anyprojects.preview.scroll", ratio: position },
        "*",
      );
    }
  }
  return (frame: HTMLIFrameElement, status: (value: "ready" | "error") => void) => {
    frames.add(frame);
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "anyprojects.preview.ready") {
        status("ready");
        align(frame);
      }
      if (event.data?.type === "anyprojects.preview.error") status("error");
      const ratio = scrollRatio(event.data);
      if (ratio === null || !sync()) return;
      position = ratio;
      for (const peer of frames) {
        if (peer !== frame) align(peer);
      }
    };
    window.addEventListener("message", receive);
    return {
      show: () => align(frame),
      dispose() {
        frames.delete(frame);
        if (!frames.size) position = undefined;
        window.removeEventListener("message", receive);
      },
    };
  };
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

function PreviewFrame(props: FrameProps) {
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
      <iframe
        title={props.title}
        ref={frame}
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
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

function PreviewImage(props: { url: string; label: string; onRetry: () => void }) {
  const [failed, setFailed] = createSignal(false);
  return (
    <div class="ap-preview-image ap-scroll">
      <Show
        when={!failed()}
        fallback={
          <div role="status" class="ap-preview-warning">
            <span>{tr("Couldn’t display this screenshot.")}</span>
            <button type="button" onClick={props.onRetry}>
              {tr("Retry")}
            </button>
          </div>
        }
      >
        <img
          src={props.url}
          alt={tr("Screenshot of {p0}", { p0: props.label })}
          referrerpolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </Show>
    </div>
  );
}

export function ArenaPreview(props: {
  label: string;
  result: ArenaPreviewResult | undefined;
  loading: boolean;
  local: boolean;
  connected: boolean;
  canPrepare: boolean;
  startedAt: number | undefined;
  mode: PreviewMode;
  bridge: ReturnType<typeof createPreviewBridge>;
  attached: string | undefined;
  version: number;
  reserved: readonly string[];
  onAttach: (url: string | undefined) => void;
  onPrepare: () => void;
  onReload: () => void;
}) {
  const [editing, setEditing] = createSignal(false);
  const [invalid, setInvalid] = createSignal(false);
  const source = createMemo(() => {
    const result = props.result;
    return result && result.kind !== "unavailable" ? result : undefined;
  });
  const display = createMemo(() =>
    props.local && props.attached
      ? { url: props.attached, version: props.version, kind: "attached" as const }
      : source(),
  );
  if (textOnlyPreview())
    return (
      <div class="ap-preview">
        <Show
          when={props.attached ?? source()?.entry}
          fallback={
            <span>
              {props.loading
                ? tr("Looking for a preview…")
                : previewUnavailableMessage(props.result)}
            </span>
          }
        >
          {(file) => <TextOnlyPreview path={file()} />}
        </Show>
      </div>
    );
  const old = () => !props.attached && (source()?.modifiedAt ?? Infinity) < (props.startedAt ?? 0);
  return (
    <div class="ap-preview">
      <Show
        when={display()}
        keyed
        fallback={
          <div class="ap-preview-empty ap-scroll">
            <Icon name={AppWindow} size={26} />
            <Show
              when={!props.loading}
              fallback={<span role="status">{tr("Looking for a preview…")}</span>}
            >
              <strong>
                {!props.connected
                  ? tr("Reconnect to open this preview.")
                  : previewUnavailableMessage(props.result)}
              </strong>
              <Show when={props.connected}>
                <p>
                  {tParts(
                    "Use a static build, a standalone {html} or a {image} screenshot in this version’s workspace.",
                    { html: <code>preview.html</code>, image: <code>preview.png</code> },
                  )}
                </p>
                <Show when={props.canPrepare}>
                  <button type="button" class="ap-compare-button" onClick={props.onPrepare}>
                    <Icon name={MessageSquarePlus} size={14} />
                    {tr("Draft a preview request")}
                  </button>
                </Show>
              </Show>
            </Show>
          </div>
        }
      >
        {(item) =>
          item.kind === "image" ? (
            <PreviewImage
              url={item.dataUrl ?? item.url}
              label={props.label}
              onRetry={props.onReload}
            />
          ) : (
            <PreviewFrame
              url={item.url}
              srcdoc={item.kind === "site" ? item.srcdoc : undefined}
              title={tr("Preview of {p0}", { p0: props.label })}
              mode={props.mode}
              bridge={props.bridge}
              managed={item.kind === "site"}
              onRetry={props.onReload}
            />
          )
        }
      </Show>
      <Show when={props.local && props.connected && !props.loading}>
        <Show
          when={editing()}
          fallback={
            <div class="ap-preview-caption">
              <span classList={{ "ap-caution": old() }} title={props.attached ?? source()?.entry}>
                {props.attached
                  ? tr("Attached · {p0}", { p0: props.attached })
                  : source()
                    ? `${old() ? tr("Predates this run · ") : ""}${source()?.kind === "image" ? tr("Screenshot") : tr("Interactive")} · ${source()?.entry}`
                    : tr("Already running an app?")}
              </span>
              <Show
                when={props.attached}
                fallback={
                  <button
                    type="button"
                    onClick={() => {
                      setEditing(true);
                      setInvalid(false);
                    }}
                    aria-label={tr("Attach local app for {p0}", { p0: props.label })}
                    title={tr("Attach a local app")}
                  >
                    <Icon name={Link2} size={14} />
                    {tr("Local app")}
                  </button>
                }
              >
                <button type="button" onClick={() => props.onAttach(undefined)}>
                  <Icon name={Unlink} size={14} />
                  {tr("Detach")}
                </button>
              </Show>
            </div>
          }
        >
          <form
            class="ap-attach-app"
            onSubmit={(ev) => {
              ev.preventDefault();
              const input = String(new FormData(ev.currentTarget).get("url") ?? "");
              const valid = localAppUrl(input, props.reserved);
              if (!valid) {
                setInvalid(true);
                return;
              }
              props.onAttach(valid);
              setEditing(false);
            }}
          >
            <p>
              {tr(
                "Use a trusted server for {p0}. It runs separately and may require browser features blocked here.",
                { p0: props.label },
              )}
            </p>
            <input
              name="url"
              type="url"
              autocomplete="off"
              required
              aria-label={tr("Local app URL")}
              placeholder="http://localhost:3000"
              aria-invalid={invalid()}
              onInput={() => setInvalid(false)}
              ref={(input) => queueMicrotask(() => input.focus())}
            />
            <button type="submit">{tr("Attach")}</button>
            <button type="button" onClick={() => setEditing(false)}>
              {tr("Cancel")}
            </button>
            <Show when={invalid()}>
              <p role="alert">
                {tr("Use a different loopback port without credentials, query or fragment.")}
              </p>
            </Show>
          </form>
        </Show>
      </Show>
    </div>
  );
}
