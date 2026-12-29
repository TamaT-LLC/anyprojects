import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import { type DaemonStatusSnapshot, isDaemonDrainReady } from "@anyprojects/contracts";
import { createEffect, createSignal, on, Show } from "solid-js";
import { getUpdateBridge } from "../desktop-bridge.js";
import { manualUpdateGuidance, updateErrorText } from "../desktop-update.js";
import { t as tr } from "../i18n/index.js";
import { formatDrainBannerText } from "../remote-auth.js";
import { Badge, Button } from "./ui/index.js";

export interface SystemStatusBarProps {
  readonly desktopUpdate?: DesktopUpdateStatus | null;
  readonly isRemoteSupervisor: boolean;
  readonly remoteDeviceName: string | null;
  readonly daemonStatus: DaemonStatusSnapshot | null;
  readonly isConnected: boolean;
  readonly canCancelDrain: boolean;
  readonly canForceInterrupt: boolean;
  readonly onCancelDrain: () => void;
  readonly onForceInterrupt: () => void;
}

/**
 * Top-of-window system bars (outside the three panes): the Remote Supervisor scope badge and the
 * Daemon Drain banner. Both are purely declarative; no timers.
 */
export function SystemStatusBar(props: SystemStatusBarProps) {
  const [requestError, setRequestError] = createSignal<string | null>(null);
  let requestId = 0;
  createEffect(
    on(
      () => props.desktopUpdate,
      (current, previous) => {
        if (
          current?.kind === "available" &&
          previous?.kind === "available" &&
          current.version === previous.version &&
          current.buildId === previous.buildId &&
          current.manualUpdate === previous.manualUpdate &&
          current.error === previous.error &&
          current.checking === previous.checking
        )
          return;
        requestId++;
        setRequestError(null);
      },
    ),
  );

  const startUpdate = async () => {
    const id = ++requestId;
    try {
      const result = await getUpdateBridge()?.drainAndInstallUpdate();
      if (id === requestId)
        setRequestError(result?.ok ? null : result?.message || "Could not start the update.");
    } catch (error) {
      if (id === requestId) setRequestError(error instanceof Error ? error.message : String(error));
    }
  };
  const lastError = () => {
    const update = props.desktopUpdate;
    return update?.kind === "available" &&
      (!update.manualUpdate || update.manualUpdate === "rollback_failed")
      ? requestError() || update.error
      : null;
  };
  const drainingStatus = () =>
    props.daemonStatus?.phase === "draining" ? props.daemonStatus : null;

  return (
    <>
      <Show when={props.isRemoteSupervisor}>
        <div
          role="status"
          aria-label={tr("Remote Supervisor Mode")}
          data-remote-supervisor="true"
          class="flex shrink-0 items-center justify-between gap-3 border-b border-(--privileged-border) bg-(--privileged-surface) px-4 py-1.5 text-xs text-(--privileged-fg)"
        >
          <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Badge
              tone="privileged"
              class="max-w-full shrink whitespace-normal break-words font-mono uppercase"
            >
              {tr("Remote Supervisor — Read & Approve/Deny Only")}
            </Badge>
            <span class="text-(--privileged-fg) wrap-anywhere">
              {props.remoteDeviceName
                ? tr("Paired device: {p0}. Prompts and project changes need a Full-scope token.", {
                    p0: props.remoteDeviceName,
                  })
                : tr("Prompts and project changes need a Full-scope token.")}
            </span>
          </div>
        </div>
      </Show>

      <Show
        when={
          (!drainingStatus() || props.desktopUpdate?.manualUpdate === "rollback_failed") &&
          props.desktopUpdate?.kind !== "none" &&
          props.desktopUpdate
        }
      >
        {(update) => (
          <div
            role="status"
            aria-label={tr("Desktop update")}
            data-tone={lastError() ? "caution" : "info"}
            data-desktop-update-state={update().kind}
            data-desktop-update-error={lastError() ? "true" : undefined}
            data-desktop-update-manual={update().manualUpdate}
            class={`flex min-w-0 shrink-0 items-center justify-between gap-3 border-b px-4 py-1.5 text-xs ${lastError() ? "border-(--privileged-border) bg-(--privileged-surface) text-(--privileged-fg)" : "border-(--accent-border) bg-(--accent-surface) text-(--accent-fg)"}`}
          >
            <div class="min-w-0 wrap-anywhere">
              <span>
                {update().kind === "available" &&
                !update().manualUpdate &&
                update().source === "local_bundle"
                  ? tr("New local AnyProjects.app build detected on disk")
                  : updateProgress(update())}
              </span>
              <Show when={lastError()}>
                {(message) => (
                  <p class="mt-0.5 max-h-28 overflow-y-auto text-(--privileged-fg)">
                    {tr("Last update error: {p0}", { p0: updateErrorText(message()) })}
                  </p>
                )}
              </Show>
            </div>
            <Show when={update().kind === "available" && !update().manualUpdate}>
              <Button
                size="sm"
                type="button"
                variant={lastError() ? "secondary" : "primary"}
                class="shrink-0"
                disabled={update().checking}
                title={tr("Drains active turns before restarting")}
                onClick={startUpdate}
              >
                {lastError()
                  ? tr("Retry")
                  : update().source === "local_bundle"
                    ? tr("Apply & Restart")
                    : tr("Update & Restart")}
              </Button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={drainingStatus()}>
        {(status) => {
          const ready = () => isDaemonDrainReady(status());
          return (
            <div
              role="status"
              aria-label={tr("Daemon Drain Banner")}
              data-daemon-draining="true"
              data-drain-ready={ready() ? "true" : "false"}
              class={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5 text-xs ${
                ready()
                  ? "border-(--success-border) bg-(--success-surface) text-(--success-fg)"
                  : "border-(--accent-border) bg-(--accent-surface) text-(--accent-fg)"
              }`}
            >
              <div class="flex min-w-0 items-center gap-2">
                <Badge tone={ready() ? "success" : "accent"} class="shrink-0 font-mono uppercase">
                  {tr("Draining")}
                </Badge>
                <span data-drain-text="true" class="truncate">
                  {formatDrainBannerText(status())}
                </span>
                <Show when={status().pendingUpdateVersion}>
                  {(version) => (
                    <span class="hidden shrink-0 font-mono text-xs opacity-80 md:inline">
                      {tr("update v")}
                      {version()}
                    </span>
                  )}
                </Show>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <Button
                  size="sm"
                  type="button"
                  aria-label={tr("Cancel Drain")}
                  disabled={!props.isConnected || !props.canCancelDrain}
                  onClick={() => props.onCancelDrain()}
                  class="shrink-0"
                >
                  {tr("Cancel Drain")}
                </Button>
                <Show when={!ready()}>
                  <Button
                    size="sm"
                    type="button"
                    aria-label={tr("Force Interrupt Turns")}
                    disabled={!props.isConnected || !props.canForceInterrupt}
                    onClick={() => props.onForceInterrupt()}
                    variant="danger"
                    class="shrink-0"
                  >
                    {tr("Force Interrupt Turns")}
                  </Button>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>
    </>
  );
}

function updateProgress(update: DesktopUpdateStatus) {
  const guidance = manualUpdateGuidance(update);
  if (guidance) return guidance;
  if (update.kind === "in_progress") {
    const stage = update.stage.replaceAll("_", " ");
    return tr("Updating AnyProjects · {p0}…", {
      p0:
        stage === "idle" ||
        stage === "validating" ||
        stage === "draining" ||
        stage === "shutting down" ||
        stage === "applying" ||
        stage === "restarting" ||
        stage === "verifying" ||
        stage === "rolling back" ||
        stage === "recovering"
          ? tr(stage)
          : stage,
    });
  }
  return update.kind === "available"
    ? tr("AnyProjects v{p0} is ready to install", { p0: update.version })
    : "";
}
