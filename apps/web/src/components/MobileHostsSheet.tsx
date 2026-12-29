import {
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  type PushPrivacyMode,
  type PushSubscriptionFilter,
} from "@anyprojects/contracts";
import { Fingerprint, QrCode, RefreshCw, Route, Server, ShieldCheck, Trash2, X } from "lucide";
import { createMemo, createSelector, createSignal, For, onCleanup, Show } from "solid-js";
import { locale, t as tr } from "../i18n/index.js";
import {
  DEMO_HOST_ID,
  type MobileHostSummary,
  type MobilePushSettings,
  type MobileRouteTransport,
} from "../mobile-bridge.js";
import { dismissSheet } from "../motion.js";
import { Icon } from "./Icon.js";
import { Badge, Button, Card, Dialog, FieldLabel, Notice, Textarea } from "./ui/index.js";

export const PUSH_FILTER_ITEMS: readonly {
  readonly key: keyof PushSubscriptionFilter;
  readonly label: string;
}[] = [
  {
    key: "untrustedApproval",
    get label() {
      return tr("Untrusted approvals");
    },
  },
  {
    key: "permissionRequested",
    get label() {
      return tr("Permission requests");
    },
  },
  {
    key: "workerFinished",
    get label() {
      return tr("Task finished");
    },
  },
  {
    key: "workerFailed",
    get label() {
      return tr("Task failed");
    },
  },
  {
    key: "quotaFailover",
    get label() {
      return tr("Quota & failover");
    },
  },
  {
    key: "reminderTriggered",
    get label() {
      return tr("Reminders");
    },
  },
  {
    key: "conflictDetected",
    get label() {
      return tr("Merge conflicts");
    },
  },
];

/**
 * Formats the active transport route badge for a mobile host (`LAN E2EE`, `Tailscale E2EE`, `Cloudflare E2EE`).
 */
export function formatRouteE2eeBadge(
  host: Pick<MobileHostSummary, "activeTransport" | "routeKind" | "activeRouteLabel">,
): string {
  if (
    host.routeKind === "lan" ||
    host.activeTransport === "local_mdns" ||
    host.activeTransport === "local_lan"
  ) {
    return "LAN E2EE";
  }
  if (host.routeKind === "tailscale" || host.activeTransport === "tailscale") {
    return "Tailscale E2EE";
  }
  if (host.routeKind === "cloudflared" || host.activeTransport === "cloudflare") {
    return "Cloudflare E2EE";
  }
  if (host.activeRouteLabel && host.activeRouteLabel.trim().length > 0) {
    const trimmed = host.activeRouteLabel.trim();
    return trimmed.endsWith("E2EE") ? trimmed : `${trimmed} E2EE`;
  }
  return tr("Offline");
}

export interface HostRouteDisplayEntry {
  readonly transport: MobileRouteTransport;
  readonly label: string;
  readonly wsUrl: string;
  readonly active: boolean;
}

export interface PreferredTransportOption {
  readonly value: MobileRouteTransport | "auto";
  readonly label: string;
}

const TRANSPORT_OPTION_LABELS: Readonly<Record<MobileRouteTransport | "auto", string>> = {
  get auto() {
    return tr("Auto");
  },
  local_mdns: "LAN",
  local_lan: "LAN",
  tailscale: "Tailscale",
  cloudflare: "Cloudflare",
  get relay() {
    return tr("Custom");
  },
};

/**
 * Returns the host's saved route endpoints in display order with active-route matching.
 */
export function buildHostRouteEntries(
  host: Pick<
    MobileHostSummary,
    | "localUrl"
    | "mdnsUrl"
    | "tailscaleUrl"
    | "cloudflareUrl"
    | "customRouteUrl"
    | "activeTransport"
    | "wsUrl"
  >,
): readonly HostRouteDisplayEntry[] {
  const entries: HostRouteDisplayEntry[] = [];
  const hasSeparateMdns = Boolean(host.mdnsUrl && host.mdnsUrl.trim().length > 0);
  const hasDistinctLanRows = Boolean(
    hasSeparateMdns &&
      host.localUrl &&
      host.localUrl.trim().length > 0 &&
      host.localUrl !== host.mdnsUrl,
  );
  const push = (transport: MobileRouteTransport, label: string, wsUrl: string | undefined) => {
    if (!wsUrl || wsUrl.trim().length === 0) {
      return;
    }
    const isLanMatch =
      !hasDistinctLanRows &&
      (transport === "local_lan" || transport === "local_mdns") &&
      (host.activeTransport === "local_lan" || host.activeTransport === "local_mdns");
    const transportMatches = isLanMatch || host.activeTransport === transport;
    const active =
      host.wsUrl !== undefined
        ? host.wsUrl === wsUrl && (host.activeTransport === undefined || transportMatches)
        : transportMatches;
    entries.push({ transport, label, wsUrl, active });
  };
  if (hasSeparateMdns) {
    push("local_mdns", "LAN (mDNS)", host.mdnsUrl);
    if (host.localUrl && host.localUrl !== host.mdnsUrl) {
      push("local_lan", "LAN", host.localUrl);
    }
  } else {
    push("local_lan", host.activeTransport === "local_mdns" ? "LAN (mDNS)" : "LAN", host.localUrl);
  }
  push("tailscale", "Tailscale", host.tailscaleUrl);
  push("cloudflare", "Cloudflare", host.cloudflareUrl);
  push("relay", tr("Custom"), host.customRouteUrl);
  // Ensure an active secondary route of the same kind (e.g. a preserved LAN URL after resume)
  // is still visible and marked active even when the summary holds only the first URL per kind.
  if (
    host.wsUrl &&
    host.wsUrl.trim().length > 0 &&
    !entries.some((entry) => entry.wsUrl === host.wsUrl)
  ) {
    const transport: MobileRouteTransport = host.activeTransport ?? "local_lan";
    const label = transport === "local_mdns" ? "LAN (mDNS)" : TRANSPORT_OPTION_LABELS[transport];
    entries.push({ transport, label, wsUrl: host.wsUrl, active: true });
  }
  return entries;
}

/**
 * Normalizes a persisted `preferredTransport` to the selector option (`local_mdns` maps to `local_lan`).
 */
export function resolveSelectedPreferredTransport(
  preferredTransport: MobileRouteTransport | "auto" | undefined,
): MobileRouteTransport | "auto" {
  if (!preferredTransport || preferredTransport === "auto") {
    return "auto";
  }
  return preferredTransport === "local_mdns" ? "local_lan" : preferredTransport;
}

/**
 * Builds the `Auto` + available saved transport selector options (retaining a currently selected
 * unavailable transport so the user can always inspect or switch it back to `Auto`).
 */
export function buildPreferredTransportOptions(
  host: Pick<
    MobileHostSummary,
    | "localUrl"
    | "mdnsUrl"
    | "tailscaleUrl"
    | "cloudflareUrl"
    | "customRouteUrl"
    | "preferredTransport"
  >,
): readonly PreferredTransportOption[] {
  const options: PreferredTransportOption[] = [
    {
      value: "auto",
      get label() {
        return tr("Auto");
      },
    },
  ];
  const add = (value: MobileRouteTransport) => {
    if (!options.some((opt) => opt.value === value)) {
      options.push({ value, label: TRANSPORT_OPTION_LABELS[value] });
    }
  };
  if (host.localUrl || host.mdnsUrl) add("local_lan");
  if (host.tailscaleUrl) add("tailscale");
  if (host.cloudflareUrl) add("cloudflare");
  if (host.customRouteUrl) add("relay");
  const selected = resolveSelectedPreferredTransport(host.preferredTransport);
  if (selected !== "auto") {
    add(selected);
  }
  return options;
}

export function resolvePushPrivacyMode(
  settings: MobilePushSettings | null | undefined,
): PushPrivacyMode {
  return settings?.privacyMode === "redacted" ? "redacted" : "summary";
}

export function resolvePushFilter(
  settings: MobilePushSettings | null | undefined,
): PushSubscriptionFilter {
  return settings?.filter ?? DEFAULT_PUSH_SUBSCRIPTION_FILTER;
}

export interface MobileHostsSheetProps {
  readonly open: boolean;
  readonly hosts: readonly MobileHostSummary[];
  readonly activeHostId: string | null;
  readonly activeRouteLabel: string | null;
  readonly pushSettings: MobilePushSettings | null;
  readonly scanningQr?: boolean | undefined;
  readonly scanError?: string | null | undefined;
  readonly onClose: () => void;
  readonly onSelectHost: (hostId: string) => void;
  readonly onRemoveHost: (hostId: string) => void;
  readonly onStartDemo?: (() => void) | undefined;
  readonly onExitDemo?: (() => void) | undefined;
  readonly onPairWithInput?: ((raw: string) => Promise<boolean>) | undefined;
  readonly onScanPairingQr: () => void;
  readonly onReconnectNow?: (() => void) | undefined;
  readonly onSelectPreferredTransport?:
    | ((hostId: string, transport: MobileRouteTransport | "auto") => void)
    | undefined;
  readonly onToggleBiometrics: (hostId: string, enabled: boolean) => void;
  readonly onOpenNotificationSettings?: (() => Promise<void>) | undefined;
  readonly onUpdatePushSettings: (
    hostId: string,
    patch: {
      readonly enabled?: boolean;
      readonly privacyMode?: PushPrivacyMode;
      readonly filter?: PushSubscriptionFilter;
    },
  ) => void;
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function submitPairingInput(
  field: Pick<HTMLTextAreaElement, "value" | "disabled">,
  pair: MobileHostsSheetProps["onPairWithInput"],
) {
  if (!pair || field.disabled || !field.value.trim()) return;
  field.disabled = true;
  try {
    if (await pair(field.value.trim())) field.value = "";
  } finally {
    field.disabled = false;
  }
}

export function MobileHostsSheet(props: MobileHostsSheetProps) {
  const [settingsFailed, setSettingsFailed] = createSignal(false);
  const hostById = createMemo(() => {
    const map = new Map<string, MobileHostSummary>();
    for (const host of props.hosts) {
      map.set(host.hostId, host);
    }
    return map;
  });
  const hostIds = createMemo(() => props.hosts.map((host) => host.hostId), undefined, {
    equals: areStringArraysEqual,
  });
  const isActiveHost = createSelector(() => props.activeHostId);
  const activeHost = createMemo(() =>
    props.activeHostId ? (hostById().get(props.activeHostId) ?? null) : null,
  );
  const activeRouteEntries = createMemo(() => {
    const host = activeHost();
    return host ? buildHostRouteEntries(host) : [];
  });
  const activeTransportOptions = createMemo(() => {
    const host = activeHost();
    return host ? buildPreferredTransportOptions(host) : [];
  });
  const activeSelectedTransport = createMemo(() =>
    resolveSelectedPreferredTransport(activeHost()?.preferredTransport),
  );
  const pushLoading = createMemo(() => props.pushSettings === null);
  const privacyMode = createMemo(() => resolvePushPrivacyMode(props.pushSettings));
  const switchClass = () => `min-w-13 shrink-0 whitespace-nowrap ${pushLoading() ? "w-24" : ""}`;
  const selectPrivacyMode = (mode: PushPrivacyMode) => {
    const host = activeHost();
    if (host && privacyMode() !== mode) {
      props.onUpdatePushSettings(host.hostId, { privacyMode: mode });
    }
  };
  const pushFilter = createMemo(() => resolvePushFilter(props.pushSettings));

  return (
    <Show when={props.open}>
      {(() => {
        let dialogRef: HTMLDialogElement | undefined;

        const dismiss = (event: MouseEvent) =>
          event.detail ? dismissSheet(dialogRef, props.onClose) : props.onClose();
        const previousFocused =
          typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;

        onCleanup(() => {
          if (previousFocused?.isConnected) {
            previousFocused.focus?.();
          }
        });

        return (
          <Dialog
            open
            sheetOnMobile
            onClose={props.onClose}
            closeOnBackdrop={false}
            ref={(el) => {
              dialogRef = el;
            }}
            aria-label={tr("Paired Mac Hosts")}
            aria-modal="true"
            class="ap-mobile-hosts-sheet"
            data-mobile-hosts-sheet="true"
          >
            <div class="ap-mobile-hosts-backdrop" onClick={dismiss} aria-hidden="true" />
            <div class="ap-mobile-hosts-panel ap-scroll">
              <header class="flex items-center justify-between gap-2 pb-3">
                <div class="flex items-center gap-2">
                  <Icon name={Server} size={18} />
                  <div>
                    <h2
                      style={{
                        "font-size": "var(--text-lg)",
                        "font-weight": "var(--weight-semibold)",
                      }}
                    >
                      {tr("Paired Macs")}
                    </h2>
                    <Show when={props.activeRouteLabel}>
                      {(label) => (
                        <p data-active-route-label="true">
                          {props.activeHostId === DEMO_HOST_ID ? tr("Offline Demo") : label()}
                        </p>
                      )}
                    </Show>
                  </div>
                </div>
                <div class="flex items-center gap-1.5">
                  <Show when={props.onReconnectNow}>
                    <Button
                      type="button"
                      aria-label={tr("Reconnect now")}
                      onClick={() => props.onReconnectNow?.()}
                      size="icon"
                      variant="ghost"
                      title={tr("Reconnect now")}
                    >
                      <Icon name={RefreshCw} size={16} />
                    </Button>
                  </Show>
                  <Button
                    ref={(el) => {
                      queueMicrotask(() => {
                        if (el.isConnected) el.focus();
                      });
                    }}
                    type="button"
                    aria-label={tr("Close Paired Macs")}
                    onClick={dismiss}
                    size="icon"
                    variant="ghost"
                  >
                    <Icon name={X} size={17} />
                  </Button>
                </div>
              </header>

              <div class="mt-3 space-y-3">
                <Show
                  when={props.activeHostId !== DEMO_HOST_ID}
                  fallback={
                    <Button
                      type="button"
                      variant="primary"
                      class="w-full p-3"
                      onClick={() => props.onExitDemo?.()}
                    >
                      {tr("Exit Demo")}
                    </Button>
                  }
                >
                  <Button
                    type="button"
                    aria-label={tr("Scan Pairing QR")}
                    disabled={props.scanningQr === true}
                    onClick={() => props.onScanPairingQr()}
                    variant="primary"
                    class="flex w-full items-center justify-center gap-2 px-3 py-2.5"
                  >
                    <Icon name={QrCode} size={17} />
                    <span>{props.scanningQr ? tr("Opening camera…") : tr("Scan Pairing QR")}</span>
                  </Button>

                  <Show when={props.onPairWithInput}>
                    <details class="p-3">
                      <summary class="cursor-pointer">{tr("Paste pairing link or code")}</summary>
                      <form
                        class="mt-3 space-y-2"
                        onSubmit={async (event) => {
                          event.preventDefault();
                          const field = event.currentTarget.querySelector("textarea");
                          if (field) await submitPairingInput(field, props.onPairWithInput);
                        }}
                      >
                        <Textarea
                          required
                          autocomplete="off"
                          spellcheck={false}
                          autocapitalize="off"
                          aria-label={tr("Paste pairing link or code")}
                          class="w-full p-2"
                        />
                        <Button type="submit" variant="primary" class="w-full p-2">
                          {tr("Pair Mac")}
                        </Button>
                      </form>
                    </details>
                  </Show>
                  <Show when={props.onStartDemo}>
                    <Button
                      type="button"
                      disabled={props.scanningQr}
                      class="w-full p-3"
                      onClick={() => props.onStartDemo?.()}
                    >
                      {tr("Try Demo Workspace")}
                    </Button>
                  </Show>
                </Show>
                <Show when={props.scanError}>
                  {(err) => <Notice tone="danger">{err()}</Notice>}
                </Show>

                <Show when={props.activeHostId === DEMO_HOST_ID}>
                  <p class="text-center">Demo Mac Studio · {tr("Offline Demo")}</p>
                </Show>
                <Show when={props.activeHostId !== DEMO_HOST_ID}>
                  {/* Paired hosts list */}
                  <Show
                    when={props.hosts.length > 0}
                    fallback={
                      <div class="px-4 py-5 text-center">
                        {tr(
                          "No Macs paired yet. Open Remote Access on your desktop, enable LAN Direct, Tailscale, or Cloudflare Tunnel, click “Pair Mobile App (QR)”, and scan it using “Scan Pairing QR” above.",
                        )}
                      </div>
                    }
                  >
                    <ul class="space-y-2" aria-label={tr("Paired Hosts List")}>
                      <For each={hostIds()}>
                        {(hostId) => {
                          const host = () => hostById().get(hostId);
                          const isActive = () => isActiveHost(hostId);
                          const routeBadge = () => {
                            const h = host();
                            return h ? formatRouteE2eeBadge(h) : tr("Offline");
                          };
                          return (
                            <Show when={host()}>
                              {(current) => (
                                <li
                                  data-mobile-host-id={hostId}
                                  data-active-host={isActive() ? "true" : "false"}
                                >
                                  <Card
                                    padding="sm"
                                    style={{
                                      "border-color": isActive()
                                        ? "var(--accent-border)"
                                        : undefined,
                                    }}
                                  >
                                    <div class="flex items-start justify-between gap-2">
                                      <Button
                                        variant="ghost"
                                        class="block h-auto min-w-0 flex-1 p-0 text-left"
                                        aria-current={isActive() ? "true" : undefined}
                                        onClick={() => props.onSelectHost(hostId)}
                                      >
                                        <div class="flex items-center gap-2">
                                          <span class="min-w-0 truncate">{current().hostName}</span>
                                          <Show when={(current().pendingAttentionCount ?? 0) > 0}>
                                            <span class="shrink-0 whitespace-nowrap px-1.5 py-0.5">
                                              {current().pendingAttentionCount}
                                            </span>
                                          </Show>
                                        </div>
                                        <div class="mt-1 flex flex-wrap items-center gap-1.5">
                                          <Badge
                                            data-host-route-badge={routeBadge()}
                                            tone={current().connected ? "success" : "neutral"}
                                          >
                                            {routeBadge()}
                                          </Badge>
                                          <Show when={current().scope}>
                                            {(scope) => (
                                              <span class="shrink-0 whitespace-nowrap px-1.5 py-0.5">
                                                {scope()}
                                              </span>
                                            )}
                                          </Show>
                                        </div>
                                        <p class="mt-1 truncate">
                                          {tr("Key:")} {current().hostKeyFingerprint}
                                        </p>
                                      </Button>

                                      <Button
                                        type="button"
                                        aria-label={tr("Remove host {p0}", {
                                          p0: current().hostName,
                                        })}
                                        onClick={() => props.onRemoveHost(hostId)}
                                        size="icon"
                                        variant="ghost"
                                        title={tr("Remove host")}
                                      >
                                        <Icon name={Trash2} size={15} />
                                      </Button>
                                    </div>
                                  </Card>
                                </li>
                              )}
                            </Show>
                          );
                        }}
                      </For>
                    </ul>
                  </Show>
                </Show>
                {/* Active host route, security & push preferences */}
                <Show when={props.activeHostId !== DEMO_HOST_ID && activeHost()}>
                  {(host) => (
                    <div class="space-y-3 p-3">
                      <section aria-label={tr("Connection Routes")} class="space-y-2">
                        <div class="flex items-center gap-2">
                          <Icon name={Route} size={16} />
                          <div>
                            <strong>{tr("Connection Routes")}</strong>
                            <div>{tr("Auto prefers LAN on Wi-Fi and Tailscale on cellular")}</div>
                          </div>
                        </div>

                        <Show when={props.onSelectPreferredTransport}>
                          <fieldset class="m-0 flex flex-wrap gap-1.5 p-0">
                            <legend class="sr-only">{tr("Preferred Route")}</legend>
                            <For each={activeTransportOptions()}>
                              {(opt) => (
                                <Button
                                  type="button"
                                  aria-pressed={activeSelectedTransport() === opt.value}
                                  data-preferred-transport-option={opt.value}
                                  onClick={() => {
                                    if (activeSelectedTransport() === opt.value) {
                                      return;
                                    }
                                    props.onSelectPreferredTransport?.(host().hostId, opt.value);
                                  }}
                                  variant={
                                    activeSelectedTransport() === opt.value
                                      ? "primary"
                                      : "secondary"
                                  }
                                >
                                  {opt.label}
                                </Button>
                              )}
                            </For>
                          </fieldset>
                        </Show>

                        <Show
                          when={activeRouteEntries().length > 0}
                          fallback={
                            <p class="px-2.5 py-2">
                              {tr(
                                "No routes saved yet. Enable a route on your Mac and scan a new QR code.",
                              )}
                            </p>
                          }
                        >
                          <ul class="space-y-1" aria-label={tr("Saved Routes")}>
                            <For each={activeRouteEntries()}>
                              {(entry) => (
                                <li
                                  data-saved-route-transport={entry.transport}
                                  data-saved-route-active={entry.active ? "true" : "false"}
                                  class="flex items-center justify-between gap-2 px-2.5 py-1.5"
                                >
                                  <div class="min-w-0 flex-1">
                                    <div class="flex items-center gap-1.5">
                                      <strong>{entry.label}</strong>
                                      <Show when={entry.active}>
                                        <Badge tone={host().connected ? "success" : "privileged"}>
                                          {host().connected ? tr("Active") : tr("Selected")}
                                        </Badge>
                                      </Show>
                                    </div>
                                    <p class="truncate">{entry.wsUrl}</p>
                                  </div>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </section>

                      <div class="flex items-center justify-between gap-2 pt-3">
                        <div class="flex min-w-0 flex-1 items-center gap-2">
                          <Icon name={Fingerprint} size={16} />
                          <div class="min-w-0">
                            <strong>{tr("Biometric Lock")}</strong>
                            <div>{tr("Require Face ID / Touch ID / Biometrics on unlock")}</div>
                          </div>
                        </div>
                        <Button
                          type="button"
                          role="switch"
                          aria-label={tr("Toggle Biometric Lock")}
                          aria-checked={host().biometricsEnabled === true}
                          onClick={() =>
                            props.onToggleBiometrics(
                              host().hostId,
                              host().biometricsEnabled !== true,
                            )
                          }
                          class={switchClass()}
                          variant={host().biometricsEnabled === true ? "primary" : "secondary"}
                        >
                          {host().biometricsEnabled === true ? tr("On") : tr("Off")}
                        </Button>
                      </div>

                      <div class="pt-3 space-y-2.5">
                        <Show when={pushLoading()}>
                          <p data-push-settings-loading="true">
                            {tr("Loading notification preferences…")}
                          </p>
                        </Show>
                        <div class="flex items-center justify-between gap-2">
                          <div class="flex min-w-0 flex-1 items-center gap-2">
                            <Icon name={ShieldCheck} size={16} />
                            <span class="min-w-0">{tr("Push Notifications")}</span>
                          </div>
                          <Button
                            type="button"
                            role="switch"
                            aria-label={tr("Toggle Push Notifications")}
                            aria-checked={props.pushSettings?.enabled === true}
                            disabled={pushLoading()}
                            onClick={() =>
                              props.onUpdatePushSettings(host().hostId, {
                                enabled: props.pushSettings?.enabled === false,
                              })
                            }
                            class={switchClass()}
                            variant={props.pushSettings?.enabled === true ? "primary" : "secondary"}
                          >
                            {pushLoading()
                              ? tr("Loading…")
                              : props.pushSettings?.enabled === true
                                ? tr("On")
                                : tr("Off")}
                          </Button>
                        </div>

                        <Show
                          when={
                            props.pushSettings?.enabled === true &&
                            props.pushSettings?.osPermission &&
                            props.pushSettings.osPermission !== "granted"
                          }
                        >
                          <Notice
                            tone="caution"
                            role="status"
                            data-push-os-permission={props.pushSettings?.osPermission}
                            class="px-2.5 py-1.5"
                          >
                            {tr(
                              "Notifications are disabled in OS Settings. Enable notifications for AnyProjects in system settings to receive alerts.",
                            )}
                            <Show when={props.onOpenNotificationSettings}>
                              {(open) => (
                                <Button
                                  type="button"
                                  class="block"
                                  onClick={() => {
                                    setSettingsFailed(false);
                                    void open()().catch(() => setSettingsFailed(true));
                                  }}
                                >
                                  {tr("Open notification settings")}
                                </Button>
                              )}
                            </Show>
                            <Show when={settingsFailed()}>
                              {tr("Open Settings → Apps → AnyProjects → Notifications.")}
                            </Show>
                          </Notice>
                        </Show>

                        <div class="space-y-1">
                          <span class="block">{tr("Notification Privacy Mode")}</span>
                          <div class="grid grid-cols-2 gap-1.5">
                            <Button
                              type="button"
                              aria-pressed={privacyMode() === "summary"}
                              disabled={pushLoading()}
                              onClick={() => selectPrivacyMode("summary")}
                              variant={privacyMode() === "summary" ? "primary" : "secondary"}
                            >
                              {tr("Summary")}
                            </Button>
                            <Button
                              type="button"
                              aria-pressed={privacyMode() === "redacted"}
                              disabled={pushLoading()}
                              onClick={() => selectPrivacyMode("redacted")}
                              variant={privacyMode() === "redacted" ? "primary" : "secondary"}
                            >
                              {tr("Redacted")}
                            </Button>
                          </div>
                        </div>

                        <div class="space-y-1.5">
                          <span class="block">{tr("Notification Events")}</span>
                          <div class="space-y-1">
                            <For each={PUSH_FILTER_ITEMS}>
                              {(item) => {
                                const checked = () => pushFilter()[item.key];
                                return (
                                  <FieldLabel class="flex items-center justify-between gap-2 px-2.5 py-1.5">
                                    <span>{item.label}</span>
                                    <input
                                      type="checkbox"
                                      checked={checked()}
                                      disabled={pushLoading()}
                                      onChange={() => {
                                        if (!props.pushSettings) {
                                          return;
                                        }
                                        const current = pushFilter();
                                        props.onUpdatePushSettings(host().hostId, {
                                          filter: {
                                            ...current,
                                            [item.key]: !current[item.key],
                                          },
                                        });
                                      }}
                                    />
                                  </FieldLabel>
                                );
                              }}
                            </For>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </Show>
                <a
                  class="block py-2 text-center"
                  href={
                    locale() === "ja"
                      ? "https://tamat-llc.github.io/anyprojects/privacy/"
                      : "https://tamat-llc.github.io/anyprojects/en/privacy/"
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {tr("Privacy Policy")}
                </a>
              </div>
            </div>
          </Dialog>
        );
      })()}
    </Show>
  );
}
