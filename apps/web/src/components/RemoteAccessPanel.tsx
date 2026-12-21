import {
  buildMobilePairingDeepLink,
  type CloudflaredMode,
  type CompanionRouteEndpoint,
  type CompanionTransportStatus,
  type DaemonStatusSnapshot,
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  DEFAULT_REMOTE_SCOPE,
  type DesktopHostsSnapshot,
  type IssuedDeviceToken,
  isPairedDeviceActive,
  type MobilePairingTicketQrPayload,
  normalizeCloudflaredPublicHostname,
  type PairedDeviceRecord,
  type RemoteAuthContext,
  type RemoteScope,
  type RemoteSleepPolicy,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  formatDesktopHostDisplayName,
  formatDesktopHostTransportLabel,
} from "../desktop-bridge.js";
import { createMessageSignal, tParts, t as tr } from "../i18n/index.js";
import type { RenderedQrSvg, RenderQrSvgOptions } from "../qr-svg.js";
import { formatConnectionModeLabel, PAIRING_TOKEN_QUERY_PARAM } from "../remote-auth.js";
import { ConfirmAction } from "./ConfirmationDialog.js";

type RenderQrSvgFn = (text: string, options?: RenderQrSvgOptions) => RenderedQrSvg;

let cachedRenderQrSvg: RenderQrSvgFn | null = null;
let qrSvgModulePromise: Promise<RenderQrSvgFn> | null = null;

function loadRenderQrSvg(): Promise<RenderQrSvgFn> {
  if (cachedRenderQrSvg) {
    return Promise.resolve(cachedRenderQrSvg);
  }
  if (!qrSvgModulePromise) {
    qrSvgModulePromise = import("../qr-svg.js")
      .then((mod) => {
        cachedRenderQrSvg = mod.renderQrSvg;
        return mod.renderQrSvg;
      })
      .catch((err: unknown) => {
        qrSvgModulePromise = null;
        throw err;
      });
  }
  return qrSvgModulePromise;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface DeviceTtlOption {
  readonly id: string;
  readonly label: string;
  readonly ttlMs: number | null;
}

export const DEVICE_TTL_OPTIONS: readonly DeviceTtlOption[] = [
  {
    id: "1d",
    get label() {
      return tr("1 day");
    },
    ttlMs: ONE_DAY_MS,
  },
  {
    id: "7d",
    get label() {
      return tr("7 days");
    },
    ttlMs: 7 * ONE_DAY_MS,
  },
  {
    id: "30d",
    get label() {
      return tr("30 days");
    },
    ttlMs: DEFAULT_DEVICE_TOKEN_TTL_MS,
  },
  {
    id: "never",
    get label() {
      return tr("Never expires");
    },
    ttlMs: null,
  },
];

export const DEFAULT_DEVICE_TTL_OPTION_ID = "30d";

export const REMOTE_SCOPE_OPTIONS: readonly {
  readonly value: RemoteScope;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: "supervisor",
    get label() {
      return tr("Supervisor");
    },
    get description() {
      return tr("Read + Approve/Deny Only");
    },
  },
  {
    value: "full",
    get label() {
      return tr("Full");
    },
    get description() {
      return tr("Full Prompt & Control");
    },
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

export const SLEEP_POLICY_OPTIONS: readonly {
  readonly value: RemoteSleepPolicy;
  readonly label: string;
}[] = [
  {
    value: "ac_only",
    get label() {
      return tr("AC power only (Recommended)");
    },
  },
  {
    value: "always",
    get label() {
      return tr("Always stay awake");
    },
  },
  {
    value: "off",
    get label() {
      return tr("Off (Allow sleep)");
    },
  },
];

export interface ConfigureCompanionTransportsInput {
  readonly lanEnabled?: boolean;
  readonly tailscaleEnabled?: boolean;
  readonly cloudflaredEnabled?: boolean;
  readonly cloudflaredMode?: CloudflaredMode;
  readonly sleepPolicy?: RemoteSleepPolicy;
}

export interface IssueMobilePairingFormInput {
  readonly suggestedDeviceName?: string;
  readonly scope?: RemoteScope;
}

export interface ResolvedCompanionTransportDefaults {
  readonly lanEnabled: boolean;
  readonly tailscaleEnabled: boolean;
  readonly cloudflaredEnabled: boolean;
  readonly cloudflaredMode: CloudflaredMode;
  readonly sleepPolicy: RemoteSleepPolicy;
  readonly caffeinateActive: boolean;
  readonly mdnsActive: boolean;
  readonly lanError?: string | undefined;
  readonly mdnsError?: string | undefined;
  readonly cloudflaredRunning: boolean;
  readonly cloudflaredPublicUrl: string | null;
  readonly cloudflaredError?: string | undefined;
  readonly activeRoutes: readonly CompanionRouteEndpoint[];
}

export function resolveCompanionTransportDefaults(
  status: CompanionTransportStatus | null | undefined,
): ResolvedCompanionTransportDefaults {
  if (!status) {
    return {
      lanEnabled: false,
      tailscaleEnabled: false,
      cloudflaredEnabled: false,
      cloudflaredMode: { kind: "quick" },
      sleepPolicy: "ac_only",
      caffeinateActive: false,
      mdnsActive: false,
      cloudflaredRunning: false,
      cloudflaredPublicUrl: null,
      activeRoutes: [],
    };
  }
  return {
    lanEnabled: status.lanEnabled,
    tailscaleEnabled: status.tailscaleEnabled,
    cloudflaredEnabled: status.cloudflaredEnabled,
    cloudflaredMode: status.cloudflaredMode,
    sleepPolicy: status.sleepPolicy,
    caffeinateActive: status.caffeinateActive,
    mdnsActive: status.mdnsActive,
    ...(status.lanError !== undefined ? { lanError: status.lanError } : {}),
    ...(status.mdnsError !== undefined ? { mdnsError: status.mdnsError } : {}),
    cloudflaredRunning: status.cloudflaredRunning,
    cloudflaredPublicUrl: status.cloudflaredPublicUrl,
    ...(status.cloudflaredError !== undefined ? { cloudflaredError: status.cloudflaredError } : {}),
    activeRoutes: status.activeRoutes,
  };
}

export function formatPairingExpiryText(expiresAt: number, nowMs: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return remainingSec === 0
    ? tr("Expired")
    : tr("Expires in {p0}m {p1}s", { p0: mins, p1: String(secs).padStart(2, "0") });
}

export interface MobilePairingReadiness {
  readonly ready: boolean;
  readonly status: "ready" | "no_transports" | "starting";
  readonly message: string | null;
  readonly suggestEnableLan: boolean;
}

export function evaluateMobilePairingReadiness(
  companion: Pick<
    ResolvedCompanionTransportDefaults,
    "lanEnabled" | "tailscaleEnabled" | "cloudflaredEnabled" | "activeRoutes"
  >,
): MobilePairingReadiness {
  if (companion.activeRoutes.length > 0) {
    return { ready: true, status: "ready", message: null, suggestEnableLan: false };
  }
  if (companion.lanEnabled || companion.tailscaleEnabled || companion.cloudflaredEnabled) {
    return {
      ready: false,
      status: "starting",
      message: tr("Waiting for an enabled transport to become active before generating a QR code."),
      suggestEnableLan: !companion.lanEnabled,
    };
  }
  return {
    ready: false,
    status: "no_transports",
    message: tr(
      "Enable at least one transport above (LAN Direct, Tailscale, or Cloudflare Tunnel) before generating a QR code.",
    ),
    suggestEnableLan: true,
  };
}

export interface IssuedQrRouteState {
  readonly status: "current" | "empty" | "stale";
  readonly message: string | null;
}

export function evaluateIssuedQrRouteState(
  ticketRoutes: readonly CompanionRouteEndpoint[],
  activeRoutes: readonly CompanionRouteEndpoint[],
): IssuedQrRouteState {
  if (ticketRoutes.length === 0) {
    return {
      status: "empty",
      message: tr(
        "This QR code has no active connection routes and cannot connect. Enable a transport above and generate a new QR code.",
      ),
    };
  }
  if (activeRoutes.length === 0) {
    return {
      status: "stale",
      message: tr(
        "No companion routes are currently active. Enable a transport above and generate a new QR code.",
      ),
    };
  }
  const toKeySet = (routes: readonly CompanionRouteEndpoint[]) =>
    new Set(routes.map((route) => `${route.kind}:${route.wsUrl}`));
  const ticketKeys = toKeySet(ticketRoutes);
  const activeKeys = toKeySet(activeRoutes);
  if (ticketKeys.size !== activeKeys.size) {
    return {
      status: "stale",
      message: tr(
        "Active routes changed since this QR code was generated. Generate a new QR code to include the latest routes.",
      ),
    };
  }
  for (const key of ticketKeys) {
    if (!activeKeys.has(key)) {
      return {
        status: "stale",
        message: tr(
          "Active routes changed since this QR code was generated. Generate a new QR code to include the latest routes.",
        ),
      };
    }
  }
  return { status: "current", message: null };
}

export interface IssueDeviceTokenFormInput {
  readonly deviceName: string;
  readonly scope: RemoteScope;
  readonly ttlMs: number | null;
}

export interface RemoteAccessPanelProps {
  readonly authContext: RemoteAuthContext;
  readonly tailscaleStatus: TailscaleStatus | null;
  readonly companionStatus?: CompanionTransportStatus | null | undefined;
  readonly daemonStatus: DaemonStatusSnapshot | null;
  readonly pairedDevices: readonly PairedDeviceRecord[];
  readonly issuedDeviceToken: IssuedDeviceToken | null;
  readonly issuedPairingTicket?: MobilePairingTicketQrPayload | null | undefined;
  readonly isConnected: boolean;
  readonly nowMs: number;
  readonly canConfigureTailscale: boolean;
  readonly canConfigureCompanion?: boolean | undefined;
  readonly canIssueDeviceToken: boolean;
  readonly canIssueMobilePairing?: boolean | undefined;
  readonly canRevokeDeviceToken: boolean;
  readonly canBeginDrain: boolean;
  readonly onConfigureTailscaleServe: (enabled: boolean) => void;
  readonly onConfigureCompanionTransports?:
    | ((input: ConfigureCompanionTransportsInput) => void)
    | undefined;
  readonly onIssueDeviceToken: (input: IssueDeviceTokenFormInput) => boolean;
  readonly onIssueMobilePairingTicket?:
    | ((input: IssueMobilePairingFormInput) => boolean)
    | undefined;
  readonly onRevokeDeviceToken: (deviceId: string) => void;
  readonly onDismissIssuedToken: () => void;
  readonly onDismissPairingTicket?: (() => void) | undefined;
  readonly onBeginDrain: () => void;
  readonly desktopHostsSnapshot?: DesktopHostsSnapshot | null | undefined;
  readonly onSelectDesktopHost?: ((hostId: string) => void) | undefined;
  readonly onReconnectDesktopHost?: (() => void) | undefined;
  readonly onOpenDesktopHosts?: (() => void) | undefined;
}

export function RemoteAccessPanel(props: RemoteAccessPanelProps) {
  const [revoking, setRevoking] = createSignal<string>();
  const [pause, setPause] = createSignal(false);
  const [deviceName, setDeviceName] = createSignal("");
  const [scope, setScope] = createSignal<RemoteScope>(DEFAULT_REMOTE_SCOPE);
  const [ttlOptionId, setTtlOptionId] = createSignal(DEFAULT_DEVICE_TTL_OPTION_ID);
  const [mobileDeviceName, setMobileDeviceName] = createSignal("");
  const [mobileScope, setMobileScope] = createSignal<RemoteScope>(DEFAULT_REMOTE_SCOPE);
  const [tunnelModeKind, setTunnelModeKind] = createSignal<"quick" | "named">("quick");
  const [namedAuthKind, setNamedAuthKind] = createSignal<"token" | "name">("token");
  const [namedTunnelToken, setNamedTunnelToken] = createSignal("");
  const [namedTunnelName, setNamedTunnelName] = createSignal("");
  const [namedPublicHostname, setNamedPublicHostname] = createSignal("");
  const [pairingBaseNowMs, setPairingBaseNowMs] = createSignal(untrack(() => props.nowMs));
  const [pairingElapsedMs, setPairingElapsedMs] = createSignal(0);
  const [qrRenderer, setQrRenderer] = createSignal<RenderQrSvgFn | null>(cachedRenderQrSvg);
  const [qrLoadError, setQrLoadError] = createMessageSignal();

  const modeLabel = createMemo(() => formatConnectionModeLabel(props.authContext));
  const isLocal = createMemo(() => props.authContext.mode === "local");
  const serveActive = createMemo(() => props.tailscaleStatus?.serveActive === true);
  const companion = createMemo(() => resolveCompanionTransportDefaults(props.companionStatus));
  const pairingReadiness = createMemo(() => evaluateMobilePairingReadiness(companion()));
  const tailscaleRoutePublished = createMemo(() =>
    companion().activeRoutes.some((route) => route.kind === "tailscale"),
  );
  const canConfigureCompanion = createMemo(
    () => props.canConfigureCompanion ?? props.canConfigureTailscale,
  );
  const canIssueMobilePairing = createMemo(
    () => props.canIssueMobilePairing ?? props.canIssueDeviceToken,
  );

  const persistedCloudflaredSyncKey = createMemo(() => {
    const status = props.companionStatus;
    if (!status) {
      return null;
    }
    const mode = status.cloudflaredMode;
    if (mode.kind === "quick") {
      return `${status.hostId}:quick`;
    }
    const cred = mode.auth.kind === "token" ? mode.auth.token : mode.auth.name;
    return `${status.hostId}:named:${mode.auth.kind}:${cred}:${mode.publicHostname}`;
  });

  createEffect(
    on(persistedCloudflaredSyncKey, (syncKey) => {
      if (!syncKey || !props.companionStatus) {
        return;
      }
      const mode = props.companionStatus.cloudflaredMode;
      setTunnelModeKind(mode.kind);
      if (mode.kind === "named") {
        setNamedAuthKind(mode.auth.kind);
        setNamedTunnelToken(mode.auth.kind === "token" ? mode.auth.token : "");
        setNamedTunnelName(mode.auth.kind === "name" ? mode.auth.name : "");
        setNamedPublicHostname(mode.publicHostname);
      } else {
        setNamedTunnelToken("");
        setNamedTunnelName("");
        setNamedPublicHostname("");
      }
    }),
  );

  createEffect(() => {
    const ticket = props.issuedPairingTicket;
    if (!ticket) {
      setPairingElapsedMs(0);
      return;
    }
    const baseNow = untrack(() => props.nowMs);
    const startWallMs = Date.now();
    setPairingBaseNowMs(baseNow);
    setPairingElapsedMs(0);
    if (baseNow >= ticket.expiresAt || typeof AbortSignal.timeout !== "function") {
      return;
    }
    let cancelled = false;
    const cleanupController = new AbortController();
    const scheduleTick = () => {
      if (cancelled || cleanupController.signal.aborted) {
        return;
      }
      const timerSignal = AbortSignal.timeout(1_000);
      timerSignal.addEventListener(
        "abort",
        () => {
          if (cancelled || cleanupController.signal.aborted) {
            return;
          }
          const elapsed = Math.max(0, Date.now() - startWallMs);
          setPairingElapsedMs(elapsed);
          if (baseNow + elapsed < ticket.expiresAt) {
            scheduleTick();
          }
        },
        { once: true, signal: cleanupController.signal },
      );
    };
    scheduleTick();
    onCleanup(() => {
      cancelled = true;
      cleanupController.abort();
    });
  });

  createEffect(() => {
    if (!props.issuedPairingTicket || qrRenderer()) {
      return;
    }
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void loadRenderQrSvg().then(
      (fn) => {
        if (!cancelled) {
          setQrLoadError(null);
          setQrRenderer(() => fn);
        }
      },
      (err: unknown) => {
        if (!cancelled) {
          setQrLoadError(() =>
            err instanceof Error ? err.message : tr("Failed to load QR generator."),
          );
        }
      },
    );
  });

  const pairingNowMs = createMemo(() => pairingBaseNowMs() + pairingElapsedMs());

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
  const renderedPairingQr = createMemo(() => {
    const ticket = props.issuedPairingTicket;
    if (!ticket) {
      return null;
    }
    const deepLink = buildMobilePairingDeepLink(ticket);
    const render = qrRenderer();
    if (!render) {
      return {
        ticket,
        qr: null,
        qrLoading: qrLoadError() === null,
        qrError: qrLoadError(),
        deepLink,
      };
    }
    const jsonPayload = JSON.stringify(ticket);
    try {
      return {
        ticket,
        qr: render(jsonPayload, { margin: 4, darkColor: "#09090b", lightColor: "#ffffff" }),
        qrLoading: false,
        qrError: null as string | null,
        deepLink,
      };
    } catch (err) {
      return {
        ticket,
        qr: null,
        qrLoading: false,
        qrError: err instanceof Error ? err.message : tr("Pairing payload exceeds QR capacity."),
        deepLink,
      };
    }
  });
  const isDraining = createMemo(() => props.daemonStatus?.phase === "draining");
  const canSubmitPairing = createMemo(
    () => props.isConnected && props.canIssueDeviceToken && deviceName().trim().length > 0,
  );
  const namedConfigValid = createMemo(() => {
    if (normalizeCloudflaredPublicHostname(namedPublicHostname()) === null) {
      return false;
    }
    if (namedAuthKind() === "token") {
      return namedTunnelToken().trim().length > 0;
    }
    const name = namedTunnelName().trim();
    return name.length > 0 && !name.startsWith("-") && !/\s/.test(name);
  });
  const canToggleCloudflareOn = createMemo(
    () => tunnelModeKind() === "quick" || namedConfigValid(),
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

  const handleIssueMobileQr = () => {
    if (!props.isConnected || !canIssueMobilePairing() || !pairingReadiness().ready) {
      return;
    }
    const name = mobileDeviceName().trim();
    const sent = props.onIssueMobilePairingTicket?.({
      ...(name ? { suggestedDeviceName: name } : {}),
      scope: mobileScope(),
    });
    if (sent) {
      setMobileDeviceName("");
    }
  };

  const applyCloudflaredMode = (enabled: boolean) => {
    if (!enabled) {
      props.onConfigureCompanionTransports?.({
        cloudflaredEnabled: false,
      });
      return;
    }
    if (tunnelModeKind() === "named" && !namedConfigValid()) {
      return;
    }
    const existingMode = props.companionStatus?.cloudflaredMode;
    const preservedTunnelPort =
      existingMode?.kind === "named" && existingMode.tunnelPort !== undefined
        ? existingMode.tunnelPort
        : undefined;
    const normalizedHostname =
      normalizeCloudflaredPublicHostname(namedPublicHostname()) ?? namedPublicHostname().trim();
    const mode: CloudflaredMode =
      tunnelModeKind() === "named"
        ? {
            kind: "named",
            auth:
              namedAuthKind() === "token"
                ? { kind: "token", token: namedTunnelToken().trim() }
                : { kind: "name", name: namedTunnelName().trim() },
            publicHostname: normalizedHostname,
            ...(preservedTunnelPort !== undefined ? { tunnelPort: preservedTunnelPort } : {}),
          }
        : { kind: "quick" };
    props.onConfigureCompanionTransports?.({
      cloudflaredEnabled: true,
      cloudflaredMode: mode,
    });
  };

  const fieldClass =
    "w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11.5px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50";

  return (
    <section data-remote-access-panel="" aria-label={tr("Remote Access Panel")} class="space-y-3">
      {/* Connection mode */}
      <div class="flex items-center justify-between px-0.5">
        <span class="text-[12px] font-semibold tracking-tight text-zinc-100">
          {tr("Remote Access")}
        </span>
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
          {tr(modeLabel())}
        </span>
      </div>
      <Show when={props.authContext.mode === "remote" ? props.authContext : null}>
        {(remote) => (
          <p class="rounded-lg border border-zinc-800 bg-zinc-900/50 px-2.5 py-1.5 text-[11px] text-zinc-300">
            {tParts(
              "Connected as paired device {device}. Pairing and Tailscale configuration are local-only.",
              { device: <span class="font-mono">{remote().deviceName}</span> },
            )}
          </p>
        )}
      </Show>

      <Show when={props.desktopHostsSnapshot}>
        {(snapshot) => {
          const endpoint = () => snapshot().endpoint;
          const activeHost = () =>
            snapshot().hosts.find((host) => host.id === snapshot().activeHostId) ?? null;
          return (
            <section
              aria-label={tr("Desktop Connected Host")}
              data-desktop-connected-host="true"
              class="space-y-2.5 rounded-xl border border-sky-500/35 bg-sky-950/20 p-3"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-[10.5px] font-semibold uppercase tracking-wider text-sky-200">
                  {tr("Connected Host")}
                </span>
                <Show when={!endpoint().isLocal}>
                  <span
                    class={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                      endpoint().tunnelState === "error"
                        ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                        : endpoint().tunnelState === "starting"
                          ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                          : "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    }`}
                  >
                    {endpoint().tunnelState === "starting"
                      ? tr("Starting SSH…")
                      : endpoint().tunnelState === "error"
                        ? tr("Tunnel Error")
                        : endpoint().tunnelState === "connected"
                          ? tr("SSH Tunnel")
                          : tr("Remote WS")}
                  </span>
                </Show>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <select
                  aria-label={tr("Active AnyProjects Host")}
                  value={snapshot().activeHostId}
                  onChange={(ev) => props.onSelectDesktopHost?.(ev.currentTarget.value)}
                  class="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-sky-500 focus:outline-none"
                >
                  <For each={snapshot().hosts}>
                    {(host) => (
                      <option value={host.id}>
                        {formatDesktopHostDisplayName(host)} (
                        {formatDesktopHostTransportLabel(host.transport)})
                      </option>
                    )}
                  </For>
                </select>
                <button
                  type="button"
                  onClick={() => props.onOpenDesktopHosts?.()}
                  class="shrink-0 rounded-lg border border-sky-500/45 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-medium text-sky-100 hover:bg-sky-500/25"
                >
                  {tr("Manage Hosts…")}
                </button>
              </div>
              <Show when={activeHost()}>
                {(host) => (
                  <div class="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                    <span class="truncate font-mono">
                      {formatDesktopHostTransportLabel(host().transport)}
                    </span>
                    <Show when={!endpoint().isLocal}>
                      <button
                        type="button"
                        onClick={() => props.onReconnectDesktopHost?.()}
                        class="shrink-0 text-[11px] text-sky-300 hover:text-sky-200"
                      >
                        {tr("Reconnect")}
                      </button>
                    </Show>
                  </div>
                )}
              </Show>
              <Show when={endpoint().errorMessage}>
                {(err) => (
                  <p class="rounded-lg border border-rose-500/35 bg-rose-950/35 px-2.5 py-1.5 text-[11px] text-rose-200 break-words">
                    {err()}
                  </p>
                )}
              </Show>
            </section>
          );
        }}
      </Show>

      {/* Companion 3-Route Transports & Mac Sleep Policy */}
      <section
        aria-label={tr("Mobile Companion Routes")}
        class="space-y-2.5 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
            {tr("Mobile Companion Routes")}
          </span>
          <span
            data-caffeinate-active={companion().caffeinateActive ? "true" : "false"}
            class={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
              companion().caffeinateActive
                ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                : "border-zinc-700 bg-zinc-800 text-zinc-400"
            }`}
          >
            {companion().caffeinateActive ? tr("caffeinate active") : tr("caffeinate idle")}
          </span>
        </div>

        {/* 1. LAN Direct (mDNS) */}
        <div class="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2.5 py-2">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-100">
              <span>{tr("LAN Direct (mDNS)")}</span>
              <span
                data-route-lan-enabled={companion().lanEnabled ? "true" : "false"}
                class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${
                  companion().mdnsActive
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : companion().lanEnabled
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                      : "border-zinc-700 bg-zinc-800 text-zinc-400"
                }`}
              >
                {companion().mdnsActive
                  ? tr("mDNS active")
                  : companion().lanEnabled
                    ? tr("Enabled")
                    : tr("Off")}
              </span>
            </div>
            <p class="text-[10.5px] text-zinc-400">
              {tr("Fastest direct E2EE route on the same Wi-Fi.")}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-label={tr("Toggle LAN Direct (mDNS)")}
            aria-checked={companion().lanEnabled}
            disabled={!props.isConnected || !canConfigureCompanion()}
            onClick={() =>
              props.onConfigureCompanionTransports?.({ lanEnabled: !companion().lanEnabled })
            }
            class={`shrink-0 rounded-md border px-2.5 py-1 text-[11px] font-medium disabled:opacity-50 ${
              companion().lanEnabled
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                : "border-zinc-700 bg-zinc-800 text-zinc-300"
            }`}
          >
            {companion().lanEnabled ? tr("On") : tr("Off")}
          </button>
        </div>
        <Show when={companion().lanError ?? companion().mdnsError}>
          {(err) => (
            <p class="rounded border border-rose-500/30 bg-rose-950/40 px-2 py-1 text-[10.5px] text-rose-300 break-words">
              {err()}
            </p>
          )}
        </Show>

        {/* 2. Tailscale route toggle */}
        <div class="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2.5 py-2">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-100">
              <span>{tr("Tailscale Route")}</span>
              <span
                data-route-tailscale-enabled={companion().tailscaleEnabled ? "true" : "false"}
                class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${
                  tailscaleRoutePublished()
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : companion().tailscaleEnabled
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                      : "border-zinc-700 bg-zinc-800 text-zinc-400"
                }`}
              >
                {tailscaleRoutePublished()
                  ? tr("Active")
                  : companion().tailscaleEnabled
                    ? tr("Unavailable")
                    : tr("Off")}
              </span>
            </div>
            <p class="text-[10.5px] text-zinc-400">
              {tr("Private tailnet access away from home.")}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-label={tr("Toggle Tailscale Route")}
            aria-checked={companion().tailscaleEnabled}
            disabled={!props.isConnected || !canConfigureCompanion()}
            onClick={() =>
              props.onConfigureCompanionTransports?.({
                tailscaleEnabled: !companion().tailscaleEnabled,
              })
            }
            class={`shrink-0 rounded-md border px-2.5 py-1 text-[11px] font-medium disabled:opacity-50 ${
              companion().tailscaleEnabled
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                : "border-zinc-700 bg-zinc-800 text-zinc-300"
            }`}
          >
            {companion().tailscaleEnabled ? tr("On") : tr("Off")}
          </button>
        </div>

        {/* 3. Cloudflare Tunnel */}
        <div class="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-2.5 py-2">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-100">
                <span>Cloudflare Tunnel</span>
                <span
                  data-route-cloudflare-enabled={companion().cloudflaredEnabled ? "true" : "false"}
                  class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${
                    companion().cloudflaredRunning
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : companion().cloudflaredEnabled
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                        : "border-zinc-700 bg-zinc-800 text-zinc-400"
                  }`}
                >
                  {companion().cloudflaredRunning
                    ? tr("Running")
                    : companion().cloudflaredEnabled
                      ? tr("Starting")
                      : tr("Off")}
                </span>
              </div>
              <p class="text-[10.5px] text-zinc-400">
                {tr("Zero-VPN HTTPS/WSS fallback via cloudflared.")}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={tr("Toggle Cloudflare Tunnel")}
              aria-checked={companion().cloudflaredEnabled}
              disabled={
                !props.isConnected ||
                !canConfigureCompanion() ||
                (!companion().cloudflaredEnabled && !canToggleCloudflareOn())
              }
              onClick={() => applyCloudflaredMode(!companion().cloudflaredEnabled)}
              class={`shrink-0 rounded-md border px-2.5 py-1 text-[11px] font-medium disabled:opacity-50 ${
                companion().cloudflaredEnabled
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                  : "border-zinc-700 bg-zinc-800 text-zinc-300"
              }`}
            >
              {companion().cloudflaredEnabled ? tr("On") : tr("Off")}
            </button>
          </div>

          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              aria-pressed={tunnelModeKind() === "quick"}
              disabled={!props.isConnected || !canConfigureCompanion()}
              onClick={() => {
                setTunnelModeKind("quick");
                if (companion().cloudflaredEnabled) {
                  props.onConfigureCompanionTransports?.({
                    cloudflaredEnabled: true,
                    cloudflaredMode: { kind: "quick" },
                  });
                }
              }}
              class={`rounded border px-2 py-1 text-[10.5px] font-medium ${
                tunnelModeKind() === "quick"
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                  : "border-zinc-700 bg-zinc-900 text-zinc-400"
              }`}
            >
              {tr("Quick Tunnel")}
            </button>
            <button
              type="button"
              aria-pressed={tunnelModeKind() === "named"}
              disabled={!props.isConnected || !canConfigureCompanion()}
              onClick={() => setTunnelModeKind("named")}
              class={`rounded border px-2 py-1 text-[10.5px] font-medium ${
                tunnelModeKind() === "named"
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                  : "border-zinc-700 bg-zinc-900 text-zinc-400"
              }`}
            >
              {tr("Named Tunnel")}
            </button>
          </div>

          <Show when={tunnelModeKind() === "named"}>
            <div class="space-y-1.5">
              <div class="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  aria-pressed={namedAuthKind() === "token"}
                  onClick={() => setNamedAuthKind("token")}
                  class={`rounded border px-2 py-1 text-[10px] font-medium ${
                    namedAuthKind() === "token"
                      ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                      : "border-zinc-700 bg-zinc-900 text-zinc-400"
                  }`}
                >
                  {tr("Tunnel Token")}
                </button>
                <button
                  type="button"
                  aria-pressed={namedAuthKind() === "name"}
                  onClick={() => setNamedAuthKind("name")}
                  class={`rounded border px-2 py-1 text-[10px] font-medium ${
                    namedAuthKind() === "name"
                      ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                      : "border-zinc-700 bg-zinc-900 text-zinc-400"
                  }`}
                >
                  {tr("Local Tunnel Name")}
                </button>
              </div>
              <input
                type={namedAuthKind() === "token" ? "password" : "text"}
                aria-label={tr("Cloudflare Tunnel Token")}
                placeholder={
                  namedAuthKind() === "token"
                    ? tr("Cloudflare tunnel token")
                    : tr("Cloudflare local tunnel name (e.g. office)")
                }
                value={namedAuthKind() === "token" ? namedTunnelToken() : namedTunnelName()}
                onInput={(ev) => {
                  if (namedAuthKind() === "token") {
                    setNamedTunnelToken(ev.currentTarget.value);
                  } else {
                    setNamedTunnelName(ev.currentTarget.value);
                  }
                }}
                class={fieldClass}
              />
              <input
                type="text"
                aria-label={tr("Cloudflare Public Hostname")}
                placeholder={tr("e.g. mac.example.com")}
                value={namedPublicHostname()}
                onInput={(ev) => setNamedPublicHostname(ev.currentTarget.value)}
                class={fieldClass}
              />
              <button
                type="button"
                disabled={!props.isConnected || !canConfigureCompanion() || !namedConfigValid()}
                onClick={() => applyCloudflaredMode(true)}
                class="w-full rounded border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
              >
                {tr("Save Named Tunnel")}
              </button>
            </div>
          </Show>

          <Show when={companion().cloudflaredPublicUrl}>
            {(url) => (
              <code class="block truncate font-mono text-[10px] text-sky-300">{url()}</code>
            )}
          </Show>
          <Show when={companion().cloudflaredError}>
            {(err) => (
              <p class="rounded border border-rose-500/30 bg-rose-950/40 px-2 py-1 text-[10.5px] text-rose-300 break-words">
                {err()}
              </p>
            )}
          </Show>
        </div>

        {/* Active route badges */}
        <Show when={companion().activeRoutes.length > 0}>
          <section class="space-y-1" aria-label={tr("Active Companion Routes")}>
            <span class="block text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              {tr("Active E2EE Routes")}
            </span>
            <div class="flex flex-wrap gap-1.5">
              <For each={companion().activeRoutes}>
                {(route) => (
                  <span
                    data-active-route-kind={route.kind}
                    class="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-200"
                    title={route.wsUrl}
                  >
                    {route.label}
                  </span>
                )}
              </For>
            </div>
          </section>
        </Show>

        {/* Mac Sleep Policy */}
        <label class="block space-y-1">
          <span class="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
            {tr("Mac Sleep Policy")}
          </span>
          <select
            aria-label={tr("Mac Sleep Policy")}
            value={companion().sleepPolicy}
            disabled={!props.isConnected || !canConfigureCompanion()}
            onChange={(ev) =>
              props.onConfigureCompanionTransports?.({
                sleepPolicy: ev.currentTarget.value as RemoteSleepPolicy,
              })
            }
            class={fieldClass}
          >
            <For each={SLEEP_POLICY_OPTIONS}>
              {(option) => <option value={option.value}>{option.label}</option>}
            </For>
          </select>
        </label>
      </section>

      {/* Pair Mobile App (QR) */}
      <Show when={canIssueMobilePairing()}>
        <section
          aria-label={tr("Pair Mobile App")}
          class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
              {tr("Mobile App E2EE Pairing")}
            </span>
            <span class="font-mono text-[10px] text-zinc-400">{tr("5 min · single-use")}</span>
          </div>
          <input
            type="text"
            aria-label={tr("Mobile Device Name")}
            placeholder={tr("Suggested device name (e.g. Takehiro iPhone)")}
            value={mobileDeviceName()}
            onInput={(ev) => setMobileDeviceName(ev.currentTarget.value)}
            class={fieldClass}
          />
          <fieldset aria-label={tr("Mobile Device Scope")} class="space-y-1">
            <For each={REMOTE_SCOPE_OPTIONS}>
              {(option) => (
                <label class="flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                  <input
                    type="radio"
                    name="mobile-pairing-scope"
                    aria-label={tr("Mobile Scope: {p0}", { p0: option.label })}
                    value={option.value}
                    checked={mobileScope() === option.value}
                    onChange={() => setMobileScope(option.value)}
                    class="accent-sky-500"
                  />
                  <span class="font-medium">{option.label}</span>
                  <span class="text-zinc-500">— {option.description}</span>
                </label>
              )}
            </For>
          </fieldset>
          <Show when={!pairingReadiness().ready}>
            <div
              role="status"
              data-pairing-readiness={pairingReadiness().status}
              class="space-y-1.5 rounded-lg border border-amber-500/35 bg-amber-950/35 px-2.5 py-2 text-[11px] text-amber-100"
            >
              <p>{pairingReadiness().message}</p>
              <Show
                when={
                  pairingReadiness().suggestEnableLan &&
                  props.isConnected &&
                  canConfigureCompanion() &&
                  props.onConfigureCompanionTransports
                }
              >
                <button
                  type="button"
                  aria-label={tr("Enable LAN Direct")}
                  onClick={() => props.onConfigureCompanionTransports?.({ lanEnabled: true })}
                  class="rounded border border-amber-400/40 bg-amber-500/20 px-2 py-1 text-[10.5px] font-semibold text-amber-100 hover:bg-amber-500/30"
                >
                  {tr("Enable LAN Direct")}
                </button>
              </Show>
            </div>
          </Show>
          <button
            type="button"
            aria-label={tr("Pair Mobile App (QR)")}
            disabled={!props.isConnected || !canIssueMobilePairing() || !pairingReadiness().ready}
            onClick={handleIssueMobileQr}
            class="w-full rounded-md bg-sky-600 px-2.5 py-1.5 text-[11.5px] font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
          >
            {tr("Pair Mobile App (QR)")}
          </button>

          <Show when={renderedPairingQr()}>
            {(qrData) => (
              <section
                aria-label={tr("Mobile Pairing QR Code")}
                data-pairing-ticket-id={qrData().ticket.ticketId}
                class="space-y-2 rounded-lg border border-sky-500/40 bg-zinc-950 p-2.5"
              >
                <div class="flex items-center justify-between text-[10.5px]">
                  <span class="font-medium text-sky-200">{qrData().ticket.hostName}</span>
                  <span class="font-mono text-zinc-400">
                    {formatPairingExpiryText(qrData().ticket.expiresAt, pairingNowMs())}
                  </span>
                </div>
                <section class="flex flex-wrap gap-1" aria-label={tr("QR Code Routes")}>
                  <Show
                    when={qrData().ticket.routes.length > 0}
                    fallback={
                      <span class="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[9.5px] text-rose-200">
                        {tr("No routes")}
                      </span>
                    }
                  >
                    <For each={qrData().ticket.routes}>
                      {(route) => (
                        <span
                          class="rounded-full border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 font-mono text-[9.5px] text-sky-200"
                          title={route.wsUrl}
                        >
                          {route.label ?? route.kind}
                        </span>
                      )}
                    </For>
                  </Show>
                </section>
                <Show
                  when={(() => {
                    const state = evaluateIssuedQrRouteState(
                      qrData().ticket.routes,
                      companion().activeRoutes,
                    );
                    return state.status !== "current" ? state : undefined;
                  })()}
                >
                  {(routeWarning) => (
                    <p
                      role="alert"
                      data-pairing-qr-route-state={routeWarning().status}
                      class={`rounded border px-2.5 py-1.5 text-[10.5px] ${
                        routeWarning().status === "empty"
                          ? "border-rose-500/40 bg-rose-950/40 text-rose-200"
                          : "border-amber-500/40 bg-amber-950/40 text-amber-200"
                      }`}
                    >
                      {routeWarning().message}
                    </p>
                  )}
                </Show>
                <Show
                  when={qrData().qr}
                  fallback={
                    <Show
                      when={qrData().qrLoading}
                      fallback={
                        <p
                          role="alert"
                          class="rounded border border-amber-500/40 bg-amber-950/40 px-2.5 py-2 text-[11px] text-amber-200"
                        >
                          {qrData().qrError ??
                            tr(
                              "QR image unavailable for long route payload; copy the deep link below instead.",
                            )}
                        </p>
                      }
                    >
                      <p
                        role="status"
                        class="rounded border border-zinc-800 bg-zinc-900/70 px-2.5 py-2 text-center text-[11px] text-zinc-400"
                      >
                        {tr("Generating QR code…")}
                      </p>
                    </Show>
                  }
                >
                  {(qrSvg) => (
                    <div class="mx-auto w-48 overflow-hidden rounded-lg bg-white p-2">
                      <svg
                        viewBox={qrSvg().viewBox}
                        shape-rendering="crispEdges"
                        role="img"
                        aria-label={tr("Mobile Pairing QR")}
                        class="block h-auto w-full"
                      >
                        <rect width={qrSvg().totalSize} height={qrSvg().totalSize} fill="#ffffff" />
                        <path d={qrSvg().pathD} fill="#09090b" />
                      </svg>
                    </div>
                  )}
                </Show>
                <div class="space-y-0.5">
                  <span class="text-[10px] text-zinc-400">{tr("Deep link")}</span>
                  <code class="block select-all break-all rounded border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-[10px] text-sky-200">
                    {qrData().deepLink}
                  </code>
                </div>
                <button
                  type="button"
                  aria-label={tr("Dismiss Pairing QR")}
                  onClick={() => props.onDismissPairingTicket?.()}
                  class="w-full rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700"
                >
                  {tr("Dismiss QR")}
                </button>
              </section>
            )}
          </Show>
        </section>
      </Show>

      {/* Tailscale status */}
      <section
        aria-label={tr("Tailscale Status")}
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
            {serveActive() ? tr("Serve active") : tr("Serve off")}
          </span>
        </div>
        <Show
          when={props.tailscaleStatus}
          fallback={
            <p class="text-[11px] text-zinc-500">{tr("Tailscale status not reported yet.")}</p>
          }
        >
          {(ts) => (
            <>
              <p class="ap-help">
                {!ts().installed
                  ? tr("Install Tailscale on the host to use this connection.")
                  : !ts().running
                    ? tr("Start Tailscale on the host to share this workspace.")
                    : serveActive()
                      ? tr("Paired devices can connect through Tailscale.")
                      : tr("Enable Serve to let paired devices connect through Tailscale.")}
              </p>
              <details class="ap-diagnostics" open={!!ts().error}>
                <summary>{tr("Network details")}</summary>
                <dl class="space-y-1 font-mono text-[11px]">
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">{tr("installed")}</dt>
                    <dd class={ts().installed ? "text-emerald-300" : "text-rose-300"}>
                      {ts().installed ? tr("yes") : tr("no")}
                    </dd>
                  </div>
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">{tr("running")}</dt>
                    <dd class={ts().running ? "text-emerald-300" : "text-amber-300"}>
                      {ts().running ? tr("yes") : tr("no")}
                    </dd>
                  </div>
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">{tr("dns name")}</dt>
                    <dd class="truncate text-zinc-300">{ts().dnsName ?? "—"}</dd>
                  </div>
                  <div class="flex items-center justify-between gap-2">
                    <dt class="text-zinc-500">{tr("serve url")}</dt>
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
          aria-label={serveActive() ? tr("Disable Tailscale Serve") : tr("Enable Tailscale Serve")}
          disabled={
            !props.isConnected ||
            !props.canConfigureTailscale ||
            (!serveActive() && props.tailscaleStatus?.running !== true)
          }
          onClick={() => props.onConfigureTailscaleServe(!serveActive())}
          class="w-full rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11.5px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
        >
          {serveActive() ? tr("Disable Tailscale Serve") : tr("Enable Tailscale Serve")}
        </button>
        <Show when={!props.canConfigureTailscale}>
          <p class="text-[10.5px] text-zinc-500">{tr("Configure Serve on the host computer.")}</p>
        </Show>
      </section>

      {/* One-time issued token */}
      <Show when={props.issuedDeviceToken}>
        {(issued) => (
          <section
            aria-label={tr("Issued Pairing Token")}
            data-issued-token-device={issued().device.id}
            class="space-y-2 rounded-xl border border-emerald-500/40 bg-emerald-950/30 p-3"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="text-[10.5px] font-semibold uppercase tracking-wider text-emerald-300">
                {tr("Pairing token for {p0}", { p0: issued().device.deviceName })}
              </span>
              <span class="font-mono text-[10px] text-emerald-300/90">{tr("shown once")}</span>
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
                  <span class="text-[10px] text-emerald-300/90">{tr("Quick connect URL")}</span>
                  <code class="block select-all break-all rounded border border-emerald-500/20 bg-zinc-950 px-2 py-1 font-mono text-[10.5px] text-emerald-200">
                    {url()}
                  </code>
                </div>
              )}
            </Show>
            <p class="text-[10.5px] text-emerald-200/80">
              {tr("Copy it now: the raw token is never stored and cannot be shown again.")}
            </p>
            <button
              type="button"
              aria-label={tr("Dismiss Token")}
              onClick={() => props.onDismissIssuedToken()}
              class="w-full rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11.5px] font-semibold text-emerald-100 hover:bg-emerald-500/25"
            >
              {tr("Dismiss Token")}
            </button>
          </section>
        )}
      </Show>

      {/* Pair new device (legacy browser token, local only) */}
      <Show when={props.canIssueDeviceToken}>
        <details class="ap-pair">
          <summary>{tr("Browser Token (Tailscale only)")}</summary>
          <form
            aria-label={tr("Pair New Device")}
            onSubmit={handleIssue}
            class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
          >
            <span class="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
              {tr("Device name")}
            </span>
            <input
              type="text"
              aria-label={tr("Device Name")}
              placeholder={tr("e.g. Work phone")}
              value={deviceName()}
              onInput={(ev) => setDeviceName(ev.currentTarget.value)}
              class={fieldClass}
            />
            <fieldset aria-label={tr("Device Scope")} class="space-y-1">
              <For each={REMOTE_SCOPE_OPTIONS}>
                {(option) => (
                  <label class="flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                    <input
                      type="radio"
                      name="remote-device-scope"
                      aria-label={tr("Scope: {p0}", { p0: option.label })}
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
              {tr("Access duration")}
              <select
                aria-label={tr("Token Lifetime")}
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
              {tr("Generate Pairing Token")}
            </button>
          </form>
        </details>
      </Show>

      {/* Paired devices */}
      <section aria-label={tr("Paired Devices")} class="space-y-2">
        <div class="flex items-center justify-between px-0.5">
          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            {tr("Paired Devices")}
          </span>
          <span class="font-mono text-[10px] text-zinc-500">
            {tr("{p0} active / {p1}", { p0: activeDeviceCount(), p1: props.pairedDevices.length })}
          </span>
        </div>
        <Show
          when={sortedDevices().length > 0}
          fallback={
            <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-3 text-center text-[11.5px] text-zinc-500">
              {tr("No paired devices")}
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
                          data-device-auth-method={device.authMethod ?? "token"}
                          class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${
                            device.authMethod === "e2ee_key"
                              ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                              : "border-zinc-700 bg-zinc-800 text-zinc-300"
                          }`}
                        >
                          {device.authMethod === "e2ee_key" ? tr("E2EE Key") : tr("Token")}
                        </span>
                        <span
                          data-device-scope={device.scope}
                          class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${
                            device.scope === "full"
                              ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                              : "border-amber-500/40 bg-amber-500/15 text-amber-200"
                          }`}
                        >
                          {tr(device.scope)}
                        </span>
                        <span
                          class={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${deviceStatusClass(status())}`}
                        >
                          {tr(status())}
                        </span>
                      </div>
                    </div>
                    <Show when={device.publicKeyFingerprint}>
                      {(fp) => (
                        <div class="truncate font-mono text-[10px] text-zinc-400" title={fp()}>
                          {tr("Key: {p0}", { p0: fp() })}
                        </div>
                      )}
                    </Show>
                    <div class="ap-help">
                      <div>
                        {device.lastUsedAt
                          ? tr("Last used {p0}", { p0: formatTimestamp(device.lastUsedAt, "") })
                          : tr("Never used")}
                      </div>
                      <div>
                        {device.expiresAt
                          ? tr("Expires {p0}", { p0: formatTimestamp(device.expiresAt, "") })
                          : tr("No expiry")}
                      </div>
                    </div>
                    <Show when={status() !== "revoked" && props.canRevokeDeviceToken}>
                      <button
                        type="button"
                        data-revoke-device={device.id}
                        aria-label={tr("Revoke device {p0}", { p0: device.deviceName })}
                        disabled={!props.isConnected}
                        onClick={() => setRevoking(device.id)}
                        class="w-full rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[10.5px] font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                      >
                        {tr("Revoke access")}
                      </button>
                      <Show when={revoking() === device.id}>
                        <ConfirmAction
                          title={tr("Revoke access for {p0}?", { p0: device.deviceName })}
                          description={
                            device.authMethod === "e2ee_key"
                              ? tr(
                                  "The mobile device will disconnect immediately and will need to scan a new pairing QR code to reconnect.",
                                )
                              : tr(
                                  "The device will disconnect and will need a new pairing token to reconnect.",
                                )
                          }
                          action={tr("Revoke access")}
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
        aria-label={tr("Daemon Lifecycle")}
        class="space-y-2 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
            {tr("Host service")}
          </span>
          <span
            data-daemon-phase={props.daemonStatus?.phase ?? "unknown"}
            class="font-mono text-[10.5px] text-zinc-400"
          >
            {props.daemonStatus
              ? `${tr(props.daemonStatus.phase)} · v${props.daemonStatus.version}`
              : tr("status unavailable")}
          </span>
        </div>
        <Show when={props.daemonStatus}>
          {(daemon) => (
            <div class="grid grid-cols-3 gap-1.5 font-mono text-[10.5px] text-zinc-400">
              <span>{tr("turns {p0}", { p0: daemon().activeTurnCount })}</span>
              <span>{tr("workers {p0}", { p0: daemon().activeWorkerCount })}</span>
              <span>{tr("approvals {p0}", { p0: daemon().pendingPermissionCount })}</span>
            </div>
          )}
        </Show>
        <button
          type="button"
          aria-label={tr("Begin Daemon Drain")}
          disabled={
            !props.isConnected || !props.canBeginDrain || isDraining() || !props.daemonStatus
          }
          onClick={() => setPause(true)}
          class="w-full rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11.5px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
        >
          {isDraining() ? tr("Waiting for active work…") : tr("Pause new work for an update")}
        </button>
        <Show when={pause()}>
          <ConfirmAction
            title={tr("Pause new work on this host?")}
            description={tr(
              "Active work can finish. All projects will stop accepting new work until you resume.",
            )}
            action={tr("Pause new work")}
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
