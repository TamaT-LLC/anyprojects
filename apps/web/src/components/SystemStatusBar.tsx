import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import { type DaemonStatusSnapshot, isDaemonDrainReady } from "@anyprojects/contracts";
import { Show } from "solid-js";
import { getUpdateBridge } from "../desktop-bridge.js";
import { formatDrainBannerText } from "../remote-auth.js";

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
  const drainingStatus = () =>
    props.daemonStatus?.phase === "draining" ? props.daemonStatus : null;

  return (
    <>
      <Show when={props.isRemoteSupervisor}>
        <div
          role="status"
          aria-label="Remote Supervisor Mode"
          data-remote-supervisor="true"
          class="flex shrink-0 items-center justify-between gap-3 border-b border-amber-500/35 bg-amber-950/45 px-4 py-1.5 text-[12px] text-amber-100"
        >
          <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span class="rounded bg-amber-500/25 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-200">
              Remote Supervisor — Read &amp; Approve/Deny Only
            </span>
            <span class="text-amber-200/90 wrap-anywhere">
              {props.remoteDeviceName
                ? `Paired device: ${props.remoteDeviceName}. Prompts and project changes need a Full-scope token.`
                : "Prompts and project changes need a Full-scope token."}
            </span>
          </div>
        </div>
      </Show>

      <Show when={!drainingStatus() && props.desktopUpdate?.kind !== "none" && props.desktopUpdate}>
        {(update) => (
          <div
            role="status"
            aria-label="Desktop update"
            class="flex shrink-0 items-center justify-between gap-3 border-b border-sky-500/30 bg-sky-950/45 px-4 py-1.5 text-xs text-sky-100"
          >
            <Show when={update().kind === "available"} fallback={updateProgress(update())}>
              <span>
                {update().source === "local_bundle"
                  ? "New local AnyProjects.app build detected on disk"
                  : updateProgress(update())}
              </span>
              <button
                type="button"
                class="rounded-md bg-sky-200 px-3 py-1 font-medium text-sky-950 disabled:opacity-50"
                disabled={update().checking}
                title="Drains active turns before restarting"
                onClick={() => void getUpdateBridge()?.drainAndInstallUpdate()}
              >
                {update().source === "local_bundle" ? "Apply & Restart" : "Update & Restart"}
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
              aria-label="Daemon Drain Banner"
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
                  Draining
                </span>
                <span data-drain-text="true" class="truncate">
                  {formatDrainBannerText(status())}
                </span>
                <Show when={status().pendingUpdateVersion}>
                  {(version) => (
                    <span class="hidden shrink-0 font-mono text-[10.5px] opacity-80 md:inline">
                      update v{version()}
                    </span>
                  )}
                </Show>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Cancel Drain"
                  disabled={!props.isConnected || !props.canCancelDrain}
                  onClick={() => props.onCancelDrain()}
                  class="rounded-md border border-zinc-600 bg-zinc-800/80 px-2.5 py-1 text-[11.5px] font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
                >
                  Cancel Drain
                </button>
                <Show when={!ready()}>
                  <button
                    type="button"
                    aria-label="Force Interrupt Turns"
                    disabled={!props.isConnected || !props.canForceInterrupt}
                    onClick={() => props.onForceInterrupt()}
                    class="rounded-md border border-rose-500/45 bg-rose-500/15 px-2.5 py-1 text-[11.5px] font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                  >
                    Force Interrupt Turns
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

function updateProgress(update: DesktopUpdateStatus) {
  if (update.kind === "in_progress")
    return `Updating AnyProjects · ${update.stage.replaceAll("_", " ")}…`;
  return update.kind === "available" ? `AnyProjects v${update.version} is ready to install` : "";
}
