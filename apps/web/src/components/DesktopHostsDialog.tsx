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
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  formatDesktopHostDisplayName,
  formatDesktopHostTransportLabel,
} from "../desktop-bridge.js";
import type { HostSessionPool } from "../host-session-pool.js";
import { createMessageSignal, tParts, t as tr } from "../i18n/index.js";
import type { ConnectionStatus } from "../ws-client.js";
import { Icon } from "./Icon.js";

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

  createEffect(() => {
    if (!props.open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy()) {
        event.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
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
  const controlClass =
    "rounded-lg border border-white/10 px-2.5 py-1 text-[11.5px] font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-45";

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

  const wsDotClass = () => {
    switch (props.wsStatus) {
      case "connected":
        return "bg-emerald-400";
      case "connecting":
      case "reconnecting":
        return "bg-amber-400 animate-pulse";
      case "disconnected":
        return "bg-rose-400";
    }
  };

  const inputClass =
    "w-full rounded-lg border border-white/[0.12] bg-[#16181c] px-3 py-2 text-[12.5px] text-zinc-100 placeholder:text-zinc-500 transition-colors focus:border-[#89baff]/60 focus:outline-none disabled:opacity-45";

  return (
    <Show when={props.open}>
      <div
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-desktop-hosts-dialog="true"
        onClick={(ev) => {
          if (ev.target === ev.currentTarget && !busy()) {
            props.onClose();
          }
        }}
        onKeyDown={(ev) => {
          if (ev.key === "Escape" && !busy()) {
            ev.preventDefault();
            props.onClose();
          }
        }}
      >
        <div class="flex max-h-[88vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#141518] text-zinc-100 shadow-[0_24px_80px_rgba(0,0,0,0.65)]">
          <header class="flex items-start justify-between gap-4 border-b border-white/[0.08] px-5 py-4">
            <div class="min-w-0">
              <h2 id={titleId} class="text-[15px] font-semibold tracking-tight text-zinc-100">
                {tr("AnyProjects Hosts")}
                <Show when={props.pool}>
                  <span class="ml-3 text-xs font-normal tabular-nums text-zinc-400">
                    {tr("Remote connections {p0} / {p1}", {
                      p0: remoteCount(),
                      p1: MAX_REMOTE_HOST_CONNECTIONS,
                    })}
                  </span>
                </Show>
              </h2>
              <div
                class="mt-2 text-xs text-zinc-200 [overflow-wrap:anywhere]"
                title={desktopBuild()}
              >
                Desktop {releaseLabel(desktopVersion(), desktopBuild())} · WS {WS_PROTOCOL_VERSION}
              </div>
              <p class="mt-1 text-[12px] leading-relaxed text-[#a4a7af]">
                {tr(
                  "Switch between this Mac and remote AnyProjects hosts over SSH tunnel or Tailscale WebSocket.",
                )}
              </p>
            </div>
            <button
              type="button"
              aria-label={tr("Close hosts dialog")}
              disabled={busy()}
              onClick={() => props.onClose()}
              class="ap-icon shrink-0 disabled:opacity-45"
            >
              <Icon name={X} size={16} />
            </button>
          </header>

          <div class="ap-scroll flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 py-4">
            <Show when={errorMessage()}>
              {(err) => (
                <div
                  role="alert"
                  class="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200"
                >
                  {err()}
                </div>
              )}
            </Show>

            <Show when={props.snapshot.endpoint.errorMessage}>
              {(tunnelErr) => (
                <div
                  role="status"
                  class="flex items-center justify-between gap-3 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-100"
                >
                  <span class="min-w-0 break-words">{tunnelErr()}</span>
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() => void handleReconnect()}
                    class="shrink-0 rounded-lg border border-amber-300/35 bg-amber-400/15 px-2.5 py-1 text-[11.5px] font-medium text-amber-100 transition-colors hover:bg-amber-400/25 disabled:opacity-45"
                  >
                    {tr("Retry")}
                  </button>
                </div>
              )}
            </Show>

            {/* Registered Hosts */}
            <section class="space-y-2.5" aria-label={tr("Registered Hosts")}>
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#a4a7af]">
                  {tr("Saved Hosts")}
                </h3>
                <button
                  type="button"
                  disabled={busy()}
                  onClick={() => void handleReconnect()}
                  class="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11.5px] font-medium text-zinc-300 transition-colors hover:bg-white/[0.09] hover:text-white disabled:opacity-45"
                >
                  <Icon name={RefreshCw} size={12} />
                  <span>{tr("Reconnect Active")}</span>
                </button>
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
                      <div
                        data-desktop-host-item={host.id}
                        class={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-3 transition-colors ${
                          isActive()
                            ? "border-[#89baff]/30 bg-[#89baff]/[0.07] ring-1 ring-inset ring-[#89baff]/15"
                            : "border-white/[0.08] bg-white/[0.025] hover:border-white/[0.14] hover:bg-white/[0.04]"
                        }`}
                      >
                        <div class="flex min-w-0 flex-1 basis-52 items-center gap-3 [overflow-wrap:anywhere]">
                          <span
                            class={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                              isActive()
                                ? "border-[#89baff]/25 bg-[#89baff]/12 text-[#a2d5ff]"
                                : "border-white/10 bg-white/[0.04] text-[#a4a7af]"
                            }`}
                          >
                            <Icon name={host.isLocal ? Laptop : Server} size={15} />
                          </span>
                          <div class="min-w-0 flex-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <span class="truncate text-[13px] font-semibold text-zinc-100">
                                {displayName()}
                              </span>
                              <Show when={isActive()}>
                                <span class="inline-flex items-center gap-1.5 rounded-full border border-[#89baff]/25 bg-[#89baff]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#cbe5ff]">
                                  <span
                                    class={`h-1.5 w-1.5 shrink-0 rounded-full ${wsDotClass()}`}
                                  />
                                  {tr("Active · {status}", { status: tr(props.wsStatus) })}
                                </span>
                              </Show>
                              <Show when={isActive() && activeTunnelLabel()}>
                                {(label) => (
                                  <span
                                    class={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                                      props.snapshot.endpoint.tunnelState === "connected"
                                        ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-300"
                                        : props.snapshot.endpoint.tunnelState === "error"
                                          ? "border-rose-400/30 bg-rose-500/12 text-rose-200"
                                          : "border-amber-400/30 bg-amber-500/12 text-amber-200"
                                    }`}
                                  >
                                    {label()}
                                  </span>
                                )}
                              </Show>
                            </div>
                            <Show when={props.pool}>
                              {(pool) => (
                                <p
                                  class={
                                    connection()?.phase === "error" || duplicate()
                                      ? "mt-1 text-xs text-amber-200"
                                      : "mt-1 text-xs text-zinc-300"
                                  }
                                >
                                  {pool().status(host.id)}
                                </p>
                              )}
                            </Show>
                            <Show when={props.pool && isActive() && !host.isLocal}>
                              <p class="mt-1 text-xs text-zinc-400">
                                {tr("Disconnecting returns you to this Mac.")}
                              </p>
                            </Show>
                            <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[#a4a7af]">
                              <span class={host.transport.kind === "local" ? "" : "font-mono"}>
                                {formatDesktopHostTransportLabel(host.transport)}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>{formatDesktopHostAuthLabel(host)}</span>
                            </div>
                          </div>
                        </div>

                        <div class="flex flex-wrap items-center gap-1.5">
                          <Show when={!isActive() && !duplicate()}>
                            <button
                              type="button"
                              disabled={busy()}
                              onClick={() => void handleSelect(host.id)}
                              class="rounded-lg border border-[#89baff]/30 bg-[#89baff]/14 px-2.5 py-1 text-[11.5px] font-medium text-[#cbe5ff] transition-colors hover:bg-[#89baff]/22 disabled:opacity-45"
                            >
                              {props.pool ? tr("Show") : tr("Connect")}
                            </button>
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
                            <button
                              type="button"
                              disabled={busy()}
                              class={controlClass}
                              onClick={() => void handleReconnect(host.id)}
                            >
                              {tr("Retry")}
                            </button>
                          </Show>
                          <Show when={!host.isLocal}>
                            <Show when={props.pool && connection()}>
                              <button
                                type="button"
                                disabled={busy()}
                                class={controlClass}
                                onClick={() => void disconnect()}
                              >
                                {tr("Disconnect host")}
                              </button>
                            </Show>
                            <Show when={!connection() && props.onConnectHost}>
                              {(connect) => (
                                <button
                                  type="button"
                                  disabled={busy()}
                                  class={controlClass}
                                  onClick={() =>
                                    void act(
                                      () => connect()(host.id),
                                      () => tr("Connection failed"),
                                    )
                                  }
                                >
                                  {tr("Connect")}
                                </button>
                              )}
                            </Show>
                            <button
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
                              class="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11.5px] font-medium text-zinc-300 transition-colors hover:bg-white/[0.09] hover:text-white disabled:opacity-45"
                            >
                              {tr("Edit")}
                            </button>
                            <button
                              type="button"
                              disabled={busy()}
                              onClick={() => void handleRemove(host.id)}
                              class="rounded-lg border border-rose-400/20 bg-rose-500/[0.08] px-2.5 py-1 text-[11.5px] font-medium text-rose-200 transition-colors hover:border-rose-400/35 hover:bg-rose-500/[0.16] disabled:opacity-45"
                            >
                              {tr("Remove")}
                            </button>
                          </Show>
                        </div>
                        <Show when={!host.isLocal}>
                          <div class="w-full space-y-1.5 border-t border-white/10 pt-2.5 text-xs leading-relaxed text-zinc-300 [overflow-wrap:anywhere]">
                            <div class="flex flex-wrap items-center gap-2">
                              <span
                                class="mr-auto text-zinc-100"
                                title={diagnostic().remoteBuildId}
                              >
                                {tr("Remote server")}{" "}
                                {releaseLabel(
                                  diagnostic().remoteVersion,
                                  diagnostic().remoteBuildId,
                                )}{" "}
                                · WS {diagnostic().remoteWsProtocolVersion ?? "—"}
                              </span>
                              <span
                                class="rounded-full px-2 py-0.5 font-medium"
                                classList={{
                                  "bg-emerald-400/10 text-emerald-200":
                                    diagnostic().status === "compatible",
                                  "bg-rose-400/10 text-rose-200":
                                    diagnostic().status === "incompatible",
                                  "bg-white/10 text-zinc-200": diagnostic().status === "unknown",
                                }}
                              >
                                {diagnostic().status === "compatible"
                                  ? tr("Compatible")
                                  : diagnostic().status === "incompatible"
                                    ? tr("Incompatible")
                                    : tr("Unknown")}
                              </span>
                              <Show
                                when={
                                  diagnostic().buildMismatch ||
                                  diagnostic().versionRelation.endsWith("_older")
                                }
                              >
                                <span class="rounded-full bg-amber-400/10 px-2 py-0.5 text-amber-200">
                                  {diagnostic().buildMismatch
                                    ? tr("Different commits")
                                    : diagnostic().versionRelation === "remote_older"
                                      ? tr("Remote is older")
                                      : tr("Desktop is older")}
                                </span>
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
                              <p class="text-amber-100">
                                {tr("Update the AnyProjects server manually on the remote host.")}
                              </p>
                            </Show>
                            <Show when={diagnostic().updateTarget === "desktop"}>
                              <p class="text-amber-100">
                                {tr("Update AnyProjects Desktop manually on this Mac.")}
                              </p>
                            </Show>
                            <Show when={diagnostic().updateTarget === "either"}>
                              <p class="text-amber-100">
                                {tr("These builds come from different Git commits.")}
                              </p>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </section>

            {/* Add / Edit Remote Host Form */}
            <section
              aria-label={tr("Remote Host Form")}
              class="space-y-3.5 rounded-xl border border-white/[0.08] bg-[#101114] p-4"
            >
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-[13px] font-semibold text-zinc-100">
                  {draft().editingId ? tr("Edit Remote Host") : tr("Add Remote Host")}
                </h3>
                <Show when={draft().editingId}>
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() => resetForm("ssh")}
                    class="text-[11.5px] text-[#a4a7af] transition-colors hover:text-zinc-100"
                  >
                    {tr("Cancel edit")}
                  </button>
                </Show>
              </div>

              {/* Transport Mode Selector */}
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => patchDraft({ mode: "ssh" })}
                  class={`rounded-xl border px-3 py-2.5 text-left text-xs transition-colors ${
                    draft().mode === "ssh"
                      ? "border-[#89baff]/35 bg-[#89baff]/[0.09] text-[#e4f2ff] ring-1 ring-inset ring-[#89baff]/15"
                      : "border-white/[0.08] bg-white/[0.02] text-[#a4a7af] hover:border-white/[0.15] hover:bg-white/[0.04] hover:text-zinc-200"
                  }`}
                >
                  <div class="flex items-center gap-1.5 font-semibold">
                    <Icon name={Terminal} size={14} />
                    <span>{tr("SSH Tunnel (Recommended)")}</span>
                  </div>
                  <div class="mt-1 text-[11px] leading-snug opacity-80">
                    {tr("Forwards remote 43120 via ~/.ssh/config over Tailnet/LAN")}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => patchDraft({ mode: "ws" })}
                  class={`rounded-xl border px-3 py-2.5 text-left text-xs transition-colors ${
                    draft().mode === "ws"
                      ? "border-[#89baff]/35 bg-[#89baff]/[0.09] text-[#e4f2ff] ring-1 ring-inset ring-[#89baff]/15"
                      : "border-white/[0.08] bg-white/[0.02] text-[#a4a7af] hover:border-white/[0.15] hover:bg-white/[0.04] hover:text-zinc-200"
                  }`}
                >
                  <div class="flex items-center gap-1.5 font-semibold">
                    <Icon name={Globe} size={14} />
                    <span>{tr("WebSocket URL")}</span>
                  </div>
                  <div class="mt-1 text-[11px] leading-snug opacity-80">
                    {tr("Tailscale Serve (wss://*.ts.net/ws) or custom URL + token")}
                  </div>
                </button>
              </div>

              <form
                class="space-y-3.5"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void saveDraft(true);
                }}
              >
                <label class="block space-y-1.5">
                  <span class="text-[11.5px] font-medium text-zinc-300">{tr("Display name")}</span>
                  <input
                    type="text"
                    placeholder={tr("e.g. Studio Mac mini")}
                    value={draft().name}
                    onInput={(ev) => patchDraft({ name: ev.currentTarget.value })}
                    class={inputClass}
                  />
                </label>

                <Show when={draft().mode === "ssh"}>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label class="block space-y-1.5 sm:col-span-2">
                      <span class="text-[11.5px] font-medium text-zinc-300">
                        {tr("SSH host or alias")}
                      </span>
                      <input
                        type="text"
                        placeholder={tr("my-mac-mini or user@100.x.y.z")}
                        value={draft().sshTarget}
                        onInput={(ev) => patchDraft({ sshTarget: ev.currentTarget.value })}
                        class={`${inputClass} font-mono`}
                      />
                    </label>
                    <label class="block space-y-1.5">
                      <span class="text-[11.5px] font-medium text-zinc-300">
                        {tr("Remote port")}
                      </span>
                      <input
                        type="text"
                        inputMode="numeric"
                        placeholder="43120"
                        value={draft().remotePort}
                        onInput={(ev) => patchDraft({ remotePort: ev.currentTarget.value })}
                        class={`${inputClass} font-mono`}
                      />
                    </label>
                  </div>

                  <label class="flex items-start gap-2.5 text-[12px] leading-relaxed text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft().fetchRemoteLocalToken}
                      onChange={(ev) =>
                        patchDraft({ fetchRemoteLocalToken: ev.currentTarget.checked })
                      }
                      class="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-white/20 bg-[#16181c] accent-[#a2d5ff]"
                    />
                    <span>
                      {tParts(
                        "Auto-fetch remote {file} over SSH when no token is stored (Full access)",
                        {
                          file: (
                            <code class="rounded bg-white/[0.06] px-1 py-0.5 font-mono text-[11px] text-zinc-200">
                              local-ws.token
                            </code>
                          ),
                        },
                      )}
                    </span>
                  </label>

                  <div>
                    <button
                      type="button"
                      aria-expanded={showAdvancedSsh()}
                      onClick={() => setShowAdvancedSsh((v) => !v)}
                      class="inline-flex items-center gap-1.5 rounded-md py-1 text-[11.5px] font-medium text-[#a4a7af] transition-colors hover:text-zinc-100"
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
                    </button>
                    <Show when={showAdvancedSsh()}>
                      <div class="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <label class="block space-y-1.5">
                          <span class="text-[11.5px] font-medium text-zinc-300">
                            {tr("SSH port")}
                          </span>
                          <input
                            type="text"
                            inputMode="numeric"
                            placeholder="22"
                            value={draft().sshPort}
                            onInput={(ev) => patchDraft({ sshPort: ev.currentTarget.value })}
                            class={`${inputClass} font-mono`}
                          />
                        </label>
                        <label class="block space-y-1.5 sm:col-span-2">
                          <span class="text-[11.5px] font-medium text-zinc-300">
                            {tr("Identity file (optional)")}
                          </span>
                          <input
                            type="text"
                            placeholder="~/.ssh/id_rsa"
                            value={draft().identityFile}
                            onInput={(ev) => patchDraft({ identityFile: ev.currentTarget.value })}
                            class={`${inputClass} font-mono`}
                          />
                        </label>
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={draft().mode === "ws"}>
                  <label class="block space-y-1.5">
                    <span class="text-[11.5px] font-medium text-zinc-300">
                      {tr("Server URL (paste quick-connect URL or wss:// endpoint)")}
                    </span>
                    <input
                      type="text"
                      placeholder="wss://my-mac.tailnet.ts.net/ws"
                      value={draft().wsUrl}
                      onInput={(ev) => handleWsUrlInput(ev.currentTarget.value)}
                      class={`${inputClass} font-mono`}
                    />
                  </label>
                </Show>

                <label class="block space-y-1.5">
                  <span class="text-[11.5px] font-medium text-zinc-300">
                    {draft().mode === "ssh"
                      ? tr("Pairing or local token (optional — overrides auto-fetch)")
                      : tr("Pairing token (apd_...)")}
                  </span>
                  <input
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
                    class={`${inputClass} font-mono`}
                  />
                </label>

                <Show when={editingHost()?.hasStoredToken}>
                  <label class="flex items-center gap-2 text-[12px] text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft().clearStoredToken}
                      onChange={(ev) =>
                        patchDraft({
                          clearStoredToken: ev.currentTarget.checked,
                          ...(ev.currentTarget.checked ? { token: "" } : {}),
                        })
                      }
                      class="h-3.5 w-3.5 rounded border-white/20 bg-[#16181c] accent-[#a2d5ff]"
                    />
                    <span>{tr("Clear stored token")}</span>
                  </label>
                </Show>

                <div class="flex items-center justify-end gap-2 border-t border-white/[0.06] pt-3.5">
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() => void saveDraft(false)}
                    class="rounded-lg border border-white/12 bg-white/[0.05] px-3.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.1] hover:text-white disabled:opacity-45"
                  >
                    {tr("Save")}
                  </button>
                  <button
                    type="submit"
                    hidden={!!draft().editingId}
                    disabled={busy()}
                    class="rounded-lg bg-[#a2d5ff] px-4 py-1.5 text-xs font-semibold text-[#102538] transition-colors hover:bg-[#c2e5ff] disabled:opacity-45"
                  >
                    {tr("Save & Connect")}
                  </button>
                </div>
              </form>
            </section>
          </div>
        </div>
      </div>
    </Show>
  );
}
