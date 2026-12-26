import { DEVICE_TOKEN_SCHEME } from "@anyprojects/contracts";
import { createMemo, createSignal, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { isPlausiblePairingToken, type RemoteAuthState } from "../remote-auth.js";
import { Button, Input } from "./ui/index.js";

export interface RemotePairingGateProps {
  readonly authState: Exclude<RemoteAuthState, "ok">;
  readonly hadToken: boolean;
  readonly onManageHosts?: (() => void) | undefined;
  readonly onSubmitToken: (token: string) => void;
}

export function describeRemoteAuthState(
  state: Exclude<RemoteAuthState, "ok">,
  hadToken: boolean,
): string {
  if (state === "remoteRevoked") {
    return tr(
      "This device's pairing token was revoked on the host. Ask the host to pair this device again and paste the new token.",
    );
  }
  return hadToken
    ? tr(
        "The daemon rejected this pairing token (unknown, expired, or revoked). Paste a valid token to reconnect.",
      )
    : tr(
        "This browser is connecting remotely. Paste the pairing token generated on the host (Remote tab → Pair New Device).",
      );
}

/**
 * Focused overlay shown when the daemon closes the WebSocket with 4401 / 4403. Rendered as an
 * overlay dialog so the three-pane shell (and its ARIA landmarks) stays mounted underneath.
 */
export function RemotePairingGate(props: RemotePairingGateProps) {
  const [token, setToken] = createSignal("");
  const tokenLooksValid = createMemo(() => isPlausiblePairingToken(token()));

  const handleSubmit = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!tokenLooksValid()) {
      return;
    }
    const value = token().trim();
    setToken("");
    props.onSubmitToken(value);
  };

  return (
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-(--bg-well)/85 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={tr("Remote Pairing Required")}
        data-remote-auth-state={props.authState}
        class="w-full max-w-md space-y-3 rounded-2xl border border-(--border-strong) bg-(--bg-canvas) p-5 shadow-2xl"
      >
        <div class="space-y-1">
          <h2 class="text-base font-semibold text-(--fg-default)">
            {props.authState === "remoteRevoked"
              ? tr("Device Access Revoked")
              : tr("Remote Pairing Required")}
          </h2>
          <p class="text-xs leading-relaxed text-(--fg-muted)">
            {describeRemoteAuthState(props.authState, props.hadToken)}
          </p>
        </div>
        <form onSubmit={handleSubmit} class="space-y-2">
          <Input
            type="password"
            autocomplete="off"
            spellcheck={false}
            aria-label={tr("Pairing Token")}
            placeholder={`${DEVICE_TOKEN_SCHEME}…`}
            value={token()}
            onInput={(ev) => setToken(ev.currentTarget.value)}
            class="w-full font-mono"
          />
          <Show when={token().trim().length > 0 && !tokenLooksValid()}>
            <p class="text-xs text-(--privileged-fg)">
              {tr("Pairing tokens start with")} {DEVICE_TOKEN_SCHEME} {tr("and contain no spaces.")}
            </p>
          </Show>
          <Button
            size="sm"
            type="submit"
            disabled={!tokenLooksValid()}
            variant="primary"
            class="w-full h-auto min-h-8 py-1 whitespace-normal"
          >
            {tr("Connect with Pairing Token")}
          </Button>
        </form>
        <Show when={props.onManageHosts}>
          {(manage) => (
            <Button
              size="sm"
              type="button"
              variant="ghost"
              class="shrink-0"
              onClick={() => manage()()}
            >
              {tr("Manage hosts")}
            </Button>
          )}
        </Show>
        <p class="text-xs text-(--fg-muted)">
          {tr(
            "The token is kept in memory for this tab only and is never saved to browser storage.",
          )}
        </p>
      </div>
    </div>
  );
}
