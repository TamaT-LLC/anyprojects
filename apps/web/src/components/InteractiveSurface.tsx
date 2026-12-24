import {
  type ElicitationResponseContent,
  type HtmlArtifactSummary,
  isSurfaceValues,
  validateElicitationResponse,
} from "@anyprojects/contracts";
import { createMemo, createSignal, ErrorBoundary, For, onCleanup, onMount, Show } from "solid-js";
import type { HostRuntime } from "../host-runtime.js";
import { t as tr } from "../i18n/index.js";
import { IsolatedHtmlFrame } from "./IsolatedHtmlFrame.js";
import { currentHtmlRenderMode } from "./isolated-html.js";
import { SurfaceSubmitDialog } from "./SurfaceSubmitDialog.js";

type SyncAction = "review" | "stop" | "close";

interface SurfaceProps {
  runtime: HostRuntime;
  artifact: HtmlArtifactSummary;
  close: () => void;
}

export function InteractiveSurface(props: SurfaceProps) {
  const { ws, store } = props.runtime;
  const { threadId, surfaceId, revision } = props.artifact;
  if (!surfaceId || !revision) return null;
  let closeRunningFrame: (() => void) | undefined;
  const latestTurn = () => store.state.turns[store.state.latestTurnIdByThread[threadId] ?? ""];
  const readOnlyReason = createMemo(() => {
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
  });
  const ready = () =>
    props.runtime.foreground() &&
    props.runtime.isConnected() &&
    ws.surfaceVisible() &&
    ws.isMobileWorkspaceCurrent() &&
    store.state.loadedProjectId === props.artifact.projectId;
  // 旧版の編集を再開できなくても、同じホスト・会話・画面に残った変更は破棄できる。
  const pending = () =>
    ws
      .unsavedSurfaceDrafts(threadId, surfaceId)
      .filter(
        (draft) =>
          draft.baseRevision < revision ||
          (draft.baseRevision === revision &&
            (draft.conflict() ||
              draft.failed() ||
              readOnlyReason() ||
              !ready() ||
              currentHtmlRenderMode() === "source-only")),
      );
  return (
    <section
      class="ap-surface-pane ap-scroll"
      aria-label={tr("Interactive surface")}
      data-surface-pane={props.artifact.id}
    >
      <header>
        <strong>{props.artifact.title}</strong>
        <button
          class="ap-compare-button"
          type="button"
          onClick={() => (closeRunningFrame ?? props.close)()}
        >
          {tr("Close")}
        </button>
      </header>
      <For each={pending()}>
        {(draft) => (
          <div class="ap-surface-actions">
            <span role="status">
              {tr("Revision {p0} has unsaved changes.", { p0: String(draft.baseRevision) })}
            </span>
            <button
              type="button"
              class="ap-compare-button"
              data-discard-surface-draft={draft.baseRevision}
              onClick={() => {
                draft.discard();
                if (draft.baseRevision === revision) props.close();
              }}
            >
              {draft.baseRevision === revision
                ? tr("Discard my changes and close")
                : tr("Discard changes")}
            </button>
          </div>
        )}
      </For>
      <ErrorBoundary fallback={<p role="alert">{tr("Could not load this surface.")}</p>}>
        <Show
          when={ready() && (readOnlyReason() ? "view" : "edit")}
          keyed
          fallback={<p role="status">{tr("Waiting for the workspace to reconnect.")}</p>}
        >
          {(access) => (
            <SurfaceBody
              {...props}
              editable={access === "edit"}
              readOnlyReason={readOnlyReason}
              bindClose={(close) => {
                closeRunningFrame = close;
              }}
            />
          )}
        </Show>
      </ErrorBoundary>
    </section>
  );
}

// 閲覧・編集の切替で古い子と読み込みを破棄し、再取得後も明示的な起動を待つ。
function SurfaceBody(
  props: SurfaceProps & {
    editable: boolean;
    readOnlyReason: () => string;
    bindClose: (close: (() => void) | undefined) => void;
  },
) {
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
  const [invalidDraftError, setInvalidDraftError] = createSignal(false);
  const [frameStatus, setFrameStatus] = createSignal<
    "stopped" | "waiting" | "ready" | "timeout" | "restoreError"
  >("stopped");
  const [syncing, setSyncing] = createSignal<SyncAction>();
  const [submitted, setSubmitted] = createSignal(false);
  const sent = () => submitted() || props.artifact.submittedRevision === revision;
  const latestTurn = () => store.state.turns[store.state.latestTurnIdByThread[threadId] ?? ""];
  const readOnlyReason = props.readOnlyReason;
  const busy = () => {
    const status = store.state.threads[threadId]?.status;
    return (
      status === "running" ||
      status === "awaiting_permission" ||
      Object.values(store.state.elicitations).some(
        (item) =>
          item.threadId === threadId && item.status === "pending" && item.delivery === "sync",
      ) ||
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
      disposed || !props.editable || readOnlyReason() || currentHtmlRenderMode() === "source-only"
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
    props.bindClose(undefined);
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
          !!readOnlyReason() ||
          !draft ||
          frameStatus() === "restoreError" ||
          !!draft.conflict() ||
          draft.sending() ||
          !!confirmation();
        const reason = (resubmit: boolean) => {
          if (currentHtmlRenderMode() !== "click")
            return tr("Only the source is available on this device.");
          if (readOnlyReason()) return readOnlyReason();
          if (!draft || frameStatus() === "restoreError")
            return tr("Could not restore the surface draft.");
          if (frameStatus() === "waiting") return tr("Waiting for the surface to be ready.");
          if (draft.conflict())
            return tr("The draft changed elsewhere. Your changes are still on this host.");
          if (invalidDraftError())
            return tr("The surface sent invalid input. Correct the fields before submitting.");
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
              onStarting={() => setFrameStatus("waiting")}
              interactive={{
                readOnly,
                values,
                onRestore: (ok) => setFrameStatus(ok ? "ready" : "restoreError"),
                draft: (next) => {
                  if (readOnly()) return;
                  if (!isSurfaceValues(next, schema)) {
                    setInvalidDraftError(true);
                    return;
                  }
                  draft?.edit(next);
                  setInvalidDraftError(false);
                  setFrameStatus("ready");
                },
                invalidDraft: () => setInvalidDraftError(true),
                requestSubmit: () => review(false),
                stop: () => {
                  setConfirmation(undefined);
                  setInvalidDraftError(false);
                  setFrameStatus("stopped");
                  setSyncing(undefined);
                  void draft?.flush();
                },
              }}
              controls={({ start, stop, running, mode, flushDraft }) => {
                const sync = (action: SyncAction) => {
                  // 同期中に閉じる操作があれば、同じ応答を待ち、確認画面は開かない。
                  if (syncing()) {
                    if (action === "close") setSyncing("close");
                    return;
                  }
                  const resubmit = sent();
                  setSyncing(action);
                  flushDraft((ok) => {
                    const pending = syncing();
                    setSyncing(undefined);
                    // 応答不能でも明示的な停止は可能にし、閉じる場合は再試行を促す。
                    if (pending === "stop") return stop();
                    if (!ok) {
                      setFrameStatus("timeout");
                      return;
                    }
                    setFrameStatus("ready");
                    if (pending === "review") review(resubmit);
                    if (pending === "close") {
                      stop();
                      props.close();
                    }
                  });
                };
                props.bindClose(() => {
                  if (!running() || frameStatus() === "waiting" || frameStatus() === "restoreError")
                    return props.close();
                  sync("close");
                });
                return (
                  <>
                    <div class="ap-surface-actions">
                      <span>{tr("Revision {p0}", { p0: String(revision) })}</span>
                      <Show when={sent()}>
                        <strong>{tr("Submitted")}</strong>
                      </Show>
                      <Show when={mode() === "click"}>
                        <button
                          type="button"
                          class="ap-compare-button"
                          data-surface-start
                          disabled={!!syncing()}
                          onClick={() => (running() ? sync("stop") : start())}
                        >
                          {running() ? tr("Stop surface") : tr("Run surface")}
                        </button>
                      </Show>
                      <button
                        class="ap-choose"
                        type="button"
                        data-surface-review
                        disabled={!running() || !!syncing() || !!reason(sent())}
                        onClick={() => {
                          if (running() && !reason(sent())) sync("review");
                        }}
                      >
                        {sent() ? tr("Resubmit") : tr("Review submission")}
                      </button>
                      <Show when={draft?.dirty()}>
                        <span>{tr("Unsaved changes")}</span>
                      </Show>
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
                    <Show when={frameStatus() === "timeout"}>
                      <p role="alert">
                        {tr(
                          "The surface did not respond. Retry or stop it to use the last received values.",
                        )}
                      </p>
                    </Show>
                  </>
                );
              }}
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
