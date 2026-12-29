import {
  type DaemonStatusSnapshot,
  DEFAULT_REMOTE_DAEMON_PORT,
  type DesktopHostMutationResult,
  type DesktopHostSummary,
  type DesktopHostsSnapshot,
  type DesktopTunnelState,
  type DesktopUpdateStatus,
  evaluateRemoteHostCompatibility,
  MAX_REMOTE_HOST_CONNECTIONS,
  parseDesktopQuickConnectUrl,
  type UpsertDesktopHostInput,
  validateUpsertDesktopHostInput,
  WS_PROTOCOL_VERSION,
} from "@anyprojects/contracts";
import { ChevronRight, Globe, Laptop, RefreshCw, Server, Terminal, X } from "lucide";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import {
  formatDesktopHostDisplayName,
  formatDesktopHostTransportLabel,
} from "../desktop-bridge.js";
import type { HostSessionPool } from "../host-session-pool.js";
import { createMessageSignal, tParts, t as tr } from "../i18n/index.js";
import type { ConnectionStatus } from "../ws-client.js";
import { Icon } from "./Icon.js";
import { Badge, Button, Card, Dialog, FieldLabel, Input, Notice } from "./ui/index.js";

export { formatDesktopHostDisplayName, formatDesktopHostTransportLabel };

export type DesktopHostFormMode = "ssh" | "ws";

export interface DesktopHostFormDraft {
  readonly editingId: string | null;
  readonly mode: DesktopHostFormMode;
  readonly name: string;
  readonly sshTarget: string;
  readonly sshPort: string;
  readonly remotePort: string;
  readonly identityFile: string;
  readonly fetchRemoteLocalToken: boolean;
  readonly wsUrl: string;
  readonly token: string;
  readonly clearStoredToken: boolean;
}

const VALIDATION_ERROR_TRANSLATORS: Readonly<Record<string, () => string>> = {
  "SSH port must be a valid integer.": () => tr("SSH port must be a valid integer."),
  "The built-in local host cannot be modified.": () =>
    tr("The built-in local host cannot be modified."),
  "Host name is required.": () => tr("Host name is required."),
  "Host name must be 1-80 printable characters.": () =>
    tr("Host name must be 1-80 printable characters."),
  "Token must start with apd_ (pairing token) or apl_ (local WS token).": () =>
    tr("Token must start with apd_ (pairing token) or apl_ (local WS token)."),
  "Enter a valid ws://, wss://, http://, or https:// server URL without query params.": () =>
    tr("Enter a valid ws://, wss://, http://, or https:// server URL without query params."),
  "Local WS tokens (apl_...) can only be used with loopback (127.0.0.1 / localhost) URLs.": () =>
    tr("Local WS tokens (apl_...) can only be used with loopback (127.0.0.1 / localhost) URLs."),
  "SSH target must be a valid host alias, hostname, or user@host (no spaces or leading '-').": () =>
    tr("SSH target must be a valid host alias, hostname, or user@host (no spaces or leading '-')."),
  "Remote port must be an integer between 1 and 65535.": () =>
    tr("Remote port must be an integer between 1 and 65535."),
  "SSH port must be an integer between 1 and 65535.": () =>
    tr("SSH port must be an integer between 1 and 65535."),
  "Identity file path is invalid.": () => tr("Identity file path is invalid."),
  "Unsupported host transport.": () => tr("Unsupported host transport."),
};

export function translateDesktopHostValidationError(error: string): string {
  const translate = VALIDATION_ERROR_TRANSLATORS[error];
  return translate ? translate() : error;
}

export function createEmptyDesktopHostDraft(
  mode: DesktopHostFormMode = "ssh",
): DesktopHostFormDraft {
  return {
    editingId: null,
    mode,
    name: "",
    sshTarget: "",
    sshPort: "",
    remotePort: String(DEFAULT_REMOTE_DAEMON_PORT),
    identityFile: "",
    fetchRemoteLocalToken: true,
    wsUrl: "",
    token: "",
    clearStoredToken: false,
  };
}

export function createDraftFromHostSummary(host: DesktopHostSummary): DesktopHostFormDraft {
  if (host.transport.kind === "ssh") {
    return {
      editingId: host.id,
      mode: "ssh",
      name: host.name,
      sshTarget: host.transport.sshTarget,
      sshPort: host.transport.sshPort !== undefined ? String(host.transport.sshPort) : "",
      remotePort: String(host.transport.remotePort),
      identityFile: host.transport.identityFile ?? "",
      fetchRemoteLocalToken: host.transport.fetchRemoteLocalToken,
      wsUrl: "",
      token: "",
      clearStoredToken: false,
    };
  }
  return {
    editingId: host.id,
    mode: "ws",
    name: host.name,
    sshTarget: "",
    sshPort: "",
    remotePort: String(DEFAULT_REMOTE_DAEMON_PORT),
    identityFile: "",
    fetchRemoteLocalToken: true,
    wsUrl: host.transport.kind === "ws" ? host.transport.wsUrl : "",
    token: "",
    clearStoredToken: false,
  };
}

export function buildUpsertInputFromDraft(
  draft: DesktopHostFormDraft,
):
  | { readonly ok: true; readonly input: UpsertDesktopHostInput }
  | { readonly ok: false; readonly error: string; readonly rawError: string } {
  const tokenField: { readonly token?: string | null } = draft.clearStoredToken
    ? { token: null }
    : draft.token.trim().length > 0
      ? { token: draft.token.trim() }
      : {};

  let candidate: UpsertDesktopHostInput;
  if (draft.mode === "ssh") {
    const parsedRemotePort = Number.parseInt(draft.remotePort.trim(), 10);
    const trimmedSshPort = draft.sshPort.trim();
    const parsedSshPort =
      trimmedSshPort.length > 0 ? Number.parseInt(trimmedSshPort, 10) : undefined;
    if (
      trimmedSshPort.length > 0 &&
      (!Number.isInteger(parsedSshPort) || Number.isNaN(parsedSshPort))
    ) {
      const rawError = "SSH port must be a valid integer.";
      return {
        ok: false,
        rawError,
        error: translateDesktopHostValidationError(rawError),
      };
    }
    const trimmedIdentity = draft.identityFile.trim();
    candidate = {
      ...(draft.editingId ? { id: draft.editingId } : {}),
      name: draft.name,
      transport: {
        kind: "ssh",
        sshTarget: draft.sshTarget,
        remotePort: Number.isNaN(parsedRemotePort) ? -1 : parsedRemotePort,
        fetchRemoteLocalToken: draft.fetchRemoteLocalToken,
        ...(parsedSshPort !== undefined ? { sshPort: parsedSshPort } : {}),
        ...(trimmedIdentity.length > 0 ? { identityFile: trimmedIdentity } : {}),
      },
      ...tokenField,
    };
  } else {
    candidate = {
      ...(draft.editingId ? { id: draft.editingId } : {}),
      name: draft.name,
      transport: {
        kind: "ws",
        wsUrl: draft.wsUrl,
      },
      ...tokenField,
    };
  }

  const validated = validateUpsertDesktopHostInput(candidate);
  if (!validated.ok) {
    return {
      ok: false,
      rawError: validated.error,
      error: translateDesktopHostValidationError(validated.error),
    };
  }
  return { ok: true, input: candidate };
}

export function formatDesktopHostAuthLabel(host: DesktopHostSummary): string {
  switch (host.authKind) {
    case "local_daemon":
      return tr("Local token");
    case "ssh_auto_local_token":
      return tr("SSH auto local token");
    case "pairing_token":
      return tr("Pairing token");
    case "local_token":
      return tr("Stored local token");
    case "none":
      return tr("Prompt on connect");
  }
}

export function formatDesktopTunnelStatusLabel(state: DesktopTunnelState): string | null {
  switch (state) {
    case "starting":
      return tr("Starting SSH tunnel…");
    case "connected":
      return tr("SSH tunnel active");
    case "error":
      return tr("Tunnel error");
    case "not_applicable":
      return null;
  }
}

function releaseLabel(version?: string, build?: string) {
  return [version || tr("Version unknown"), build?.slice(0, 10)].filter(Boolean).join(" · ");
}
export interface DesktopHostsDialogProps {
  readonly desktopUpdate?: DesktopUpdateStatus | null;
  readonly activeStatus?: DaemonStatusSnapshot | null;
  readonly open: boolean;
  readonly snapshot: DesktopHostsSnapshot;
  readonly wsStatus: ConnectionStatus;
  readonly onClose: () => void;
  readonly onSelectHost: (hostId: string) => Promise<DesktopHostMutationResult>;
  readonly onUpsertHost: (input: UpsertDesktopHostInput) => Promise<DesktopHostMutationResult>;
  readonly onRemoveHost: (hostId: string) => Promise<DesktopHostMutationResult>;
  readonly pool?: HostSessionPool | undefined;
  readonly onConnectHost?: ((id: string) => Promise<DesktopHostMutationResult>) | undefined;
  readonly onReconnectHost: (hostId?: string) => Promise<DesktopHostMutationResult>;
}

export function DesktopHostsDialog(props: DesktopHostsDialogProps) {
  const statusFor = (id: string) =>
    props.pool
      ? props.pool.daemonStatus(id)
      : props.snapshot.activeHostId === id && props.wsStatus === "connected"
        ? props.activeStatus
        : null;
  const desktopVersion = () => props.desktopUpdate?.bootVersion ?? statusFor("local")?.version;
  const desktopBuild = () =>
    props.desktopUpdate?.bootVersion
      ? props.desktopUpdate.bootBuildId
      : statusFor("local")?.buildId;
  const titleId = createUniqueId();
  const [draft, setDraft] = createSignal<DesktopHostFormDraft>(createEmptyDesktopHostDraft("ssh"));
  const [showAdvancedSsh, setShowAdvancedSsh] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [errorMessage, setErrorMessage] = createMessageSignal();

  const editingHost = createMemo(() => {
    const id = draft().editingId;
    if (!id) {
      return null;
    }
    return props.snapshot.hosts.find((host) => host.id === id) ?? null;
  });

  const patchDraft = (patch: Partial<DesktopHostFormDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setErrorMessage(null);
  };

  const resetForm = (mode: DesktopHostFormMode = "ssh") => {
    setDraft(createEmptyDesktopHostDraft(mode));
    setShowAdvancedSsh(false);
    setErrorMessage(null);
  };

  const handleWsUrlInput = (raw: string) => {
    const quick = raw.includes("?") ? parseDesktopQuickConnectUrl(raw) : null;
    if (quick) {
      patchDraft({
        wsUrl: quick.wsUrl,
        ...(quick.token ? { token: quick.token, clearStoredToken: false } : {}),
      });
      return;
    }
    patchDraft({ wsUrl: raw });
  };

  const explain = (result: DesktopHostMutationResult, fallback: () => string) => {
    if (result.code === "connection_limit")
      setErrorMessage(() => tr("Disconnect another host first."));
    else if (result.code === "credentials_unavailable")
      setErrorMessage(() => tr("Edit this host and enter the token again."));
    else setErrorMessage(result.message ?? fallback);
  };
  const act = async (run: () => Promise<DesktopHostMutationResult>, fallback: () => string) => {
    if (busy()) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const result = await run();
      if (!result.ok) explain(result, fallback);
    } catch {
      setErrorMessage(fallback);
    } finally {
      setBusy(false);
    }
  };
  const handleSelect = (id: string) =>
    act(
      () => props.onSelectHost(id),
      () => tr("Failed to switch host."),
    );
  const handleReconnect = (id = props.snapshot.activeHostId) =>
    act(
      () => props.onReconnectHost(id),
      () => tr("Failed to reconnect."),
    );
  const remoteCount = () =>
    props.snapshot.connections?.filter((c) => c.hostId !== "local").length ?? 0;

  const handleRemove = async (hostId: string) => {
    if (busy()) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const result = await props.onRemoveHost(hostId);
      if (!result.ok) {
        setErrorMessage(result.message ?? (() => tr("Failed to remove host.")));
      } else if (draft().editingId === hostId) {
        resetForm("ssh");
      }
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async (connectImmediately: boolean) => {
    if (busy()) {
      return;
    }
    const built = buildUpsertInputFromDraft(draft());
    if (!built.ok) {
      setErrorMessage(() => translateDesktopHostValidationError(built.rawError));
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const saved = await props.onUpsertHost(built.input);
      if (!saved.ok) {
        explain(saved, () => tr("Failed to save host."));
        return;
      }
      if (connectImmediately && !built.input.id && saved.hostId) {
        const selected = await props.onSelectHost(saved.hostId);
        if (!selected.ok) {
          explain(selected, () => tr("Host saved, but switching failed."));
          return;
        }
      }
      resetForm(draft().mode);
    } finally {
      setBusy(false);
    }
  };

  const activeTunnelLabel = createMemo(() =>
    formatDesktopTunnelStatusLabel(props.snapshot.endpoint.tunnelState),
  );

  return (
    <Show when={props.open}>
      <Dialog
        open
        size="lg"
        class="ap-scroll"
        onClose={() => {
          if (!busy()) props.onClose();
        }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-desktop-hosts-dialog="true"
      >
        <section class="space-y-4">
          <header class="flex items-start justify-between gap-4">
            <div class="min-w-0">
              <h2
                id={titleId}
                style={{ "font-size": "var(--text-lg)", "font-weight": "var(--weight-semibold)" }}
              >
                {tr("AnyProjects Hosts")}
                <Show when={props.pool}>
                  <span class="ml-3">
                    {tr("Remote connections {p0} / {p1}", {
                      p0: remoteCount(),
                      p1: MAX_REMOTE_HOST_CONNECTIONS,
                    })}
                  </span>
                </Show>
              </h2>
              <div class="mt-2 wrap-anywhere" title={desktopBuild()}>
                Desktop {releaseLabel(desktopVersion(), desktopBuild())} · WS {WS_PROTOCOL_VERSION}
              </div>
              <p class="mt-1">
                {tr(
                  "Switch between this Mac and remote AnyProjects hosts over SSH tunnel or Tailscale WebSocket.",
                )}
              </p>
            </div>
            <Button
              type="button"
              aria-label={tr("Close hosts dialog")}
              disabled={busy()}
              onClick={() => props.onClose()}
              size="icon"
              variant="ghost"
              class="shrink-0"
            >
              <Icon name={X} size={16} />
            </Button>
          </header>

          <div class="space-y-5">
            <Show when={errorMessage()}>{(err) => <Notice tone="danger">{err()}</Notice>}</Show>

            <Show when={props.snapshot.endpoint.errorMessage}>
              {(tunnelErr) => (
                <Notice tone="caution" class="flex items-center justify-between gap-3">
                  <span class="min-w-0 break-words">{tunnelErr()}</span>
                  <Button
                    type="button"
                    disabled={busy()}
                    onClick={() => void handleReconnect()}
                    size="sm"
                    class="shrink-0 px-2.5 py-1"
                  >
                    {tr("Retry")}
                  </Button>
                </Notice>
              )}
            </Show>

            {/* Registered Hosts */}
            <section class="space-y-2.5" aria-label={tr("Registered Hosts")}>
              <div class="flex items-center justify-between gap-2">
                <h3 style={{ "font-weight": "var(--weight-semibold)" }}>{tr("Saved Hosts")}</h3>
                <Button
                  type="button"
                  disabled={busy()}
                  onClick={() => void handleReconnect()}
                  size="sm"
                  class="inline-flex items-center gap-1.5 px-2.5 py-1"
                >
                  <Icon name={RefreshCw} size={12} />
                  <span>{tr("Reconnect Active")}</span>
                </Button>
              </div>

              <div class="space-y-2">
                <For each={props.snapshot.hosts}>
                  {(host) => {
                    const diagnostic = createMemo(() =>
                      evaluateRemoteHostCompatibility({
                        desktopVersion: desktopVersion(),
                        desktopBuildId: desktopBuild(),
                        desktopWsProtocolVersion: WS_PROTOCOL_VERSION,
                        remoteStatus: statusFor(host.id),
                      }),
                    );
                    const isActive = () => host.id === props.snapshot.activeHostId;
                    const displayName = () =>
                      props.pool?.label(host.id) ?? formatDesktopHostDisplayName(host);
                    const connection = () => props.pool?.connection(host.id);
                    const duplicate = () => props.pool?.duplicateOf(host.id);
                    const pool = props.pool;
                    const disconnect = () =>
                      pool &&
                      act(
                        () => pool.disconnectHost(host.id),
                        () => tr("Failed to disconnect."),
                      );
                    return (
                      <Card
                        padding="sm"
                        data-desktop-host-item={host.id}
                        style={{ "border-color": isActive() ? "var(--accent-border)" : undefined }}
                      >
                        <div class="flex flex-wrap items-center justify-between gap-3">
                          <div class="flex min-w-0 flex-1 basis-52 items-center gap-3 wrap-anywhere">
                            <span class="shrink-0">
                              <Icon name={host.isLocal ? Laptop : Server} size={15} />
                            </span>
                            <div class="min-w-0 flex-1">
                              <div class="flex flex-wrap items-center gap-2">
                                <span class="min-w-0 max-w-full truncate">{displayName()}</span>
                                <Show when={isActive()}>
                                  <Badge
                                    tone={
                                      props.wsStatus === "connected"
                                        ? "success"
                                        : props.wsStatus === "disconnected"
                                          ? "danger"
                                          : "privileged"
                                    }
                                  >
                                    {tr("Active · {status}", { status: tr(props.wsStatus) })}
                                  </Badge>
                                </Show>
                                <Show when={isActive() && activeTunnelLabel()}>
                                  {(label) => (
                                    <Badge
                                      tone={
                                        props.snapshot.endpoint.tunnelState === "connected"
                                          ? "success"
                                          : props.snapshot.endpoint.tunnelState === "error"
                                            ? "danger"
                                            : "privileged"
                                      }
                                    >
                                      {label()}
                                    </Badge>
                                  )}
                                </Show>
                              </div>
                              <Show when={props.pool}>
                                {(pool) => (
                                  <p
                                    class="mt-1"
                                    style={{
                                      color:
                                        connection()?.phase === "error" || duplicate()
                                          ? "var(--privileged-fg)"
                                          : undefined,
                                    }}
                                  >
                                    {pool().status(host.id)}
                                  </p>
                                )}
                              </Show>
                              <Show when={props.pool && isActive() && !host.isLocal}>
                                <p class="mt-1">{tr("Disconnecting returns you to this Mac.")}</p>
                              </Show>
                              <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span>{formatDesktopHostTransportLabel(host.transport)}</span>
                                <span aria-hidden="true">·</span>
                                <span>{formatDesktopHostAuthLabel(host)}</span>
                              </div>
                            </div>
                          </div>

                          <div class="flex flex-wrap items-center gap-1.5">
                            <Show when={!isActive() && !duplicate()}>
                              <Button
                                type="button"
                                disabled={busy()}
                                onClick={() => void handleSelect(host.id)}
                                variant="primary"
                                class="px-2.5 py-1"
                              >
                                {props.pool ? tr("Show") : tr("Connect")}
                              </Button>
                            </Show>
                            <Show
                              when={
                                props.pool &&
                                (host.isLocal || connection()) &&
                                (connection()?.phase !== "ready" ||
                                  duplicate() ||
                                  !props.pool.verified(host.id))
                              }
                            >
                              <Button
                                type="button"
                                disabled={busy()}
                                size="sm"
                                onClick={() => void handleReconnect(host.id)}
                              >
                                {tr("Retry")}
                              </Button>
                            </Show>
                            <Show when={!host.isLocal}>
                              <Show when={props.pool && connection()}>
                                <Button
                                  type="button"
                                  disabled={busy()}
                                  size="sm"
                                  onClick={() => void disconnect()}
                                >
                                  {tr("Disconnect host")}
                                </Button>
                              </Show>
                              <Show when={!connection() && props.onConnectHost}>
                                {(connect) => (
                                  <Button
                                    type="button"
                                    disabled={busy()}
                                    size="sm"
                                    onClick={() =>
                                      void act(
                                        () => connect()(host.id),
                                        () => tr("Connection failed"),
                                      )
                                    }
                                  >
                                    {tr("Connect")}
                                  </Button>
                                )}
                              </Show>
                              <Button
                                type="button"
                                disabled={busy()}
                                onClick={() => {
                                  setDraft(createDraftFromHostSummary(host));
                                  setShowAdvancedSsh(
                                    host.transport.kind === "ssh" &&
                                      (host.transport.sshPort !== undefined ||
                                        Boolean(host.transport.identityFile)),
                                  );
                                  setErrorMessage(null);
                                }}
                                size="sm"
                                class="px-2.5 py-1"
                              >
                                {tr("Edit")}
                              </Button>
                              <Button
                                type="button"
                                disabled={busy()}
                                onClick={() => void handleRemove(host.id)}
                                variant="danger"
                                class="px-2.5 py-1"
                              >
                                {tr("Remove")}
                              </Button>
                            </Show>
                          </div>
                          <Show when={!host.isLocal}>
                            <div class="w-full space-y-1.5 pt-2.5 wrap-anywhere">
                              <div class="flex flex-wrap items-center gap-2">
                                <span class="mr-auto" title={diagnostic().remoteBuildId}>
                                  {tr("Remote server")}{" "}
                                  {releaseLabel(
                                    diagnostic().remoteVersion,
                                    diagnostic().remoteBuildId,
                                  )}{" "}
                                  · WS {diagnostic().remoteWsProtocolVersion ?? "—"}
                                </span>
                                <Badge
                                  tone={
                                    diagnostic().status === "compatible"
                                      ? "success"
                                      : diagnostic().status === "incompatible"
                                        ? "danger"
                                        : "neutral"
                                  }
                                >
                                  {diagnostic().status === "compatible"
                                    ? tr("Compatible")
                                    : diagnostic().status === "incompatible"
                                      ? tr("Incompatible")
                                      : tr("Unknown")}
                                </Badge>
                                <Show
                                  when={
                                    diagnostic().buildMismatch ||
                                    diagnostic().versionRelation.endsWith("_older")
                                  }
                                >
                                  <Badge tone="privileged">
                                    {diagnostic().buildMismatch
                                      ? tr("Different commits")
                                      : diagnostic().versionRelation === "remote_older"
                                        ? tr("Remote is older")
                                        : tr("Desktop is older")}
                                  </Badge>
                                </Show>
                              </div>
                              <For each={diagnostic().affectedFeatures}>
                                {(feature) => (
                                  <p>
                                    {feature === "privileged_commands"
                                      ? tr("Privileged commands are unavailable.")
                                      : diagnostic().remoteWsProtocolVersion === undefined
                                        ? diagnostic().versionRelation === "remote_older"
                                          ? tr(
                                              "This older server does not report its WebSocket protocol version.",
                                            )
                                          : tr("WebSocket protocol version not reported.")
                                        : tr("WebSocket features may not work.")}
                                  </p>
                                )}
                              </For>
                              <Show when={diagnostic().updateTarget === "remote"}>
                                <p>
                                  {tr("Update the AnyProjects server manually on the remote host.")}
                                </p>
                              </Show>
                              <Show when={diagnostic().updateTarget === "desktop"}>
                                <p>{tr("Update AnyProjects Desktop manually on this Mac.")}</p>
                              </Show>
                              <Show when={diagnostic().updateTarget === "either"}>
                                <p>{tr("These builds come from different Git commits.")}</p>
                              </Show>
                            </div>
                          </Show>
                        </div>
                      </Card>
                    );
                  }}
                </For>
              </div>
            </section>

            {/* Add / Edit Remote Host Form */}
            <section aria-label={tr("Remote Host Form")} class="space-y-3.5">
              <div class="flex items-center justify-between gap-2">
                <h3 style={{ "font-weight": "var(--weight-semibold)" }}>
                  {draft().editingId ? tr("Edit Remote Host") : tr("Add Remote Host")}
                </h3>
                <Show when={draft().editingId}>
                  <Button type="button" disabled={busy()} onClick={() => resetForm("ssh")}>
                    {tr("Cancel edit")}
                  </Button>
                </Show>
              </div>

              {/* Transport Mode Selector */}
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Button
                  type="button"
                  onClick={() => patchDraft({ mode: "ssh" })}
                  class="block h-auto min-w-0 py-3 text-left whitespace-normal wrap-anywhere"
                  variant={draft().mode === "ssh" ? "primary" : "secondary"}
                >
                  <div class="flex items-center gap-1.5">
                    <Icon name={Terminal} size={14} />
                    <span>{tr("SSH Tunnel (Recommended)")}</span>
                  </div>
                  <div class="mt-1">
                    {tr("Forwards remote 43120 via ~/.ssh/config over Tailnet/LAN")}
                  </div>
                </Button>
                <Button
                  type="button"
                  onClick={() => patchDraft({ mode: "ws" })}
                  class="block h-auto min-w-0 py-3 text-left whitespace-normal wrap-anywhere"
                  variant={draft().mode === "ws" ? "primary" : "secondary"}
                >
                  <div class="flex items-center gap-1.5">
                    <Icon name={Globe} size={14} />
                    <span>{tr("WebSocket URL")}</span>
                  </div>
                  <div class="mt-1">
                    {tr("Tailscale Serve (wss://*.ts.net/ws) or custom URL + token")}
                  </div>
                </Button>
              </div>

              <form
                class="space-y-3.5"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void saveDraft(true);
                }}
              >
                <FieldLabel class="block space-y-1.5">
                  <strong>{tr("Display name")}</strong>
                  <Input
                    type="text"
                    placeholder={tr("e.g. Studio Mac mini")}
                    value={draft().name}
                    onInput={(ev) => patchDraft({ name: ev.currentTarget.value })}
                    class="w-full"
                  />
                </FieldLabel>

                <Show when={draft().mode === "ssh"}>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <FieldLabel class="block space-y-1.5 sm:col-span-2">
                      <strong>{tr("SSH host or alias")}</strong>
                      <Input
                        type="text"
                        placeholder={tr("my-mac-mini or user@100.x.y.z")}
                        value={draft().sshTarget}
                        onInput={(ev) => patchDraft({ sshTarget: ev.currentTarget.value })}
                        class="w-full"
                      />
                    </FieldLabel>
                    <FieldLabel class="block space-y-1.5">
                      <strong>{tr("Remote port")}</strong>
                      <Input
                        type="text"
                        inputMode="numeric"
                        placeholder="43120"
                        value={draft().remotePort}
                        onInput={(ev) => patchDraft({ remotePort: ev.currentTarget.value })}
                        class="w-full"
                      />
                    </FieldLabel>
                  </div>

                  <FieldLabel class="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={draft().fetchRemoteLocalToken}
                      onChange={(ev) =>
                        patchDraft({ fetchRemoteLocalToken: ev.currentTarget.checked })
                      }
                      class="mt-0.5 h-3.5 w-3.5 shrink-0"
                    />
                    <span>
                      {tParts(
                        "Auto-fetch remote {file} over SSH when no token is stored (Full access)",
                        {
                          file: <code class="px-1 py-0.5">local-ws.token</code>,
                        },
                      )}
                    </span>
                  </FieldLabel>

                  <div>
                    <Button
                      type="button"
                      aria-expanded={showAdvancedSsh()}
                      onClick={() => setShowAdvancedSsh((v) => !v)}
                      class="inline-flex items-center gap-1.5 py-1"
                    >
                      <Icon
                        name={ChevronRight}
                        size={13}
                        class={`transition-transform duration-150 ${showAdvancedSsh() ? "rotate-90" : ""}`}
                      />
                      <span>
                        {showAdvancedSsh()
                          ? tr("Hide advanced SSH options")
                          : tr("Advanced SSH options")}
                      </span>
                    </Button>
                    <Show when={showAdvancedSsh()}>
                      <div class="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <FieldLabel class="block space-y-1.5">
                          <strong>{tr("SSH port")}</strong>
                          <Input
                            type="text"
                            inputMode="numeric"
                            placeholder="22"
                            value={draft().sshPort}
                            onInput={(ev) => patchDraft({ sshPort: ev.currentTarget.value })}
                            class="w-full"
                          />
                        </FieldLabel>
                        <FieldLabel class="block space-y-1.5 sm:col-span-2">
                          <strong>{tr("Identity file (optional)")}</strong>
                          <Input
                            type="text"
                            placeholder="~/.ssh/id_rsa"
                            value={draft().identityFile}
                            onInput={(ev) => patchDraft({ identityFile: ev.currentTarget.value })}
                            class="w-full"
                          />
                        </FieldLabel>
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={draft().mode === "ws"}>
                  <FieldLabel class="block space-y-1.5">
                    <span>{tr("Server URL (paste quick-connect URL or wss:// endpoint)")}</span>
                    <Input
                      type="text"
                      placeholder="wss://my-mac.tailnet.ts.net/ws"
                      value={draft().wsUrl}
                      onInput={(ev) => handleWsUrlInput(ev.currentTarget.value)}
                      class="w-full"
                    />
                  </FieldLabel>
                </Show>

                <FieldLabel class="block space-y-1.5">
                  <span>
                    {draft().mode === "ssh"
                      ? tr("Pairing or local token (optional — overrides auto-fetch)")
                      : tr("Pairing token (apd_...)")}
                  </span>
                  <Input
                    type="password"
                    autocomplete="off"
                    placeholder={
                      editingHost()?.hasStoredToken
                        ? tr("Leave blank to keep stored token")
                        : tr("apd_... or apl_...")
                    }
                    value={draft().token}
                    disabled={draft().clearStoredToken}
                    onInput={(ev) => patchDraft({ token: ev.currentTarget.value })}
                    class="w-full"
                  />
                </FieldLabel>

                <Show when={editingHost()?.hasStoredToken}>
                  <FieldLabel class="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={draft().clearStoredToken}
                      onChange={(ev) =>
                        patchDraft({
                          clearStoredToken: ev.currentTarget.checked,
                          ...(ev.currentTarget.checked ? { token: "" } : {}),
                        })
                      }
                      class="h-3.5 w-3.5"
                    />
                    <span>{tr("Clear stored token")}</span>
                  </FieldLabel>
                </Show>

                <div class="flex items-center justify-end gap-2 pt-3.5">
                  <Button
                    type="button"
                    disabled={busy()}
                    onClick={() => void saveDraft(false)}
                    size="sm"
                    data-save-host="true"
                  >
                    {tr("Save")}
                  </Button>
                  <Button
                    type="submit"
                    hidden={!!draft().editingId}
                    disabled={busy()}
                    variant="primary"
                    class="px-4 py-1.5"
                  >
                    {tr("Save & Connect")}
                  </Button>
                </div>
              </form>
            </section>
          </div>
        </section>
      </Dialog>
    </Show>
  );
}
