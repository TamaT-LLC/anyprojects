import {
  type DaemonStatusSnapshot,
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  DEFAULT_REMOTE_SCOPE,
  type IssuedDeviceToken,
  isPairedDeviceActive,
  type PairedDeviceRecord,
  type RemoteAuthContext,
  type RemoteScope,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { formatConnectionModeLabel, PAIRING_TOKEN_QUERY_PARAM } from "../remote-auth.js";
import { ConfirmAction } from "./ConfirmationDialog.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface DeviceTtlOption {
  readonly id: string;
  readonly label: string;
  readonly ttlMs: number | null;
}

export const DEVICE_TTL_OPTIONS: readonly DeviceTtlOption[] = [
  { id: "1d", label: "1 day", ttlMs: ONE_DAY_MS },
  { id: "7d", label: "7 days", ttlMs: 7 * ONE_DAY_MS },
  { id: "30d", label: "30 days", ttlMs: DEFAULT_DEVICE_TOKEN_TTL_MS },
  { id: "never", label: "Never expires", ttlMs: null },
];

export const DEFAULT_DEVICE_TTL_OPTION_ID = "30d";

export const REMOTE_SCOPE_OPTIONS: readonly {
  readonly value: RemoteScope;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: "supervisor",
    label: "Supervisor",
    description: "Read + Approve/Deny Only",
  },
  {
    value: "full",
    label: "Full",
    description: "Full Prompt & Control",
  },
];

export function resolveDeviceTtlMs(optionId: string): number | null {
  const option = DEVICE_TTL_OPTIONS.find((entry) => entry.id === optionId);
  return option ? option.ttlMs : DEFAULT_DEVICE_TOKEN_TTL_MS;
}

/** Quick-connect URL for the remote device; the token is stripped from the URL on first load. */
export function buildPairingQuickUrl(serveUrl: string | null, token: string): string | null {
  if (!serveUrl) {
    return null;
  }
  try {
    const url = new URL(serveUrl);
    url.searchParams.set(PAIRING_TOKEN_QUERY_PARAM, token);
    return url.toString();
  } catch {
    return null;
  }
}

export type PairedDeviceDisplayStatus = "active" | "revoked" | "expired";

export function resolvePairedDeviceStatus(
  device: PairedDeviceRecord,
  nowMs: number,
): PairedDeviceDisplayStatus {
  if (device.revokedAt !== null) {
    return "revoked";
  }
  return isPairedDeviceActive(device, nowMs) ? "active" : "expired";
}

/** Active devices first (newest first), then expired / revoked. */
export function sortPairedDevices(
  devices: readonly PairedDeviceRecord[],
  nowMs: number,
): PairedDeviceRecord[] {
  return [...devices].sort((a, b) => {
    const aActive = isPairedDeviceActive(a, nowMs) ? 0 : 1;
    const bActive = isPairedDeviceActive(b, nowMs) ? 0 : 1;
    if (aActive !== bActive) {
      return aActive - bActive;
    }
    return b.createdAt - a.createdAt;
  });
}

function formatTimestamp(ms: number | null, emptyLabel: string): string {
  if (ms === null || !Number.isFinite(ms)) {
    return emptyLabel;
  }
  return new Date(ms).toLocaleString();
}

function deviceStatusClass(status: PairedDeviceDisplayStatus): string {
  switch (status) {
    case "active":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
    case "expired":
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
    case "revoked":
      return "border-zinc-600 bg-zinc-800 text-zinc-400";
  }
}

export interface IssueDeviceTokenFormInput {
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly ttlMs: number | null;
}

export interface RemoteAccessPanelProps {
  readonly authContext: RemoteAuthContext;
  readonly tailscaleStatus: TailscaleStatus | null;
  readonly daemonStatus: DaemonStatusSnapshot | null;
  readonly pairedDevices: readonly PairedDeviceRecord[];
  readonly issuedDeviceToken: IssuedDeviceToken | null;
  readonly isConnected: boolean;
  readonly nowMs: number;
  readonly canConfigureTailscale: boolean;
  readonly canIssueDeviceToken: boolean;
  readonly canRevokeDeviceToken: boolean;
  readonly canBeginDrain: boolean;
  readonly onConfigureTailscaleServe: (enabled: boolean) => void;
  readonly onIssueDeviceToken: (input: IssueDeviceTokenFormInput) => boolean;
  readonly onRevokeDeviceToken: (deviceId: string) => void;
  readonly onDismissIssuedToken: () => void;
  readonly onBeginDrain: () => void;
}

export function RemoteAccessPanel(props: RemoteAccessPanelProps) {
  const [revoking, setRevoking] = createSignal<string>();
  const [pause, setPause] = createSignal(false);
  const [deviceName, setDeviceName] = createSignal("");
  const [scope, setScope] = createSignal<RemoteScope>(DEFAULT_REMOTE_SCOPE);
  const [ttlOptionId, setTtlOptionId] = createSignal(DEFAULT_DEVICE_TTL_OPTION_ID);

  const modeLabel = createMemo(() => formatConnectionModeLabel(props.authContext));
  const isLocal = createMemo(() => props.authContext.mode === "local");
  const serveActive = createMemo(() => props.tailscaleStatus?.serveActive === true);
  const sortedDevices = createMemo(() => sortPairedDevices(props.pairedDevices, props.nowMs));
  const activeDeviceCount = createMemo(
    () => props.pairedDevices.filter((d) => isPairedDeviceActive(d, props.nowMs)).length,
  );
  const issuedQuickUrl = createMemo(() => {
    const issued = props.issuedDeviceToken;
    return issued
      ? buildPairingQuickUrl(props.tailscaleStatus?.serveUrl ?? null, issued.token)
      : null;
  });
  const isDraining = createMemo(() => props.daemonStatus?.phase === "draining");
  const canSubmitPairing = createMemo(
    () => props.isConnected && props.canIssueDeviceToken && deviceName().trim().length > 0,
  );

  const handleIssue = (ev: SubmitEvent) => {
    ev.preventDefault();
    if (!canSubmitPairing()) {
      return;
    }
    const sent = props.onIssueDeviceToken({
      deviceName: deviceName().trim(),
      scope: scope(),
      ttlMs: resolveDeviceTtlMs(ttlOptionId()),
    });
    if (sent) {
      setDeviceName("");
    }
  };

  const fieldClass =
    "w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11.5px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50";

  return (
    <section aria-label="Remote Access Panel" class="space-y-3">
      {/* Connection mode */}
      <div class="flex items-center justify-between px-0.5">
        <span class="text-[12px] font-semibold tracking-tight text-zinc-100">Remote Access</span>
        <span
          data-remote-mode={props.authContext.mode}
          data-remote-scope={props.authContext.scope}
          class={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${
            isLocal()
              ? "border-zinc-700 bg-zinc-800 text-zinc-300"
              : props.authContext.scope === "full"
                ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                : "border-amber-500/40 bg-amber-500/15 text-amber-200"
          }`}
        >
          {modeLabel()}
        </span>
      </div>
      <Show when={props.authContext.mode === "remote" ? props.authContext : null}>
        {(remote) => (
          <p class="rounded-lg border border-zinc-800 bg-zinc-900/50 px-2.5 py-1.5 text-[11px] text-zinc-300">
            Connected as paired device <span class="font-mono">{remote().deviceName}</span>. Pairing
            and Tailscale configuration are local-only.
          </p>
        )}
      </Show>

      {/* Tailscale status */}
      <section
        aria-label="Tailscale Status"
        class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
            Tailscale
          </span>
          <span
            data-tailscale-serve-active={serveActive() ? "true" : "false"}
            class={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
              serveActive()
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-700 bg-zinc-800 text-zinc-400"
            }`}
          >
            {serveActive() ? "Serve active" : "Serve off"}
          </span>
        </div>
        <Show
          when={props.tailscaleStatus}
          fallback={<p class="text-[11px] text-zinc-500">Tailscale status not reported yet.</p>}
        >
          {(ts) => (
            <>
              <p class="ap-help">
                {!ts().installed
                  ? "Install Tailscale on the host to use this connection."
                  : !ts().running
                    ? "Start Tailscale on the host to share this workspace."
                    : serveActive()
                      ? "Paired devices can connect through Tailscale."
                      : "Enable Serve to let paired devices connect through Tailscale."}
              </p>
              <details class="ap-diagnostics" open={!!ts().error}>
                <summary>Network details</summary>
                <dl class="space-y-1 font-mono text-[11px]">
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">installed</dt>
                    <dd class={ts().installed ? "text-emerald-300" : "text-rose-300"}>
                      {ts().installed ? "yes" : "no"}
                    </dd>
                  </div>
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">running</dt>
                    <dd class={ts().running ? "text-emerald-300" : "text-amber-300"}>
                      {ts().running ? "yes" : "no"}
                    </dd>
                  </div>
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">dns name</dt>
                    <dd class="truncate text-zinc-300">{ts().dnsName ?? "—"}</dd>
                  </div>
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">serve url</dt>
                    <dd class="truncate text-sky-300">{ts().serveUrl ?? "—"}</dd>
                  </div>
                  <Show when={ts().error}>
                    {(err) => (
                      <div class="rounded border border-rose-500/30 bg-rose-950/40 px-2 py-1 text-[10.5px] text-rose-300 break-words">
                        {err()}
                      </div>
                    )}
                  </Show>
                </dl>
              </details>
            </>
          )}
        </Show>
        <button
          type="button"
          aria-label={serveActive() ? "Disable Tailscale Serve" : "Enable Tailscale Serve"}
          disabled={
            !props.isConnected ||
            !props.canConfigureTailscale ||
            (!serveActive() && props.tailscaleStatus?.running !== true)
          }
          onClick={() => props.onConfigureTailscaleServe(!serveActive())}
          class="w-full rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11.5px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
        >
          {serveActive() ? "Disable Tailscale Serve" : "Enable Tailscale Serve"}
        </button>
        <Show when={!props.canConfigureTailscale}>
          <p class="text-[10.5px] text-zinc-500">Configure Serve on the host computer.</p>
        </Show>
      </section>

      {/* One-time issued token */}
      <Show when={props.issuedDeviceToken}>
        {(issued) => (
          <section
            aria-label="Issued Pairing Token"
            data-issued-token-device={issued().device.id}
            class="space-y-2 rounded-xl border border-emerald-500/40 bg-emerald-950/30 p-3"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="text-[10.5px] font-semibold uppercase tracking-wider text-emerald-300">
                Pairing token for {issued().device.deviceName}
              </span>
              <span class="font-mono text-[10px] text-emerald-300/90">shown once</span>
            </div>
            <code
              data-issued-token="true"
              class="block select-all break-all rounded border border-emerald-500/30 bg-zinc-950 px-2 py-1.5 font-mono text-[11px] text-emerald-100"
            >
              {issued().token}
            </code>
            <Show when={issuedQuickUrl()}>
              {(url) => (
                <div class="space-y-0.5">
                  <span class="text-[10px] text-emerald-300/90">Quick connect URL</span>
                  <code class="block select-all break-all rounded border border-emerald-500/20 bg-zinc-950 px-2 py-1 font-mono text-[10.5px] text-emerald-200">
                    {url()}
                  </code>
                </div>
              )}
            </Show>
            <p class="text-[10.5px] text-emerald-200/80">
              Copy it now: the raw token is never stored and cannot be shown again.
            </p>
            <button
              type="button"
              aria-label="Dismiss Token"
              onClick={() => props.onDismissIssuedToken()}
              class="w-full rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11.5px] font-semibold text-emerald-100 hover:bg-emerald-500/25"
            >
              Dismiss Token
            </button>
          </section>
        )}
      </Show>

      {/* Pair new device (local only) */}
      <Show when={props.canIssueDeviceToken}>
        <details class="ap-pair" open={props.pairedDevices.length === 0}>
          <summary>Pair a device</summary>
          <form
            aria-label="Pair New Device"
            onSubmit={handleIssue}
            class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
          >
            <span class="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
              Device name
            </span>
            <input
              type="text"
              aria-label="Device Name"
              placeholder="e.g. Work phone"
              value={deviceName()}
              onInput={(ev) => setDeviceName(ev.currentTarget.value)}
              class={fieldClass}
            />
            <fieldset aria-label="Device Scope" class="space-y-1">
              <For each={REMOTE_SCOPE_OPTIONS}>
                {(option) => (
                  <label class="flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                    <input
                      type="radio"
                      name="remote-device-scope"
                      aria-label={`Scope: ${option.label}`}
                      value={option.value}
                      checked={scope() === option.value}
                      onChange={() => setScope(option.value)}
                      class="accent-sky-500"
                    />
                    <span class="font-medium">{option.label}</span>
                    <span class="text-zinc-500">— {option.description}</span>
                  </label>
                )}
              </For>
            </fieldset>
            <label class="ap-help">
              Access duration
              <select
                aria-label="Token Lifetime"
                value={ttlOptionId()}
                onChange={(ev) => setTtlOptionId(ev.currentTarget.value)}
                class={fieldClass}
              >
                <For each={DEVICE_TTL_OPTIONS}>
                  {(option) => <option value={option.id}>{option.label}</option>}
                </For>
              </select>
            </label>
            <button
              type="submit"
              disabled={!canSubmitPairing()}
              class="w-full rounded-md bg-sky-600 px-2.5 py-1.5 text-[11.5px] font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              Generate Pairing Token
            </button>
          </form>
        </details>
      </Show>

      {/* Paired devices */}
      <section aria-label="Paired Devices" class="space-y-2">
        <div class="flex items-center justify-between px-0.5">
          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Paired Devices
          </span>
          <span class="font-mono text-[10px] text-zinc-500">
            {activeDeviceCount()} active / {props.pairedDevices.length}
          </span>
        </div>
        <Show
          when={sortedDevices().length > 0}
          fallback={
            <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-3 text-center text-[11.5px] text-zinc-500">
              No paired devices
            </div>
          }
        >
          <ul class="space-y-1.5">
            <For each={sortedDevices()}>
              {(device) => {
                const status = () => resolvePairedDeviceStatus(device, props.nowMs);
                return (
                  <li
                    data-paired-device-id={device.id}
                    data-paired-device-status={status()}
                    class="space-y-1 rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-2"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span class="truncate text-[12px] font-medium text-zinc-100">
                        {device.deviceName}
                      </span>
                      <div class="flex shrink-0 items-center gap-1">
                        <span
                          data-device-scope={device.scope}
                          class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${
                            device.scope === "full"
                              ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                              : "border-amber-500/40 bg-amber-500/15 text-amber-200"
                          }`}
                        >
                          {device.scope}
                        </span>
                        <span
                          class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${deviceStatusClass(status())}`}
                        >
                          {status()}
                        </span>
                      </div>
                    </div>
                    <div class="ap-help">
                      <div>
                        {device.lastUsedAt
                          ? `Last used ${formatTimestamp(device.lastUsedAt, "")}`
                          : "Never used"}
                      </div>
                      <div>
                        {device.expiresAt
                          ? `Expires ${formatTimestamp(device.expiresAt, "")}`
                          : "No expiry"}
                      </div>
                    </div>
                    <Show when={status() !== "revoked" && props.canRevokeDeviceToken}>
                      <button
                        type="button"
                        data-revoke-device={device.id}
                        aria-label={`Revoke device ${device.deviceName}`}
                        disabled={!props.isConnected}
                        onClick={() => setRevoking(device.id)}
                        class="w-full rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[10.5px] font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                      >
                        Revoke access
                      </button>
                      <Show when={revoking() === device.id}>
                        <ConfirmAction
                          title={`Revoke access for ${device.deviceName}?`}
                          description="The device will disconnect and will need a new pairing token to reconnect."
                          action="Revoke access"
                          disabled={!props.isConnected || !props.canRevokeDeviceToken}
                          onClose={() => setRevoking(undefined)}
                          onConfirm={() => props.onRevokeDeviceToken(device.id)}
                        />
                      </Show>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </section>

      {/* Daemon lifecycle */}
      <section
        aria-label="Daemon Lifecycle"
        class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
            Host service
          </span>
          <span
            data-daemon-phase={props.daemonStatus?.phase ?? "unknown"}
            class="font-mono text-[10.5px] text-zinc-400"
          >
            {props.daemonStatus
              ? `${props.daemonStatus.phase} · v${props.daemonStatus.version}`
              : "status unavailable"}
          </span>
        </div>
        <Show when={props.daemonStatus}>
          {(daemon) => (
            <div class="grid grid-cols-3 gap-1.5 font-mono text-[10.5px] text-zinc-400">
              <span>turns {daemon().activeTurnCount}</span>
              <span>workers {daemon().activeWorkerCount}</span>
              <span>approvals {daemon().pendingPermissionCount}</span>
            </div>
          )}
        </Show>
        <button
          type="button"
          aria-label="Begin Daemon Drain"
          disabled={
            !props.isConnected || !props.canBeginDrain || isDraining() || !props.daemonStatus
          }
          onClick={() => setPause(true)}
          class="w-full rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11.5px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
        >
          {isDraining() ? "Waiting for active work…" : "Pause new work for an update"}
        </button>
        <Show when={pause()}>
          <ConfirmAction
            title="Pause new work on this host?"
            description="Active work can finish. All projects will stop accepting new work until you resume."
            action="Pause new work"
            disabled={
              !props.isConnected || !props.canBeginDrain || isDraining() || !props.daemonStatus
            }
            onClose={() => setPause(false)}
            onConfirm={props.onBeginDrain}
          />
        </Show>
      </section>
    </section>
  );
}
