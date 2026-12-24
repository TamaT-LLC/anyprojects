import {
  isValidPrivilegedInput,
  type PrivilegedCommandFailure,
  type PrivilegedCommandSummary,
} from "@anyprojects/contracts";
import { createSignal, For, onCleanup, Show, useContext } from "solid-js";
import { HostLabelContext } from "../host-label.js";
import { t as tr } from "../i18n/index.js";
import { isPrivilegedTerminal } from "../store.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { singleClick } from "./PermissionCard.js";

// リテラルのバックスラッシュと不可視文字のエスケープを区別する。
export function visiblePrivilegedText(value: string) {
  return (
    '"' +
    value.replace(/["\\\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, (char) =>
      char === " "
        ? char
        : char === '"' || char === "\\"
          ? `\\${char}`
          : `\\u{${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}}`,
    ) +
    '"'
  );
}
const failures = {
  forbidden: "This operation is not permitted.",
  unsupported: "This host does not support this action.",
  invalid_input: "Invalid command input.",
  thread_busy: "A request is already open in this conversation.",
  limit_reached: "The host has reached its command limit.",
  daemon_draining: "The host is shutting down.",
  expired: "Expired",
  cancelled: "Cancelled",
  authentication_failed: "Authentication failed.",
  input_unavailable: "Password input is unavailable.",
  mutable_input_changed: "An input changed after the request.",
  spawn_failed: "Could not start the command.",
  interrupted: "Interrupted",
  askpass_protocol_error: "Could not communicate with askpass.",
} as const satisfies Record<PrivilegedCommandFailure, string>;
const outcomes = {
  not_started: "Not started",
  completed: "Completed",
  unknown: "Unknown outcome",
} as const;
const button = "rounded-lg border border-zinc-600 px-3 py-2 font-medium disabled:opacity-50";
const primary = "rounded-lg bg-amber-300 px-3 py-2 font-semibold text-zinc-950 disabled:opacity-50";
const literal =
  "block whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-zinc-100 [overflow-wrap:anywhere]";
export function PrivilegedCommandCard(props: {
  command: PrivilegedCommandSummary;
  client: WorkspaceWsClient["privileged"];
  now: number;
  threadTitle: string;
}) {
  const host = useContext(HostLabelContext);
  const command = props.command;
  const hostName = () => host()?.name ?? command.hostId;
  const id = command.operationId;
  const client = props.client;
  const terminal = () => isPrivilegedTerminal(command);
  const owner = () => {
    const view = client.session(id);
    return client.access() &&
      view?.hostId === command.hostId &&
      view.requestDigest === command.requestDigest &&
      isPrivilegedTerminal(view) === terminal()
      ? view
      : undefined;
  };
  const phase = () => owner()?.phase;
  const approval = () => command.status === "awaiting_approval" && !phase();
  const deadline = () =>
    approval()
      ? command.approvalExpiresAt
      : phase() === "awaiting_secret"
        ? owner()?.expiresAt
        : undefined;
  const seconds = () => Math.max(0, Math.ceil(((deadline() ?? 0) - props.now) / 1000));
  const enabled = () => client.canSend() && !client.busy(id) && (!deadline() || seconds() > 0);
  const secretKey = () => {
    const session = owner();
    return session?.phase === "awaiting_secret" &&
      session.expiresAt &&
      client.canSend() &&
      !terminal()
      ? `${command.hostId}:${id}:${session.expiresAt}`
      : undefined;
  };
  const stateLabel = () => {
    switch (phase()) {
      case "starting":
        return tr("Preparing…");
      case "awaiting_secret":
        return tr("Password required");
      case "submitting":
        return tr("Sending password…");
      case "running":
        return tr("Running");
      case "cancelling":
        return tr("Cancelling…");
    }
    switch (command.status) {
      case "awaiting_approval":
        return tr("Awaiting approval");
      case "approved":
      case "started":
        return client.checking(id) ? tr("Checking status…") : tr("In progress on another device");
      case "finished":
        return tr("Finished");
      case "denied":
        return tr("Not allowed");
      case "cancelled":
        return tr("Cancelled");
      case "expired":
        return tr("Expired");
      case "interrupted":
        return tr("Interrupted");
    }
  };
  return (
    <article
      data-privileged-command-card={id}
      data-privileged-status={command.status}
      data-privileged-phase={phase() ?? ""}
      data-privileged-owner={String(!!owner())}
      data-privileged-ready={String(client.canSend())}
      class="min-w-0 space-y-3 rounded-xl border border-amber-400/35 bg-zinc-900 p-3 text-xs leading-relaxed text-zinc-300 [overflow-wrap:anywhere]"
    >
      <header>
        <span
          class="ap-host-label inline-block max-w-full! truncate"
          data-host-id={host()?.id ?? command.hostId}
          title={hostName()}
        >
          {hostName()}
        </span>
        <h3 class="font-semibold text-amber-200">{tr("Privileged command")}</h3>
        <div>{props.threadTitle}</div>
      </header>
      <div class="space-y-2 rounded-lg bg-black/30 p-2">
        <div>
          {tr("Arguments")}
          <ol dir="ltr">
            <For each={command.argv}>
              {(arg, index) => (
                <li data-privileged-argv={index()} class="flex gap-2">
                  <span class="select-none font-mono text-zinc-400">{index() + 1}.</span>
                  <code dir="ltr" class={literal}>
                    {visiblePrivilegedText(arg)}
                  </code>
                </li>
              )}
            </For>
          </ol>
        </div>
        <div>
          {tr("Working directory")}
          <code dir="ltr" class={literal}>
            {visiblePrivilegedText(command.cwd)}
          </code>
        </div>
        <div>
          {tr("Reason")}
          <code dir="ltr" class={literal}>
            {visiblePrivilegedText(command.reason)}
          </code>
        </div>
        <Show when={command.mutableInputs.length}>
          <div>
            {tr("Input paths")}
            <For each={command.mutableInputs}>
              {(item) => (
                <code dir="ltr" class={literal}>
                  {visiblePrivilegedText(item.path)}
                </code>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Show when={!terminal()}>
        <p class="text-amber-200">
          {tr("Runs as root. Once started, the command cannot be forcibly stopped.")}
        </p>
        <Show
          when={command.mutableInputs.some(
            (item) => "unavailable" in item && item.unavailable === "EACCES",
          )}
        >
          <p class="text-amber-200">
            {tr("Access denied. Changes to these inputs cannot be checked in advance.")}
          </p>
        </Show>
        <Show when={!client.access()}>
          <p>{tr("Use a local device or an E2EE device with full access.")}</p>
        </Show>
      </Show>
      <div class="flex flex-wrap justify-between gap-1 font-semibold text-zinc-100">
        <span role="status">{stateLabel()}</span>
        <Show when={deadline()}>
          <span class="tabular-nums">{tr("{p0}s remaining", { p0: seconds() })}</span>
        </Show>
      </div>
      <Show when={approval()}>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class={primary}
            disabled={!enabled()}
            data-privileged-action="allow-once"
            onClick={singleClick(() => client.request(command, "approve"))}
          >
            {tr("Allow once")}
          </button>
          <button
            type="button"
            class={button}
            disabled={!enabled()}
            data-privileged-action="deny"
            onClick={singleClick(() => client.request(command, "deny"))}
          >
            {tr("Don't allow")}
          </button>
        </div>
      </Show>
      <div class="flex flex-wrap gap-2 empty:hidden">
        <Show keyed when={secretKey()}>
          {(key) => {
            let input: HTMLInputElement | undefined;
            const [invalid, setInvalid] = createSignal(false);
            onCleanup(() => {
              if (input) input.value = "";
            });
            function submit() {
              if (!input) return;
              const value = input.value;
              input.value = "";
              if (!isValidPrivilegedInput(value)) {
                setInvalid(true);
                return;
              }
              setInvalid(false);
              if (secretKey() === key && enabled()) client.request(command, "submit", value);
            }
            return (
              <>
                <input
                  ref={input}
                  data-privileged-secret=""
                  type="password"
                  autocomplete="off"
                  spellcheck={false}
                  aria-label={tr("Administrator password")}
                  disabled={!enabled()}
                  class="w-full min-w-0 rounded-lg border border-zinc-600 bg-zinc-950 px-2 py-2 text-base text-white"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.isComposing) {
                      event.preventDefault();
                      event.stopPropagation();
                      submit();
                    }
                  }}
                />
                <Show when={invalid()}>
                  <p class="w-full" role="alert">
                    {tr("Enter a valid password.")}
                  </p>
                </Show>
                <button
                  type="button"
                  class={primary}
                  data-privileged-action="submit"
                  disabled={!enabled()}
                  onClick={singleClick(submit)}
                >
                  {tr("Send")}
                </button>
              </>
            );
          }}
        </Show>
        <Show when={phase() === "starting" || phase() === "awaiting_secret"}>
          <button
            type="button"
            class={button}
            data-privileged-action="cancel"
            disabled={!enabled()}
            onClick={singleClick(() => client.request(command, "cancel"))}
          >
            {tr("Cancel")}
          </button>
        </Show>
      </div>
      <Show when={!terminal() && !client.checking(id) && client.failed(id)}>
        <p role="alert">{tr("Request failed. Check the current status.")}</p>
      </Show>
      <Show when={terminal()}>
        <div>
          {tr("Outcome: {p0}", { p0: tr(outcomes[command.outcome]) })}
          <Show when={command.exitCode != null}>
            <div>{tr("Exit code: {p0}", { p0: command.exitCode ?? "" })}</div>
          </Show>
          <Show when={command.failure}>
            {(failure) => <div>{tr("Failure: {p0}", { p0: tr(failures[failure()]) })}</div>}
          </Show>
        </div>
        <Show when={command.commandMayHaveRun || command.outcome === "unknown"}>
          <p class="text-amber-200">{tr("The command may have run.")}</p>
        </Show>
        <Show when={owner()?.stdoutSummary}>
          {(out) => (
            <div>
              {tr("Standard output")}
              <pre dir="ltr" class={literal}>
                {out()}
              </pre>
            </div>
          )}
        </Show>
        <Show when={owner()?.stderrSummary}>
          {(err) => (
            <div>
              {tr("Standard error")}
              <pre dir="ltr" class={literal}>
                {err()}
              </pre>
            </div>
          )}
        </Show>
        <button
          type="button"
          class={button}
          data-privileged-action="dismiss"
          onClick={singleClick(() => client.dismiss(id))}
        >
          {tr("Close")}
        </button>
      </Show>
    </article>
  );
}
