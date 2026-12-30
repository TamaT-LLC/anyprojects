import {
  ENGINE_ACCOUNT_LIMIT,
  type EngineAccountsState,
  type EngineAuthAction,
  type EngineAuthState,
  type EngineAuthStatus,
  type EngineId,
  type EngineUsageSnapshot,
  isEngineAccountLabel,
  supportsEngineLogin,
} from "@anyprojects/contracts";
import { createSignal, For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";
import { Badge, Button, Input } from "./ui/index.js";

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

interface AccountProps {
  readonly engine: EngineId;
  readonly accounts: EngineAccountsState;
  readonly disabled: boolean | undefined;
  readonly request: ((action: EngineAuthAction) => void) | undefined;
}

function AccountSwitcher(props: AccountProps) {
  const [editing, setEditing] = createSignal<string>();
  const [label, setLabel] = createSignal("");
  const active = () => props.accounts.accounts.find((a) => a.id === props.accounts.activeAccountId);
  const edit = (id: string, value: string) => {
    setLabel(value);
    setEditing(id);
  };
  const submit = () => {
    const id = editing();
    const value = label().trim();
    if (!id || props.disabled || !isEngineAccountLabel(value)) return;
    if (id === "add")
      props.request?.({ kind: "create_account", engine: props.engine, label: value });
    else if (active()?.id === id)
      props.request?.({
        kind: "rename_account",
        engine: props.engine,
        accountId: id,
        label: value,
      });
    setEditing(undefined);
  };
  const remove = () => {
    const account = active();
    if (
      account &&
      !account.isDefault &&
      window.confirm(
        tr("Remove {p0} and delete its profile files on this host?", { p0: account.label }),
      )
    )
      props.request?.({ kind: "delete_account", engine: props.engine, accountId: account.id });
  };
  return (
    <Show
      when={props.accounts.supportsMultiple}
      fallback={
        <p>
          {tr(
            "Antigravity shares one sign-in on this host. Sign out, then sign in to switch accounts.",
          )}
        </p>
      }
    >
      <Show when={props.request || props.accounts.accounts.length > 1}>
        <div data-engine-accounts={props.engine} class="my-2 flex min-w-0 flex-col gap-1">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <For each={props.accounts.accounts}>
              {(account) => {
                const selected = () => account.id === props.accounts.activeAccountId;
                const name = () => (account.isDefault ? tr("Default") : account.label);
                return (
                  <Button
                    size="sm"
                    class="min-w-0 max-w-full"
                    variant={selected() ? "primary" : "secondary"}
                    title={name()}
                    data-engine-account-select={account.id}
                    aria-pressed={selected()}
                    disabled={!props.request || props.disabled}
                    onClick={() => {
                      if (selected()) return;
                      setEditing(undefined);
                      props.request?.({
                        kind: "select_account",
                        engine: props.engine,
                        accountId: account.id,
                      });
                    }}
                  >
                    <span class="min-w-0 truncate">{name()}</span>
                    <Show when={account.authState}>
                      {(state) => (
                        <Badge
                          class="shrink-0"
                          tone={state() === "authenticated" ? "success" : "neutral"}
                        >
                          {tr(labels[state()])}
                        </Badge>
                      )}
                    </Show>
                  </Button>
                );
              }}
            </For>
          </div>
          <Show when={props.request}>
            <Show
              when={editing() && (editing() === "add" || editing() === active()?.id)}
              fallback={
                <div class="flex flex-wrap gap-1">
                  <Show when={props.accounts.accounts.length < ENGINE_ACCOUNT_LIMIT}>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={props.disabled}
                      data-engine-account-add={props.engine}
                      onClick={() => edit("add", "")}
                    >
                      {tr("+ Add account")}
                    </Button>
                  </Show>
                  <Show when={active() && !active()?.isDefault}>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={props.disabled}
                      data-engine-account-rename={props.engine}
                      onClick={() => edit(props.accounts.activeAccountId, active()?.label ?? "")}
                    >
                      {tr("Rename")}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={props.disabled}
                      data-engine-account-delete={props.engine}
                      onClick={remove}
                    >
                      {tr("Remove")}
                    </Button>
                  </Show>
                </div>
              }
            >
              <form
                class="flex min-w-0 flex-wrap items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  submit();
                }}
              >
                <Input
                  class="w-full"
                  aria-label={tr("Account name")}
                  placeholder={tr("Account name")}
                  data-engine-account-label-input={props.engine}
                  value={label()}
                  maxlength={48}
                  disabled={props.disabled}
                  onInput={(e) => setLabel(e.currentTarget.value)}
                />
                <Button
                  size="sm"
                  type="submit"
                  variant="primary"
                  disabled={props.disabled || !isEngineAccountLabel(label().trim())}
                >
                  {editing() === "add" ? tr("Add") : tr("Save")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(undefined)}>
                  {tr("Cancel")}
                </Button>
                <Show when={label() && !isEngineAccountLabel(label().trim())}>
                  <p role="alert">
                    {tr(
                      "Use 1–48 characters without email addresses, paths or control characters.",
                    )}
                  </p>
                </Show>
              </form>
            </Show>
          </Show>
        </div>
      </Show>
    </Show>
  );
}

export function EngineAuthDetails(props: {
  readonly accounts?: EngineAccountsState | undefined;
  readonly engine: EngineId;
  readonly actions?: EngineUsageSnapshot["authActions"];
  readonly request?: ((action: EngineAuthAction) => void) | undefined;
  readonly disabled?: boolean | undefined;
  readonly auth: EngineAuthStatus;
}) {
  const canLogin = () =>
    props.request &&
    supportsEngineLogin(props.engine) &&
    props.actions?.login.includes(props.engine) &&
    props.auth.state !== "authenticated" &&
    props.auth.state !== "not_installed";
  const start = () => {
    const engine = props.engine;
    if (!supportsEngineLogin(engine)) return;
    if (
      engine === "codex" &&
      props.auth.state !== "login_required" &&
      !window.confirm(
        tr(
          "Starting sign-in clears existing Codex credentials. Cancelling will not restore them. New Codex turns will wait until sign-in ends. Continue?",
        ),
      )
    )
      return;
    props.request?.({ kind: "start", engine });
  };
  return (
    <div class="ap-auth">
      <Show when={props.accounts}>
        {(accounts) => (
          <AccountSwitcher
            engine={props.engine}
            accounts={accounts()}
            request={props.request}
            disabled={props.disabled}
          />
        )}
      </Show>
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
          <Show when={canLogin()}>
            <button
              type="button"
              data-engine-login={props.engine}
              disabled={props.disabled}
              onClick={start}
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
      <Show when={canLogin() && props.engine === "codex"}>
        <p>{tr("New Codex turns will wait until sign-in ends.")}</p>
      </Show>
      <Show
        when={
          !props.auth.checking &&
          !(
            props.accounts &&
            props.accounts.activeAccountId !== "default" &&
            props.auth.nextAction === "login"
          ) &&
          !(canLogin() && props.auth.nextAction === "login") &&
          guidance(props.engine, props.auth)
        }
      >
        {(message) => <p>{message()}</p>}
      </Show>
    </div>
  );
}
