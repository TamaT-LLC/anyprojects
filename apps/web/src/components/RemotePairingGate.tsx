import { DEVICE_TOKEN_SCHEME } from "@anyprojects/contracts";
import { createMemo, createSignal, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { isPlausiblePairingToken, type RemoteAuthState } from "../remote-auth.js";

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
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/85 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={tr("Remote Pairing Required")}
        data-remote-auth-state={props.authState}
        class="w-full max-w-md space-y-3 rounded-2xl border border-zinc-700 bg-zinc-900 p-5 shadow-2xl"
      >
        <div class="space-y-1">
          <h2 class="text-[15px] font-semibold text-zinc-50">
            {props.authState === "remoteRevoked"
              ? tr("Device Access Revoked")
              : tr("Remote Pairing Required")}
          </h2>
          <p class="text-[12px] leading-relaxed text-zinc-400">
            {describeRemoteAuthState(props.authState, props.hadToken)}
          </p>
        </div>
        <form onSubmit={handleSubmit} class="space-y-2">
          <input
            type="password"
            autocomplete="off"
            spellcheck={false}
            aria-label={tr("Pairing Token")}
            placeholder={`${DEVICE_TOKEN_SCHEME}…`}
            value={token()}
            onInput={(ev) => setToken(ev.currentTarget.value)}
            class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-[12.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500"
          />
          <Show when={token().trim().length > 0 && !tokenLooksValid()}>
            <p class="text-[11px] text-amber-300">
              {tr("Pairing tokens start with")} {DEVICE_TOKEN_SCHEME} {tr("and contain no spaces.")}
            </p>
          </Show>
          <button
            type="submit"
            disabled={!tokenLooksValid()}
            class="w-full rounded-lg bg-sky-600 px-3 py-2 text-[12.5px] font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
          >
            {tr("Connect with Pairing Token")}
          </button>
        </form>
        <Show when={props.onManageHosts}>
          {(manage) => (
            <button type="button" class="text-sm text-sky-300 underline" onClick={() => manage()()}>
              {tr("Manage hosts")}
            </button>
          )}
        </Show>
        <p class="text-[10.5px] text-zinc-500">
          {tr(
            "The token is kept in memory for this tab only and is never saved to browser storage.",
          )}
        </p>
      </div>
    </div>
  );
}
