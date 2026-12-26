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
import { Badge, Button, Card, CodeWell, Input, Notice } from "./ui/index.js";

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

export function PrivilegedCommandCard(props: {
  command: PrivilegedCommandSummary;
  client: WorkspaceWsClient["privileged"];
  now: number;
  threadTitle: string;
  untrusted?: boolean;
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
    >
      <Card
        padding="sm"
        tone="privileged"
        untrusted={!!props.untrusted}
        privilegedHeader={tr("Privileged command")}
        provenanceLabel={props.untrusted && <Badge tone="untrusted">{tr("UNTRUSTED")}</Badge>}
      >
        <div class="min-w-0 space-y-3 wrap-anywhere">
          <header>
            <span
              class="ap-host-label inline-block max-w-full! truncate"
              data-host-id={host()?.id ?? command.hostId}
              title={hostName()}
            >
              {hostName()}
            </span>

            <div>{props.threadTitle}</div>
          </header>
          <Card padding="sm" tone="inset">
            <div class="space-y-2">
              <div>
                {tr("Arguments")}
                <ol dir="ltr">
                  <For each={command.argv}>
                    {(arg, index) => (
                      <li data-privileged-argv={index()} class="flex gap-2">
                        <span class="select-none">{index() + 1}.</span>
                        <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere">
                          {visiblePrivilegedText(arg)}
                        </CodeWell>
                      </li>
                    )}
                  </For>
                </ol>
              </div>
              <div>
                {tr("Working directory")}
                <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere">
                  {visiblePrivilegedText(command.cwd)}
                </CodeWell>
              </div>
              <div>
                {tr("Reason")}
                <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere">
                  {visiblePrivilegedText(command.reason)}
                </CodeWell>
              </div>
              <Show when={command.mutableInputs.length}>
                <div>
                  {tr("Input paths")}
                  <For each={command.mutableInputs}>
                    {(item) => (
                      <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere">
                        {visiblePrivilegedText(item.path)}
                      </CodeWell>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Card>
          <Show when={!terminal()}>
            <Notice tone="privileged" role="note">
              {tr("Runs as root. Once started, the command cannot be forcibly stopped.")}
            </Notice>
            <Show
              when={command.mutableInputs.some(
                (item) => "unavailable" in item && item.unavailable === "EACCES",
              )}
            >
              <Notice tone="privileged" role="note">
                {tr("Access denied. Changes to these inputs cannot be checked in advance.")}
              </Notice>
            </Show>
            <Show when={!client.access()}>
              <p>{tr("Use a local device or an E2EE device with full access.")}</p>
            </Show>
          </Show>
          <div class="flex flex-wrap justify-between gap-1">
            <Badge tone="privileged" role="status">
              {stateLabel()}
            </Badge>
            <Show when={deadline()}>
              <span>{tr("{p0}s remaining", { p0: seconds() })}</span>
            </Show>
          </div>
          <Show when={approval()}>
            <div class="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={!enabled()}
                data-privileged-action="allow-once"
                singleClick
                onClick={() => client.request(command, "approve")}
              >
                {tr("Allow once")}
              </Button>
              <Button
                type="button"
                disabled={!enabled()}
                data-privileged-action="deny"
                singleClick
                onClick={() => client.request(command, "deny")}
              >
                {tr("Don't allow")}
              </Button>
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
                    <Input
                      ref={input}
                      data-privileged-secret=""
                      type="password"
                      autocomplete="off"
                      spellcheck={false}
                      aria-label={tr("Administrator password")}
                      disabled={!enabled()}
                      class="w-full min-w-0"
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.isComposing) {
                          event.preventDefault();
                          event.stopPropagation();
                          submit();
                        }
                      }}
                    />
                    <Show when={invalid()}>
                      <Notice tone="privileged" class="w-full" role="alert">
                        {tr("Enter a valid password.")}
                      </Notice>
                    </Show>
                    <Button
                      type="button"
                      data-privileged-action="submit"
                      disabled={!enabled()}
                      singleClick
                      onClick={submit}
                    >
                      {tr("Send")}
                    </Button>
                  </>
                );
              }}
            </Show>
            <Show when={phase() === "starting" || phase() === "awaiting_secret"}>
              <Button
                type="button"
                data-privileged-action="cancel"
                disabled={!enabled()}
                singleClick
                onClick={() => client.request(command, "cancel")}
              >
                {tr("Cancel")}
              </Button>
            </Show>
          </div>
          <Show when={!terminal() && !client.checking(id) && client.failed(id)}>
            <Notice tone="privileged" role="alert">
              {tr("Request failed. Check the current status.")}
            </Notice>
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
              <Notice tone="privileged" role="note">
                {tr("The command may have run.")}
              </Notice>
            </Show>
            <Show when={owner()?.stdoutSummary}>
              {(out) => (
                <div>
                  {tr("Standard output")}
                  <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere">
                    {out()}
                  </CodeWell>
                </div>
              )}
            </Show>
            <Show when={owner()?.stderrSummary}>
              {(err) => (
                <div>
                  {tr("Standard error")}
                  <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere">
                    {err()}
                  </CodeWell>
                </div>
              )}
            </Show>
            <Button
              type="button"
              data-privileged-action="dismiss"
              singleClick
              onClick={() => client.dismiss(id)}
            >
              {tr("Close")}
            </Button>
          </Show>
        </div>
      </Card>
    </article>
  );
}
