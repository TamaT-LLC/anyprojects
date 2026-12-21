import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import { type DaemonStatusSnapshot, isDaemonDrainReady } from "@anyprojects/contracts";
import { Show } from "solid-js";
import { getUpdateBridge } from "../desktop-bridge.js";
import { t as tr } from "../i18n/index.js";
import { formatDrainBannerText } from "../remote-auth.js";

type DisplayUpdate = DesktopUpdateStatus & {
  readonly manualUpdate?: "apt" | "readonly" | "signature";
};

export interface SystemStatusBarProps {
  readonly desktopUpdate?: DisplayUpdate | null;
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
  const drainingStatus = () =>
    props.daemonStatus?.phase === "draining" ? props.daemonStatus : null;

  return (
    <>
      <Show when={props.isRemoteSupervisor}>
        <div
          role="status"
          aria-label={tr("Remote Supervisor Mode")}
          data-remote-supervisor="true"
          class="flex shrink-0 items-center justify-between gap-3 border-b border-amber-500/35 bg-amber-950/45 px-4 py-1.5 text-[12px] text-amber-100"
        >
          <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span class="rounded bg-amber-500/25 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-200">
              {tr("Remote Supervisor — Read & Approve/Deny Only")}
            </span>
            <span class="text-amber-200/90 wrap-anywhere">
              {props.remoteDeviceName
                ? tr("Paired device: {p0}. Prompts and project changes need a Full-scope token.", {
                    p0: props.remoteDeviceName,
                  })
                : tr("Prompts and project changes need a Full-scope token.")}
            </span>
          </div>
        </div>
      </Show>

      <Show when={!drainingStatus() && props.desktopUpdate?.kind !== "none" && props.desktopUpdate}>
        {(update) => (
          <div
            role="status"
            aria-label={tr("Desktop update")}
            class="flex shrink-0 items-center justify-between gap-3 border-b border-sky-500/30 bg-sky-950/45 px-4 py-1.5 text-xs text-sky-100"
          >
            <Show
              when={update().kind === "available" && !update().manualUpdate}
              fallback={updateProgress(update())}
            >
              <span>
                {update().source === "local_bundle"
                  ? tr("New local AnyProjects.app build detected on disk")
                  : updateProgress(update())}
              </span>
              <button
                type="button"
                class="rounded-md bg-sky-200 px-3 py-1 font-medium text-sky-950 disabled:opacity-50"
                disabled={update().checking}
                title={tr("Drains active turns before restarting")}
                onClick={() => void getUpdateBridge()?.drainAndInstallUpdate()}
              >
                {update().source === "local_bundle"
                  ? tr("Apply & Restart")
                  : tr("Update & Restart")}
              </button>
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
              class={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5 text-[12px] ${
                ready()
                  ? "border-emerald-500/35 bg-emerald-950/45 text-emerald-100"
                  : "border-sky-500/35 bg-sky-950/45 text-sky-100"
              }`}
            >
              <div class="flex min-w-0 items-center gap-2">
                <span
                  class={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                    ready() ? "bg-emerald-500/25 text-emerald-200" : "bg-sky-500/25 text-sky-200"
                  }`}
                >
                  {tr("Draining")}
                </span>
                <span data-drain-text="true" class="truncate">
                  {formatDrainBannerText(status())}
                </span>
                <Show when={status().pendingUpdateVersion}>
                  {(version) => (
                    <span class="hidden shrink-0 font-mono text-[10.5px] opacity-80 md:inline">
                      {tr("update v")}
                      {version()}
                    </span>
                  )}
                </Show>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label={tr("Cancel Drain")}
                  disabled={!props.isConnected || !props.canCancelDrain}
                  onClick={() => props.onCancelDrain()}
                  class="rounded-md border border-zinc-600 bg-zinc-800/80 px-2.5 py-1 text-[11.5px] font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
                >
                  {tr("Cancel Drain")}
                </button>
                <Show when={!ready()}>
                  <button
                    type="button"
                    aria-label={tr("Force Interrupt Turns")}
                    disabled={!props.isConnected || !props.canForceInterrupt}
                    onClick={() => props.onForceInterrupt()}
                    class="rounded-md border border-rose-500/45 bg-rose-500/15 px-2.5 py-1 text-[11.5px] font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                  >
                    {tr("Force Interrupt Turns")}
                  </button>
                </Show>
              </div>
            </div>
          );
        }}
      </Show>
    </>
  );
}

function updateProgress(update: DisplayUpdate) {
  if (update.kind === "available" && update.manualUpdate) {
    const args = { p0: update.version };
    if (update.manualUpdate === "apt")
      return tr("AnyProjects v{p0} is available. Update with apt or install the new .deb.", args);
    if (update.manualUpdate === "readonly")
      return tr(
        "AnyProjects v{p0} is available. This installation is read-only. Update manually.",
        args,
      );
    return tr(
      "AnyProjects v{p0} is available. The signature could not be verified. Download and verify the release manually.",
      args,
    );
  }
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
