import {
  DEFAULT_REMOTE_DAEMON_PORT,
  type DesktopHostMutationResult,
  type DesktopHostSummary,
  type DesktopHostsSnapshot,
  type DesktopTunnelState,
  describeDesktopHostTransport,
  parseDesktopQuickConnectUrl,
  type UpsertDesktopHostInput,
  validateUpsertDesktopHostInput,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";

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
  | { readonly ok: false; readonly error: string } {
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
      return { ok: false, error: "SSH port must be a valid integer." };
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
    return validated;
  }
  return { ok: true, input: candidate };
}

export function formatDesktopHostAuthLabel(host: DesktopHostSummary): string {
  switch (host.authKind) {
    case "local_daemon":
      return "Local token";
    case "ssh_auto_local_token":
      return "SSH auto local token";
    case "pairing_token":
      return "Pairing token";
    case "local_token":
      return "Stored local token";
    case "none":
      return "Prompt on connect";
  }
}

export function formatDesktopTunnelStatusLabel(state: DesktopTunnelState): string | null {
  switch (state) {
    case "starting":
      return "Starting SSH tunnel…";
    case "connected":
      return "SSH tunnel active";
    case "error":
      return "Tunnel error";
    case "not_applicable":
      return null;
  }
}

import type { ConnectionStatus } from "../ws-client.js";

export interface DesktopHostsDialogProps {
  readonly open: boolean;
  readonly snapshot: DesktopHostsSnapshot;
  readonly wsStatus: ConnectionStatus;
  readonly onClose: () => void;
  readonly onSelectHost: (hostId: string) => Promise<DesktopHostMutationResult>;
  readonly onUpsertHost: (input: UpsertDesktopHostInput) => Promise<DesktopHostMutationResult>;
  readonly onRemoveHost: (hostId: string) => Promise<DesktopHostMutationResult>;
  readonly onReconnectHost: () => Promise<DesktopHostMutationResult>;
}

export function DesktopHostsDialog(props: DesktopHostsDialogProps) {
  const [draft, setDraft] = createSignal<DesktopHostFormDraft>(createEmptyDesktopHostDraft("ssh"));
  const [showAdvancedSsh, setShowAdvancedSsh] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);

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

  const handleSelect = async (hostId: string) => {
    if (busy()) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const result = await props.onSelectHost(hostId);
      if (!result.ok) {
        setErrorMessage(result.message ?? "Failed to switch host.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (hostId: string) => {
    if (busy()) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const result = await props.onRemoveHost(hostId);
      if (!result.ok) {
        setErrorMessage(result.message ?? "Failed to remove host.");
      } else if (draft().editingId === hostId) {
        resetForm("ssh");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReconnect = async () => {
    if (busy()) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const result = await props.onReconnectHost();
      if (!result.ok) {
        setErrorMessage(result.message ?? "Failed to reconnect.");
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
      setErrorMessage(built.error);
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const saved = await props.onUpsertHost(built.input);
      if (!saved.ok) {
        setErrorMessage(saved.message ?? "Failed to save host.");
        return;
      }
      if (connectImmediately && saved.hostId) {
        const selected = await props.onSelectHost(saved.hostId);
        if (!selected.ok) {
          setErrorMessage(selected.message ?? "Host saved, but switching failed.");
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
      <div
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
        role="dialog"
        aria-modal="true"
        aria-label="Manage Remote Hosts"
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
        <div class="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl">
          <header class="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
            <div>
              <h2 class="text-sm font-semibold tracking-tight text-zinc-100">AnyProjects Hosts</h2>
              <p class="mt-0.5 text-[11.5px] text-zinc-400">
                Switch between this Mac and remote AnyProjects hosts over SSH tunnel or Tailscale
                WebSocket.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close hosts dialog"
              disabled={busy()}
              onClick={() => props.onClose()}
              class="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
            >
              Close
            </button>
          </header>

          <div class="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            <Show when={errorMessage()}>
              {(err) => (
                <div
                  role="alert"
                  class="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
                >
                  {err()}
                </div>
              )}
            </Show>

            <Show when={props.snapshot.endpoint.errorMessage}>
              {(tunnelErr) => (
                <div
                  role="status"
                  class="flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/35 px-3 py-2 text-xs text-amber-100"
                >
                  <span class="min-w-0 break-words">{tunnelErr()}</span>
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() => void handleReconnect()}
                    class="shrink-0 rounded-md border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/30 disabled:opacity-50"
                  >
                    Retry
                  </button>
                </div>
              )}
            </Show>

            {/* Registered Hosts */}
            <section class="space-y-2" aria-label="Registered Hosts">
              <div class="flex items-center justify-between">
                <h3 class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Saved Hosts
                </h3>
                <button
                  type="button"
                  disabled={busy()}
                  onClick={() => void handleReconnect()}
                  class="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                >
                  Reconnect Active
                </button>
              </div>

              <div class="space-y-2">
                <For each={props.snapshot.hosts}>
                  {(host) => {
                    const isActive = () => host.id === props.snapshot.activeHostId;
                    return (
                      <div
                        data-desktop-host-item={host.id}
                        class={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 ${
                          isActive()
                            ? "border-sky-500/50 bg-sky-950/25"
                            : "border-zinc-800 bg-zinc-900/50"
                        }`}
                      >
                        <div class="min-w-0 flex-1">
                          <div class="flex flex-wrap items-center gap-2">
                            <span class="truncate text-[13px] font-semibold text-zinc-100">
                              {host.name}
                            </span>
                            <Show when={isActive()}>
                              <span class="rounded-full border border-sky-500/40 bg-sky-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-sky-200">
                                Active · {props.wsStatus}
                              </span>
                            </Show>
                            <Show when={isActive() && activeTunnelLabel()}>
                              {(label) => (
                                <span
                                  class={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                                    props.snapshot.endpoint.tunnelState === "connected"
                                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                                      : props.snapshot.endpoint.tunnelState === "error"
                                        ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                                        : "border-amber-500/40 bg-amber-500/15 text-amber-200"
                                  }`}
                                >
                                  {label()}
                                </span>
                              )}
                            </Show>
                          </div>
                          <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-400">
                            <span class="font-mono">
                              {describeDesktopHostTransport(host.transport)}
                            </span>
                            <span>·</span>
                            <span>{formatDesktopHostAuthLabel(host)}</span>
                          </div>
                        </div>

                        <div class="flex shrink-0 items-center gap-1.5">
                          <Show when={!isActive()}>
                            <button
                              type="button"
                              disabled={busy()}
                              onClick={() => void handleSelect(host.id)}
                              class="rounded-lg border border-sky-500/45 bg-sky-500/15 px-2.5 py-1 text-[11.5px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                            >
                              Connect
                            </button>
                          </Show>
                          <Show when={!host.isLocal}>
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
                              class="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              disabled={busy()}
                              onClick={() => void handleRemove(host.id)}
                              class="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                            >
                              Remove
                            </button>
                          </Show>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </section>

            {/* Add / Edit Remote Host Form */}
            <section
              aria-label="Remote Host Form"
              class="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
            >
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-xs font-semibold text-zinc-100">
                  {draft().editingId ? "Edit Remote Host" : "Add Remote Host"}
                </h3>
                <Show when={draft().editingId}>
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() => resetForm("ssh")}
                    class="text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    Cancel edit
                  </button>
                </Show>
              </div>

              {/* Transport Mode Selector */}
              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => patchDraft({ mode: "ssh" })}
                  class={`rounded-lg border px-3 py-2 text-left text-xs transition ${
                    draft().mode === "ssh"
                      ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <div class="font-semibold">SSH Tunnel (Recommended)</div>
                  <div class="mt-0.5 text-[10.5px] opacity-80">
                    Forwards remote 43120 via ~/.ssh/config over Tailnet/LAN
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => patchDraft({ mode: "ws" })}
                  class={`rounded-lg border px-3 py-2 text-left text-xs transition ${
                    draft().mode === "ws"
                      ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                      : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <div class="font-semibold">WebSocket URL</div>
                  <div class="mt-0.5 text-[10.5px] opacity-80">
                    Tailscale Serve (wss://*.ts.net/ws) or custom URL + token
                  </div>
                </button>
              </div>

              <form
                class="space-y-3"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void saveDraft(true);
                }}
              >
                <label class="block space-y-1">
                  <span class="text-[11px] font-medium text-zinc-300">Display name</span>
                  <input
                    type="text"
                    placeholder="Tanaka Mac mini"
                    value={draft().name}
                    onInput={(ev) => patchDraft({ name: ev.currentTarget.value })}
                    class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                  />
                </label>

                <Show when={draft().mode === "ssh"}>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label class="block space-y-1 sm:col-span-2">
                      <span class="text-[11px] font-medium text-zinc-300">SSH host or alias</span>
                      <input
                        type="text"
                        placeholder="tanakamac-mini or takehiro@100.76.11.85"
                        value={draft().sshTarget}
                        onInput={(ev) => patchDraft({ sshTarget: ev.currentTarget.value })}
                        class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                      />
                    </label>
                    <label class="block space-y-1">
                      <span class="text-[11px] font-medium text-zinc-300">Remote port</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        placeholder="43120"
                        value={draft().remotePort}
                        onInput={(ev) => patchDraft({ remotePort: ev.currentTarget.value })}
                        class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                      />
                    </label>
                  </div>

                  <label class="flex items-start gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft().fetchRemoteLocalToken}
                      onChange={(ev) =>
                        patchDraft({ fetchRemoteLocalToken: ev.currentTarget.checked })
                      }
                      class="mt-0.5 rounded border-zinc-600 bg-zinc-900"
                    />
                    <span>
                      Auto-fetch remote <code class="font-mono text-[11px]">local-ws.token</code>{" "}
                      over SSH when no token is stored (Full access)
                    </span>
                  </label>

                  <div>
                    <button
                      type="button"
                      onClick={() => setShowAdvancedSsh((v) => !v)}
                      class="text-[11px] text-zinc-400 hover:text-zinc-200"
                    >
                      {showAdvancedSsh() ? "▾ Hide advanced SSH options" : "▸ Advanced SSH options"}
                    </button>
                    <Show when={showAdvancedSsh()}>
                      <div class="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <label class="block space-y-1">
                          <span class="text-[11px] font-medium text-zinc-300">SSH port</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            placeholder="22"
                            value={draft().sshPort}
                            onInput={(ev) => patchDraft({ sshPort: ev.currentTarget.value })}
                            class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                          />
                        </label>
                        <label class="block space-y-1 sm:col-span-2">
                          <span class="text-[11px] font-medium text-zinc-300">
                            Identity file (optional)
                          </span>
                          <input
                            type="text"
                            placeholder="~/.ssh/id_rsa"
                            value={draft().identityFile}
                            onInput={(ev) => patchDraft({ identityFile: ev.currentTarget.value })}
                            class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                          />
                        </label>
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={draft().mode === "ws"}>
                  <label class="block space-y-1">
                    <span class="text-[11px] font-medium text-zinc-300">
                      Server URL (paste quick-connect URL or wss:// endpoint)
                    </span>
                    <input
                      type="text"
                      placeholder="wss://tanakamac-mini.tail26c338.ts.net/ws"
                      value={draft().wsUrl}
                      onInput={(ev) => handleWsUrlInput(ev.currentTarget.value)}
                      class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                    />
                  </label>
                </Show>

                <label class="block space-y-1">
                  <span class="text-[11px] font-medium text-zinc-300">
                    {draft().mode === "ssh"
                      ? "Pairing or local token (optional — overrides auto-fetch)"
                      : "Pairing token (apd_...)"}
                  </span>
                  <input
                    type="password"
                    autocomplete="off"
                    placeholder={
                      editingHost()?.hasStoredToken
                        ? "Leave blank to keep stored token"
                        : "apd_... or apl_..."
                    }
                    value={draft().token}
                    disabled={draft().clearStoredToken}
                    onInput={(ev) => patchDraft({ token: ev.currentTarget.value })}
                    class="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none disabled:opacity-50"
                  />
                </label>

                <Show when={editingHost()?.hasStoredToken}>
                  <label class="flex items-center gap-2 text-[11.5px] text-zinc-300">
                    <input
                      type="checkbox"
                      checked={draft().clearStoredToken}
                      onChange={(ev) =>
                        patchDraft({
                          clearStoredToken: ev.currentTarget.checked,
                          ...(ev.currentTarget.checked ? { token: "" } : {}),
                        })
                      }
                      class="rounded border-zinc-600 bg-zinc-900"
                    />
                    <span>Clear stored token</span>
                  </label>
                </Show>

                <div class="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busy()}
                    onClick={() => void saveDraft(false)}
                    class="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button
                    type="submit"
                    disabled={busy()}
                    class="rounded-lg border border-sky-500/50 bg-sky-500/20 px-3.5 py-1.5 text-xs font-semibold text-sky-100 hover:bg-sky-500/30 disabled:opacity-50"
                  >
                    Save &amp; Connect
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
