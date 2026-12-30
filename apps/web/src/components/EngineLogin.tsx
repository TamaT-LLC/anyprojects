import {
  ENGINE_LOGIN,
  type EngineAuthAction,
  type EngineAuthFailure,
  type EngineLoginView,
  isEngineAuthorizationUrl,
  isEngineUserCode,
  isValidEngineInput,
  supportsEngineLogin,
} from "@anyprojects/contracts";
import { createSignal, onCleanup, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { ENGINE_META } from "./EngineBadge.js";

const errors = {
  invalid_account_label:
    "Use 1–48 characters without email addresses, paths or control characters.",
  account_limit_reached: "Each engine can have up to 8 accounts, including Default.",
  account_not_found: "This account is unavailable. Refresh the account list.",
  account_update_failed: "Could not update the account. Check the profile directory on this host.",

  forbidden: "Sign-in changes are unavailable on this connection.",
  unsupported: "This host does not support this action.",
  in_progress: "An authentication operation is already in progress.",
  engine_busy: "Wait for the engine to finish its turn and try again.",
  daemon_draining: "The host is shutting down.",
  binary_unresolved: "The host could not start the CLI.",
  profile_dir_missing: "CODEX_HOME is missing. Check the directory on this host.",
  unexpected_output: "The CLI returned an invalid sign-in link or code.",
  process_exited: "The sign-in process stopped.",
  not_authenticated: "The engine still requires sign-in.",
  input_unavailable: "Unable to submit. Reopen usage to check the sign-in session.",
  logout_failed: "Could not confirm sign-out. Refresh the status.",
} as const satisfies Record<EngineAuthFailure, string>;

export function loginError(failure: EngineAuthFailure) {
  return tr(errors[failure]);
}

export function takeEngineInput(input: HTMLInputElement) {
  const value = input.value.trim();
  input.value = "";
  return isValidEngineInput(value) ? value : null;
}

function CopyButton(props: { value: string; code?: boolean }) {
  const [status, setStatus] = createSignal<"ready" | "copied" | "failed">("ready");
  return (
    <>
      <button
        type="button"
        data-login-copy={props.code ? undefined : ""}
        data-login-copy-code={props.code ? "" : undefined}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(props.value);
            setStatus("copied");
          } catch {
            setStatus("failed");
          }
        }}
      >
        {status() === "copied" ? tr("Copied") : props.code ? tr("Copy code") : tr("Copy link")}
      </button>
      <Show when={status() === "failed"}>
        <span role="alert">
          {props.code ? tr("Unable to copy the code.") : tr("Unable to copy the link.")}
        </span>
      </Show>
    </>
  );
}

export function engineLoginKey(hostId: string, sessionId: string) {
  return JSON.stringify([hostId, sessionId]);
}

export function EngineLogin(props: {
  hostId: string;
  hostLabel?: string | undefined;
  currentKey: () => string | null;
  session: EngineLoginView;
  ready: boolean;
  pending: boolean;
  request: (action: EngineAuthAction) => void;
  dismiss: () => void;
}) {
  let input: HTMLInputElement | undefined;
  const [invalid, setInvalid] = createSignal(false);
  const session = props.session;
  const key = engineLoginKey(props.hostId, session.sessionId);
  let mounted = true;
  const current = () => mounted && key === props.currentKey();
  const waiting = session.state === "awaiting_input" || session.state === "awaiting_browser";
  const inputMode = session.state === "awaiting_input";
  const code =
    session.engine === "codex" && isEngineUserCode(session.userCode) ? session.userCode : null;
  const url =
    waiting &&
    supportsEngineLogin(session.engine) &&
    ENGINE_LOGIN[session.engine] === (inputMode ? "input" : "browser") &&
    (session.engine !== "codex" || code) &&
    isEngineAuthorizationUrl(session.engine, session.authorizationUrl)
      ? session.authorizationUrl
      : null;
  const active = waiting || session.state === "starting" || session.state === "submitting";
  onCleanup(() => {
    mounted = false;
    if (input) input.value = "";
  });
  const submit = () => {
    if (!current() || !input || props.pending || !props.ready) return;
    const value = takeEngineInput(input);
    setInvalid(!value);
    if (value && current())
      props.request({ kind: "submit", sessionId: session.sessionId, input: value });
  };
  return (
    <section class="ap-usage-card ap-login" data-login-state={session.state}>
      <strong>
        <Show when={props.hostLabel}>{(name) => <>{name()} · </>}</Show>
        {tr("Sign in to {p0}", { p0: ENGINE_META[session.engine].label })}
      </strong>
      <div>
        {tr("Host: {p0}", { p0: session.hostName })}
        <br />
        {tr("Requested by: {p0}", {
          p0: session.requestedBy === "local" ? tr("Local") : session.requestedBy,
        })}
      </div>
      <Show when={active && session.engine === "codex"}>
        <div>{tr("New Codex turns will wait until sign-in ends.")}</div>
      </Show>
      <Show when={waiting}>
        <Show when={url} fallback={<p role="alert">{loginError("unexpected_output")}</p>}>
          {(link) => (
            <>
              <div class="ap-login-actions">
                <a
                  data-login-open=""
                  href={link()}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerpolicy="no-referrer"
                >
                  {tr("Open sign-in page")}
                </a>
                <CopyButton value={link()} />
              </div>
              <Show when={code}>
                {(value) => (
                  <div>
                    {tr(
                      "Use this code only for a sign-in you started. Never share it with anyone.",
                    )}
                    <div class="ap-login-actions">
                      <code data-login-code="">{value()}</code>
                      <CopyButton value={value()} code />
                    </div>
                  </div>
                )}
              </Show>
              <Show when={inputMode}>
                <label>
                  {tr("Authorization code or redirect URL")}
                  <input
                    ref={input}
                    type="password"
                    data-login-input=""
                    autocomplete="off"
                    autocorrect="off"
                    autocapitalize="off"
                    spellcheck={false}
                    disabled={props.pending}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.isComposing) {
                        event.preventDefault();
                        submit();
                      }
                    }}
                  />
                </label>
                <div>{tr("Sent once to the host CLI. Never paste this in chat.")}</div>
                <Show when={!props.ready}>
                  <p role="alert" data-login-offline="">
                    {tr("Not sent. Wait for the host to reconnect and sync before sending.")}
                  </p>
                </Show>
                <Show when={invalid()}>
                  <p role="alert">{tr("Enter a code or URL without spaces.")}</p>
                </Show>
              </Show>
            </>
          )}
        </Show>
      </Show>
      <div role="status">
        <Show when={session.state === "starting"}>{tr("Starting sign-in…")}</Show>
        <Show when={session.state === "submitting"}>{tr("Checking sign-in…")}</Show>
        <Show when={session.state === "succeeded"}>
          {session.verified ? tr("Signed in.") : tr("Sign-in finished. Refresh to verify.")}
        </Show>
        <Show when={session.state === "timed_out"}>{tr("Sign-in timed out.")}</Show>
        <Show when={session.state === "cancelled"}>{tr("Sign-in cancelled.")}</Show>
        <Show when={session.failure}>{(failure) => loginError(failure())}</Show>
      </div>
      <div class="ap-login-actions">
        <Show when={url && inputMode}>
          <button
            type="button"
            data-login-submit=""
            disabled={props.pending || !props.ready}
            onClick={submit}
          >
            {tr("Send")}
          </button>
        </Show>
        <Show
          when={active}
          fallback={
            <button
              type="button"
              onClick={() => {
                if (current()) props.dismiss();
              }}
            >
              {tr("Done")}
            </button>
          }
        >
          <button
            type="button"
            data-login-cancel=""
            disabled={props.pending || !props.ready || session.committed}
            onClick={() => {
              if (current() && props.ready && !props.pending && !session.committed)
                props.request({ kind: "cancel", sessionId: session.sessionId });
            }}
          >
            {tr("Cancel")}
          </button>
        </Show>
      </div>
    </section>
  );
}
