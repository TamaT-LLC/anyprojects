import { ErrorBoundary, type JSX, Show, Suspense } from "solid-js";
import { t as tr } from "../i18n/index.js";

export function PanelLoadingFallback(props: { readonly label: string }) {
  return (
    <p role="status" class="py-4 text-center text-xs ap-ink-muted">
      {props.label}
    </p>
  );
}

function describePanelLoadError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return err;
  }
  return tr("The panel bundle failed to load. Retry or reload the page.");
}

export function PanelErrorBoundary(props: {
  readonly title?: string;
  readonly modal?: boolean;
  readonly onDismiss?: () => void;
  readonly children: JSX.Element;
}) {
  return (
    <ErrorBoundary
      fallback={(err, reset) => {
        const card = (
          <div
            role="alert"
            class={
              props.modal
                ? "w-full max-w-md space-y-2.5 rounded-2xl border ap-line-danger ap-fill-well p-4 text-xs ap-ink-danger shadow-2xl"
                : "space-y-2 rounded-xl border ap-line-danger ap-fill-danger-surface p-3 text-xs ap-ink-danger"
            }
          >
            <p class="font-medium">{props.title ?? tr("Couldn't load this panel.")}</p>
            <p class="break-words ap-ink-danger">{describePanelLoadError(err)}</p>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="ap-small" onClick={reset}>
                {tr("Retry")}
              </button>
              <button type="button" class="ap-small" onClick={() => globalThis.location?.reload()}>
                {tr("Reload page")}
              </button>
              <Show when={props.onDismiss}>
                {(dismiss) => (
                  <button type="button" class="ap-small" onClick={() => dismiss()()}>
                    {tr("Close")}
                  </button>
                )}
              </Show>
            </div>
          </div>
        );

        if (props.modal) {
          return (
            <div class="fixed inset-0 z-50 flex items-center justify-center ap-fill-well-dim p-4">
              {card}
            </div>
          );
        }
        return card;
      }}
    >
      {props.children}
    </ErrorBoundary>
  );
}

export function LazyPanelBoundary(props: {
  readonly label?: string;
  readonly title?: string;
  readonly modal?: boolean;
  readonly onDismiss?: () => void;
  readonly children: JSX.Element;
}) {
  return (
    <PanelErrorBoundary
      {...(props.title !== undefined ? { title: props.title } : {})}
      {...(props.modal !== undefined ? { modal: props.modal } : {})}
      {...(props.onDismiss !== undefined ? { onDismiss: props.onDismiss } : {})}
    >
      <Suspense
        fallback={
          props.label !== undefined ? <PanelLoadingFallback label={props.label} /> : undefined
        }
      >
        {props.children}
      </Suspense>
    </PanelErrorBoundary>
  );
}
