import { Show } from "solid-js";

export interface MobileSyncNoticeState {
  readonly transportConnected: boolean;
  readonly lastConfirmedAt: number | null;
}

export function MobileSyncNotice(props: {
  readonly state: MobileSyncNoticeState;
  readonly onReconnect?: (() => void) | undefined;
}) {
  const time = () => {
    const stamp = props.state.lastConfirmedAt;
    return stamp === null
      ? null
      : new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(stamp);
  };
  return (
    <div
      role="status"
      data-mobile-sync-notice={props.state.transportConnected ? "syncing" : "disconnected"}
      class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 bg-(--privileged-surface) px-3 py-2 text-xs text-(--privileged-fg)"
    >
      <span>
        {props.state.transportConnected ? "Syncing latest state…" : "Not connected"}
        <Show when={time()}>{(value) => <> · Last confirmed {value()}</>}</Show>
      </span>
      <Show when={!props.state.transportConnected && props.onReconnect}>
        <button type="button" class="ap-link min-h-7" onClick={props.onReconnect}>
          Reconnect
        </button>
      </Show>
    </div>
  );
}
