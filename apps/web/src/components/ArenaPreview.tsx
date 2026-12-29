import type {
  ArenaPreviewResult,
  HtmlArtifactSummary,
  MediaArtifact,
  MediaDeliveryMode,
} from "@anyprojects/contracts";
import { AppWindow, Link2, MessageSquarePlus, Unlink } from "lucide";
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import {
  localAppUrl,
  type PreviewMode,
  type PreviewSource,
  previewUnavailableMessage,
} from "../arena-preview.js";
import type { FilePreviewTarget, LocalFileReference } from "../file-references.js";
import { tParts, t as tr } from "../i18n/index.js";
import type { MediaSessionManager } from "../media-session.js";
import {
  PreviewAudio,
  PreviewData,
  PreviewDiagram,
  PreviewImage,
  PreviewMarkdown,
  PreviewModel3DHost,
  PreviewTable,
  PreviewVideo,
} from "./ArenaPreviewRenderers.js";
import { HtmlArtifactCard } from "./HtmlArtifactCard.js";
import { Icon } from "./Icon.js";
import { ArenaPreviewFrame } from "./IsolatedHtmlFrame.js";
import type { createPreviewBridge } from "./isolated-html.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { MediaGallery } from "./MediaGallery.js";
import { TextOnlyPreview, textOnlyPreview } from "./TextOnlyPreview.js";
import { Button } from "./ui/index.js";

export { createPreviewBridge } from "./isolated-html.js";

const IPV6_APP_URL = /^https?:\/\/\[[0-9a-f:.]+\]/i;

function resolvedMediaUrl(item: { readonly url?: string; readonly dataUrl?: string }): string {
  return item.dataUrl ?? item.url ?? "";
}

function previewCaptionText(
  attached: string | undefined,
  source: PreviewSource | undefined,
  primaryArtifactLabel: string | undefined,
  hasChatOutput: boolean,
  old: boolean,
): string {
  if (attached) return tr("Attached · {p0}", { p0: attached });
  if (source) {
    return `${old ? tr("Predates this run · ") : ""}${previewKindLabel(source.kind)} · ${source.entry}`;
  }
  if (primaryArtifactLabel) return tr("Artifact · {p0}", { p0: primaryArtifactLabel });
  if (hasChatOutput) return tr("Chat reply");
  return tr("Already running an app?");
}

function previewKindLabel(kind: PreviewSource["kind"]): string {
  switch (kind) {
    case "site":
      return tr("Interactive");
    case "image":
      return tr("Image");
    case "video":
      return tr("Video");
    case "audio":
      return tr("Audio");
    case "model3d":
      return tr("3D model");
    case "diagram":
      return tr("Diagram");
    case "markdown":
      return tr("Markdown");
    case "table":
      return tr("Table");
    case "data":
      return tr("Data");
  }
}

export function ArenaPreview(props: {
  label: string;
  result: ArenaPreviewResult | undefined;
  loading: boolean;
  local: boolean;
  connected: boolean;
  canPrepare: boolean;
  canManage?: boolean;
  startedAt: number | undefined;
  mode: PreviewMode;
  bridge: ReturnType<typeof createPreviewBridge>;
  attached: string | undefined;
  version: number;
  reserved: readonly string[];
  mediaArtifacts?: readonly MediaArtifact[] | undefined;
  htmlArtifacts?: readonly HtmlArtifactSummary[] | undefined;
  chatOutput?: string | undefined;
  latestTurnId?: string | undefined;
  onPreviewFile?: ((target: FilePreviewTarget) => void) | undefined;
  resolveFileReferenceUrl?: ((file: LocalFileReference) => string | null) | undefined;
  requestHtmlArtifact?: ((item: HtmlArtifactSummary) => Promise<string>) | undefined;
  mediaSession?: MediaSessionManager | undefined;
  mediaDeliveryMode?: MediaDeliveryMode | undefined;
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
  const mediaArtifacts = () => props.mediaArtifacts ?? [];
  const htmlArtifacts = () => props.htmlArtifacts ?? [];
  const hasMcpArtifacts = createMemo(
    () => mediaArtifacts().length > 0 || htmlArtifacts().length > 0,
  );
  const hasChatOutput = createMemo(() => (props.chatOutput?.trim().length ?? 0) > 0);
  const primaryArtifactLabel = createMemo(() => {
    const firstHtml = htmlArtifacts()[0];
    if (firstHtml) return firstHtml.title;
    const firstMedia = mediaArtifacts()[0];
    if (firstMedia) return firstMedia.label?.trim() || firstMedia.relativePath;
    return undefined;
  });
  const display = createMemo(() => {
    if (props.local && props.attached) {
      return { url: props.attached, version: props.version, kind: "attached" as const };
    }
    const s = source();
    if (s) return s;
    if (hasMcpArtifacts()) {
      return { kind: "artifacts" as const };
    }
    if (hasChatOutput()) {
      return { kind: "chat" as const };
    }
    return undefined;
  });

  if (textOnlyPreview())
    return (
      <div class="ap-preview">
        <Show
          when={
            props.attached ??
            source()?.entry ??
            primaryArtifactLabel() ??
            (hasChatOutput() ? tr("Chat reply") : undefined)
          }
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
                    "Use a static build, {html}, images/SVG ({image}/{svg}), video/audio ({video}/{audio}), 3D ({model}), Markdown/diagrams/data ({doc}/{diagram}/{table}/{data}), or MCP {attach}/{present}.",
                    {
                      html: <code>preview.html</code>,
                      image: <code>preview.png</code>,
                      svg: <code>.svg</code>,
                      video: <code>preview.mp4</code>,
                      audio: <code>.mp3</code>,
                      model: <code>preview.glb</code>,
                      doc: <code>preview.md</code>,
                      diagram: <code>.mmd</code>,
                      table: <code>.csv</code>,
                      data: <code>.json</code>,
                      attach: <code>attach_artifact</code>,
                      present: <code>present_html</code>,
                    },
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
        {(item) => (
          <Switch>
            <Match when={item.kind === "attached" || item.kind === "site"}>
              <ArenaPreviewFrame
                url={
                  item.kind === "attached" ? item.url : item.kind === "site" ? item.url : undefined
                }
                srcdoc={item.kind === "site" ? item.srcdoc : undefined}
                title={tr("Preview of {p0}", { p0: props.label })}
                mode={props.mode}
                bridge={props.bridge}
                managed={item.kind === "site"}
                onRetry={props.onReload}
              />
            </Match>
            <Match when={item.kind === "image" && item}>
              {(img) => (
                <PreviewImage
                  url={resolvedMediaUrl(img())}
                  imageTarget={props.canManage ? img() : undefined}
                  label={props.label}
                  bridge={props.bridge}
                  onRetry={props.onReload}
                />
              )}
            </Match>
            <Match when={item.kind === "video" && item}>
              {(vid) => (
                <PreviewVideo
                  url={resolvedMediaUrl(vid())}
                  label={props.label}
                  onRetry={props.onReload}
                />
              )}
            </Match>
            <Match when={item.kind === "audio" && item}>
              {(aud) => (
                <PreviewAudio
                  url={resolvedMediaUrl(aud())}
                  entry={aud().entry}
                  label={props.label}
                  onRetry={props.onReload}
                />
              )}
            </Match>
            <Match when={item.kind === "model3d" && item}>
              {(model) => (
                <PreviewModel3DHost
                  url={resolvedMediaUrl(model())}
                  label={props.label}
                  onRetry={props.onReload}
                />
              )}
            </Match>
            <Match when={item.kind === "markdown" && item}>
              {(doc) => (
                <PreviewMarkdown
                  text={doc().text}
                  bridge={props.bridge}
                  onPreviewFile={props.onPreviewFile}
                  resolveFileReferenceUrl={props.resolveFileReferenceUrl}
                />
              )}
            </Match>
            <Match when={item.kind === "diagram" && item}>
              {(diag) => <PreviewDiagram text={diag().text} />}
            </Match>
            <Match when={item.kind === "table" && item}>
              {(tbl) => (
                <PreviewTable format={tbl().format} text={tbl().text} bridge={props.bridge} />
              )}
            </Match>
            <Match when={item.kind === "data" && item}>
              {(data) => (
                <PreviewData language={data().language} text={data().text} bridge={props.bridge} />
              )}
            </Match>
            <Match when={item.kind === "artifacts"}>
              <div
                class="ap-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-5 ap-fill-panel ap-ink-default"
                data-preview-artifacts="true"
                ref={(el) => {
                  const handle = props.bridge.bindScrollable(el);
                  onCleanup(() => handle.dispose());
                }}
              >
                <For each={htmlArtifacts()}>
                  {(artifact) => (
                    <HtmlArtifactCard
                      artifact={artifact}
                      request={props.requestHtmlArtifact}
                      ready={props.connected}
                    />
                  )}
                </For>
                <Show when={mediaArtifacts().length > 0}>
                  <MediaGallery
                    artifacts={mediaArtifacts()}
                    mediaSession={props.mediaSession}
                    mediaDeliveryMode={props.mediaDeliveryMode}
                  />
                </Show>
              </div>
            </Match>
            <Match when={item.kind === "chat"}>
              <div
                class="ap-scroll min-h-0 flex-1 overflow-auto p-5 ap-fill-panel ap-ink-default"
                data-preview-chat-output="true"
                ref={(el) => {
                  const handle = props.bridge.bindScrollable(el);
                  onCleanup(() => handle.dispose());
                }}
              >
                <MarkdownRenderer
                  text={props.chatOutput ?? ""}
                  turnId={props.latestTurnId}
                  onPreviewFile={props.onPreviewFile}
                  resolveFileReferenceUrl={props.resolveFileReferenceUrl}
                  mediaArtifacts={mediaArtifacts()}
                  mediaSession={props.mediaSession}
                  mediaDeliveryMode={props.mediaDeliveryMode}
                />
              </div>
            </Match>
          </Switch>
        )}
      </Show>
      <Show when={props.local && props.connected && !props.loading}>
        <Show
          when={editing()}
          fallback={
            <div class="ap-preview-caption">
              <span
                style={{ color: old() ? "var(--privileged-fg)" : undefined }}
                title={
                  props.attached ??
                  source()?.entry ??
                  primaryArtifactLabel() ??
                  (hasChatOutput() ? tr("Chat reply") : undefined)
                }
              >
                {previewCaptionText(
                  props.attached,
                  source(),
                  primaryArtifactLabel(),
                  hasChatOutput(),
                  old(),
                )}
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
