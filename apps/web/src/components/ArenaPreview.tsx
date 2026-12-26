import type { ArenaPreviewResult } from "@anyprojects/contracts";
import { AppWindow, Link2, MessageSquarePlus, Unlink } from "lucide";
import { createMemo, createSignal, Show } from "solid-js";
import { localAppUrl, type PreviewMode, previewUnavailableMessage } from "../arena-preview.js";
import { tParts, t as tr } from "../i18n/index.js";
import { Icon } from "./Icon.js";
import { ArenaPreviewFrame } from "./IsolatedHtmlFrame.js";
import type { createPreviewBridge } from "./isolated-html.js";
import { TextOnlyPreview, textOnlyPreview } from "./TextOnlyPreview.js";
import { Button } from "./ui/index.js";

export { createPreviewBridge } from "./isolated-html.js";

const IPV6_APP_URL = /^https?:\/\/\[[0-9a-f:.]+\]/i;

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
  const [invalid, setInvalid] = createSignal<"ipv6" | "url">();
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
                  <Button type="button" variant="secondary" onClick={props.onPrepare}>
                    <Icon name={MessageSquarePlus} size={14} />
                    {tr("Draft a preview request")}
                  </Button>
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
            <ArenaPreviewFrame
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
              <span
                style={{ color: old() ? "var(--privileged-fg)" : undefined }}
                title={props.attached ?? source()?.entry}
              >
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
                      setInvalid(undefined);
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
                setInvalid(IPV6_APP_URL.test(input.trim()) ? "ipv6" : "url");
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
              aria-invalid={!!invalid()}
              onInput={(ev) =>
                setInvalid(IPV6_APP_URL.test(ev.currentTarget.value.trim()) ? "ipv6" : undefined)
              }
              ref={(input) => queueMicrotask(() => input.focus())}
            />
            <button type="submit">{tr("Attach")}</button>
            <button type="button" onClick={() => setEditing(false)}>
              {tr("Cancel")}
            </button>
            <Show when={invalid()}>
              <p role="alert">
                {invalid() === "ipv6"
                  ? tr(
                      "IPv6 addresses are unsupported. Use localhost, a .localhost subdomain or 127.0.0.1.",
                    )
                  : tr("Use a different loopback port without credentials, query or fragment.")}
              </p>
            </Show>
          </form>
        </Show>
      </Show>
    </div>
  );
}
