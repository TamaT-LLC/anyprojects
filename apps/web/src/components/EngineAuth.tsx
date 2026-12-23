import type {
  EngineAuthAction,
  EngineAuthState,
  EngineAuthStatus,
  EngineId,
  EngineUsageSnapshot,
} from "@anyprojects/contracts";
import { Show } from "solid-js";
import { t as tr } from "../i18n/index.js";

const labels = {
  not_installed: "Not installed",
  login_required: "Sign-in required",
  authenticated: "Authenticated",
  reauth_required: "Sign in again",
  unknown: "Unable to verify",
} as const satisfies Record<EngineAuthState, string>;

export function EngineAuthBadge(props: { readonly auth: EngineAuthStatus }) {
  return (
    <span class="ap-auth-badge" data-auth-state={props.auth.state}>
      {tr(labels[props.auth.state])}
    </span>
  );
}

function guidance(engine: EngineId, auth: EngineAuthStatus) {
  switch (auth.nextAction) {
    case "login":
      if (engine === "grok")
        return tr("Sign in with the official Grok CLI on this host, then refresh.");
      return tr("Run {p0} on this host, then refresh.", {
        p0:
          engine === "antigravity"
            ? "agy acp --login"
            : engine === "claude"
              ? "claude auth login"
              : "codex login",
      });
    case "install":
      return tr("Install the CLI on this host and check its path.");
    case "check_profile":
      return tr("CODEX_HOME is missing. Check the directory on this host.");
    case "refresh":
      return tr("Check the CLI settings on this host and refresh.");
    case "none":
      return "";
  }
}

export function EngineAuthDetails(props: {
  readonly engine: EngineId;
  readonly actions?: EngineUsageSnapshot["authActions"];
  readonly request?: ((action: EngineAuthAction) => void) | undefined;
  readonly disabled?: boolean | undefined;
  readonly auth: EngineAuthStatus;
}) {
  return (
    <div class="ap-auth">
      <details>
        <summary>
          <EngineAuthBadge auth={props.auth} />
          <span>{tr("Profile storage")}</span>
        </summary>
        <code data-auth-profile="">{props.auth.profilePath}</code>
        <p>
          {tr(
            "When rebuilding the host or container, preserve this profile and the OS credential store. AnyProjects never imports credentials from other clients.",
          )}
        </p>
      </details>
      <Show when={props.request && props.auth.state !== "not_installed"}>
        <div class="ap-login-actions">
          <Show
            when={
              props.engine === "antigravity" &&
              props.actions?.login.includes(props.engine) &&
              props.auth.state !== "authenticated"
            }
          >
            <button
              type="button"
              data-engine-login={props.engine}
              disabled={props.disabled}
              onClick={() => props.request?.({ kind: "start", engine: "antigravity" })}
            >
              {tr("Sign in")}
            </button>
          </Show>
          <Show
            when={
              props.actions?.logout.includes(props.engine) && props.auth.state !== "login_required"
            }
          >
            <button
              type="button"
              data-engine-logout={props.engine}
              disabled={props.disabled}
              onClick={() => props.request?.({ kind: "logout", engine: props.engine })}
            >
              {tr("Sign out")}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!props.auth.checking && guidance(props.engine, props.auth)}>
        {(message) => <p>{message()}</p>}
      </Show>
    </div>
  );
}
