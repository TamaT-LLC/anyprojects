import {
  type ElicitationResponseContent,
  type HtmlArtifactSummary,
  isSurfaceValues,
  validateElicitationResponse,
} from "@anyprojects/contracts";
import { createSignal, ErrorBoundary, onCleanup, onMount, Show } from "solid-js";
import type { HostRuntime } from "../host-runtime.js";
import { t as tr } from "../i18n/index.js";
import { IsolatedHtmlFrame } from "./IsolatedHtmlFrame.js";
import { currentHtmlRenderMode } from "./isolated-html.js";
import { SurfaceSubmitDialog } from "./SurfaceSubmitDialog.js";

interface SurfaceProps {
  runtime: HostRuntime;
  artifact: HtmlArtifactSummary;
  close: () => void;
}

export function InteractiveSurface(props: SurfaceProps) {
  const { ws, store } = props.runtime;
  const ready = () =>
    props.runtime.foreground() &&
    props.runtime.isConnected() &&
    ws.surfaceVisible() &&
    ws.isMobileWorkspaceCurrent() &&
    store.state.loadedProjectId === props.artifact.projectId;
  return (
    <section
      class="ap-surface-pane ap-scroll"
      aria-label={tr("Interactive surface")}
      data-surface-pane={props.artifact.id}
    >
      <header>
        <strong>{props.artifact.title}</strong>
        <button class="ap-compare-button" type="button" onClick={props.close}>
          {tr("Close")}
        </button>
      </header>
      <ErrorBoundary fallback={<p role="alert">{tr("Could not load this surface.")}</p>}>
        <Show
          when={ready()}
          fallback={<p role="status">{tr("Waiting for the workspace to reconnect.")}</p>}
        >
          <SurfaceBody {...props} />
        </Show>
      </ErrorBoundary>
    </section>
  );
}

function SurfaceBody(props: SurfaceProps) {
  const { store, ws } = props.runtime;
  const { threadId, projectId, surfaceId, revision, id, title } = props.artifact;
  if (!surfaceId || !revision) return null;
  const target = { threadId, projectId, surfaceId };
  const baseRevision = revision;
  const [loadingError, setLoadingError] = createSignal(false);
  const [confirmation, setConfirmation] = createSignal<{
    values: ElicitationResponseContent;
    resubmit: boolean;
  }>();
  const [sendError, setSendError] = createSignal(false);
  const [submitted, setSubmitted] = createSignal(false);
  const sent = () => submitted() || props.artifact.submittedRevision === revision;
  const latestTurn = () => store.state.turns[store.state.latestTurnIdByThread[threadId] ?? ""];
  const readOnlyReason = () => {
    if (props.artifact.untrusted || latestTurn()?.trustLevel === "untrusted")
      return tr("Untrusted content is read only.");
    if (!store.isCommandAllowed("SendPrompt"))
      return tr("Full access is required to edit or submit.");
    if (
      Object.values(store.state.items).some(
        (item) =>
          item.kind === "interactive" &&
          item.threadId === threadId &&
          item.surfaceId === surfaceId &&
          (item.revision ?? 0) > revision,
      )
    )
      return tr("Open the latest revision to edit or submit.");
    return "";
  };
  const busy = () => {
    const status = store.state.threads[threadId]?.status;
    return (
      status === "running" ||
      status === "awaiting_permission" ||
      ["dispatched", "streaming", "requested"].includes(latestTurn()?.status ?? "") ||
      Object.values(store.state.pendingCommands).some(
        (command) => command.threadId === threadId && command.type === "SendPrompt",
      )
    );
  };
  async function load() {
    const reply = await ws.requestHtmlDocument(props.artifact);
    const schema = reply.schema;
    if (
      !schema ||
      reply.artifact.kind !== "interactive" ||
      Object.values(schema.properties).some((p) => p.isSecret)
    )
      throw new Error();
    const draft =
      readOnlyReason() || currentHtmlRenderMode() === "source-only"
        ? undefined
        : await ws.openSurfaceDraft(target, baseRevision);
    return { html: reply.html, schema, draft };
  }
  const [content, setContent] = createSignal<Awaited<ReturnType<typeof load>>>();
  let disposed = false;
  onMount(() => {
    void load().then(
      (result) => {
        if (!disposed) setContent(result);
      },
      () => {
        if (!disposed) setLoadingError(true);
      },
    );
  });
  onCleanup(() => {
    disposed = true;
  });
  return (
    <Show
      when={content()}
      keyed
      fallback={
        <p role="status">
          {loadingError() ? tr("Could not load this surface.") : tr("Loading HTML…")}
        </p>
      }
    >
      {({ html, schema, draft }) => {
        const values = () => draft?.values() ?? {};
        const readOnly = () =>
          !!readOnlyReason() || !draft || !!draft.conflict() || draft.sending() || !!confirmation();
        const reason = (resubmit: boolean) => {
          if (currentHtmlRenderMode() !== "click")
            return tr("Only the source is available on this device.");
          if (readOnlyReason()) return readOnlyReason();
          if (!draft) return tr("Could not load this surface.");
          if (draft.conflict())
            return tr("The draft changed elsewhere. Your changes are still on this host.");
          if (draft.sending()) return tr("Submitting…");
          if (sent() && !resubmit) return tr("Submitted");
          if (busy())
            return tr("Wait for this conversation to finish or resolve the pending request.");
          if (store.state.threads[threadId]?.status === "archived") return tr("Read only");
          if (!validateElicitationResponse(schema, "accept", values()).ok)
            return tr("Check the required fields and values.");
          return "";
        };
        const review = (resubmit: boolean) => {
          if (readOnly() || reason(resubmit) || sent() !== resubmit) return;
          void draft?.flush();
          setSendError(false);
          setConfirmation({ values: values(), resubmit });
        };
        return (
          <>
            <IsolatedHtmlFrame
              id={id}
              title={title}
              html={html}
              interactive={{
                readOnly,
                values,
                draft: (next) => {
                  if (!readOnly() && isSurfaceValues(next, schema)) draft?.edit(next);
                },
                requestSubmit: () => review(false),
                stop: () => {
                  setConfirmation(undefined);
                  void draft?.flush();
                },
              }}
              controls={({ start, stop, running, mode }) => (
                <>
                  <div class="ap-surface-actions">
                    <span>{tr("Revision {p0}", { p0: String(revision) })}</span>
                    <Show when={sent()}>
                      <strong>{tr("Submitted")}</strong>
                    </Show>
                    <Show when={draft?.dirty()}>
                      <span>{tr("Unsaved changes")}</span>
                    </Show>
                    <Show when={mode() === "click"}>
                      <button
                        type="button"
                        class="ap-compare-button"
                        data-surface-start
                        onClick={() => (running() ? stop() : start())}
                      >
                        {running() ? tr("Stop surface") : tr("Run surface")}
                      </button>
                    </Show>
                    <button
                      class="ap-choose"
                      type="button"
                      data-surface-review
                      disabled={!running() || !!reason(sent())}
                      onClick={() => review(sent())}
                    >
                      {sent() ? tr("Resubmit") : tr("Review submission")}
                    </button>
                  </div>
                  <Show when={!running() && mode() === "click"}>
                    <p>
                      {tr(
                        "This HTML may communicate externally, including via WebRTC. It may send what you see or enter.",
                      )}
                    </p>
                  </Show>
                  <Show when={mode() === "source-only" || reason(sent())}>
                    <p role="status">
                      {mode() === "source-only"
                        ? tr("Only the source is available on this device.")
                        : reason(sent())}
                    </p>
                  </Show>
                  <Show when={draft?.conflict()}>
                    <button
                      type="button"
                      class="ap-compare-button"
                      onClick={() => {
                        draft?.discard();
                        props.close();
                      }}
                    >
                      {tr("Discard my changes and close")}
                    </button>
                  </Show>
                  <Show when={draft?.failed()}>
                    <button
                      type="button"
                      class="ap-compare-button"
                      onClick={() => void draft?.flush()}
                    >
                      {tr("Retry saving")}
                    </button>
                  </Show>
                  <Show when={sendError()}>
                    <p role="alert">{tr("Submission failed. Your input is preserved.")}</p>
                  </Show>
                </>
              )}
            />
            <Show when={confirmation()} keyed>
              {(fixed) => (
                <SurfaceSubmitDialog
                  title={title}
                  revision={revision}
                  values={fixed.values}
                  schema={schema}
                  resubmit={fixed.resubmit}
                  reason={reason(fixed.resubmit)}
                  onClose={() => setConfirmation(undefined)}
                  onSubmit={async () => {
                    if (
                      !draft ||
                      reason(fixed.resubmit) ||
                      fixed.values !== draft.values() ||
                      confirmation() !== fixed
                    )
                      return;
                    setConfirmation(undefined);
                    const ok = await draft.submit(fixed.resubmit);
                    setSendError(!ok);
                    if (ok) setSubmitted(true);
                  }}
                />
              )}
            </Show>
          </>
        );
      }}
    </Show>
  );
}
