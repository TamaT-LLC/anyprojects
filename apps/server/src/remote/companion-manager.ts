import { hostname, networkInterfaces } from "node:os";
import {
  type CloudflaredMode,
  type CompanionRouteEndpoint,
  type CompanionTransportStatus,
  DEFAULT_E2EE_LAN_PORT,
  DEFAULT_E2EE_TUNNEL_PORT,
  normalizeCloudflaredPublicHostname,
  type RemoteSleepPolicy,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import type { MainDb } from "../db/main-db.js";
import type { CompanionSettingsRecord } from "../db/phase5-rows.js";
import type { CaffeinateService } from "../runtime/caffeinate.js";
import { errorMessage } from "../runtime/managed-child.js";
import type { CloudflaredService } from "./cloudflared.js";
import type { HostIdentity } from "./e2ee-crypto.js";
import type { E2eeCompanionGateway } from "./e2ee-gateway.js";
import type { MdnsAdvertiser } from "./mdns.js";
import { COMPANION_TAILSCALE_HTTPS_PORT, type TailscaleService } from "./tailscale.js";

export interface ConfigureCompanionTransportsInput {
  readonly lanEnabled?: boolean;
  readonly tailscaleEnabled?: boolean;
  readonly cloudflaredEnabled?: boolean;
  readonly cloudflaredMode?: CloudflaredMode;
  readonly sleepPolicy?: RemoteSleepPolicy;
}

export interface CompanionTransportManagerOptions {
  readonly mainDb: MainDb;
  readonly hostIdentity: HostIdentity;
  readonly hostName?: string;
  readonly e2eeGateway: E2eeCompanionGateway;
  readonly cloudflared: CloudflaredService;
  readonly mdns: MdnsAdvertiser;
  readonly tailscale: TailscaleService;
  readonly caffeinate: CaffeinateService;
  readonly getCachedTailscaleStatus: () => TailscaleStatus | null;
  readonly setCachedTailscaleStatus: (status: TailscaleStatus) => void;
  readonly getActiveTurnCount: () => number;
  readonly getLanAddress?: () => string | null;
  readonly lanPort?: number;
  readonly tunnelPort?: number;
  readonly onStatusUpdated?: (status: CompanionTransportStatus) => void;
  readonly onRoutesUpdated?: (routes: readonly CompanionRouteEndpoint[]) => void;
  readonly tailscaleRetryBaseDelayMs?: number;
  readonly tailscaleHealthCheckIntervalMs?: number;
  readonly now?: () => number;
}

const LAN_ADDRESS_CACHE_TTL_MS = 3_000;
const DEFAULT_TAILSCALE_RETRY_BASE_DELAY_MS = 5_000;
const MAX_TAILSCALE_RETRY_DELAY_MS = 60_000;
const DEFAULT_TAILSCALE_HEALTH_CHECK_INTERVAL_MS = 30_000;
const TAILSCALE_PORT_CONFLICT_ERROR = `Tailscale HTTPS port ${COMPANION_TAILSCALE_HTTPS_PORT} is already used by another service. Free the port; the route will be restored automatically.`;

/** Resolves the first non-internal IPv4 address for LAN mDNS/QR route endpoints. */
export function detectLocalLanIpv4Address(): string | null {
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) {
        return entry.address;
      }
    }
  }
  return null;
}

function validateAndNormalizeCloudflaredMode(mode: CloudflaredMode): CloudflaredMode {
  if (mode.kind !== "named") {
    return mode;
  }
  const normalizedHost = normalizeCloudflaredPublicHostname(mode.publicHostname);
  if (!normalizedHost) {
    throw new Error(`Invalid cloudflared publicHostname: ${mode.publicHostname}`);
  }
  if (mode.tunnelPort !== undefined) {
    if (!Number.isInteger(mode.tunnelPort) || mode.tunnelPort <= 0 || mode.tunnelPort > 65_535) {
      throw new Error(`Invalid cloudflared tunnelPort: ${mode.tunnelPort}`);
    }
  }
  if (mode.auth.kind === "token") {
    const token = mode.auth.token.trim();
    if (token.length === 0) {
      throw new Error("cloudflared named tunnel token must not be empty");
    }
    return {
      kind: "named",
      auth: { kind: "token", token },
      publicHostname: normalizedHost,
      ...(mode.tunnelPort !== undefined ? { tunnelPort: mode.tunnelPort } : {}),
    };
  }
  const name = mode.auth.name.trim();
  if (name.length === 0 || name.startsWith("-") || /\s/.test(name)) {
    throw new Error("cloudflared named tunnel name is invalid");
  }
  return {
    kind: "named",
    auth: { kind: "name", name },
    publicHostname: normalizedHost,
    ...(mode.tunnelPort !== undefined ? { tunnelPort: mode.tunnelPort } : {}),
  };
}

function routesEqual(
  a: readonly CompanionRouteEndpoint[],
  b: readonly CompanionRouteEndpoint[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) {
      return false;
    }
    if (left.kind !== right.kind || left.wsUrl !== right.wsUrl || left.label !== right.label) {
      return false;
    }
  }
  return true;
}

/**
 * Coordinates the 3 Mobile Companion transports (`LAN/mDNS`, `Tailscale`, `cloudflared`),
 * the separate `E2eeCompanionGateway`, and `CaffeinateService` power assertions.
 */
export class CompanionTransportManager {
  private readonly options: CompanionTransportManagerOptions;
  private readonly hostName: string;
  private readonly lanPort: number;
  private readonly tunnelPort: number;
  private readonly customGetLanAddress: (() => string | null) | undefined;
  private readonly tailscaleRetryBaseDelayMs: number;
  private readonly tailscaleHealthCheckIntervalMs: number;
  private readonly now: () => number;
  private readonly unsubscribeCloudflared: () => void;
  private readonly unsubscribeMdns: () => void;

  private settings: CompanionSettingsRecord;
  private lastRoutes: readonly CompanionRouteEndpoint[] = [];
  private lastCaffeinateActive = false;
  private lanError: string | undefined;
  private tunnelError: string | undefined;
  private tailscaleCompanionActive = false;
  private tailscaleCompanionPort: number | null = null;
  private tailscaleRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private tailscaleRetryAttempts = 0;
  private tailscaleHealthCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedLanAddress: { readonly value: string | null; readonly expiresAt: number } | null =
    null;
  private pendingCaffeinateSync: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(options: CompanionTransportManagerOptions) {
    this.options = options;
    this.hostName =
      options.hostName ??
      (hostname()
        .replace(/\.local$/i, "")
        .trim() ||
        "AnyProjects Mac");
    this.lanPort = options.lanPort ?? DEFAULT_E2EE_LAN_PORT;
    this.tunnelPort = options.tunnelPort ?? DEFAULT_E2EE_TUNNEL_PORT;
    this.customGetLanAddress = options.getLanAddress;
    this.tailscaleRetryBaseDelayMs = Math.max(
      10,
      options.tailscaleRetryBaseDelayMs ?? DEFAULT_TAILSCALE_RETRY_BASE_DELAY_MS,
    );
    this.tailscaleHealthCheckIntervalMs = Math.max(
      10,
      options.tailscaleHealthCheckIntervalMs ?? DEFAULT_TAILSCALE_HEALTH_CHECK_INTERVAL_MS,
    );
    this.now = options.now ?? Date.now;
    this.settings = options.mainDb.getCompanionSettings();

    this.unsubscribeCloudflared = options.cloudflared.onRouteChange(() => {
      if (!this.closed) {
        this.emitChanges(true);
      }
    });
    this.unsubscribeMdns = options.mdns.onStatusChange(() => {
      if (!this.closed) {
        this.emitChanges(true);
      }
    });
  }

  private resolveLanAddress(): string | null {
    if (this.customGetLanAddress) {
      return this.customGetLanAddress();
    }
    const nowMs = this.now();
    if (this.cachedLanAddress && nowMs < this.cachedLanAddress.expiresAt) {
      return this.cachedLanAddress.value;
    }
    const value = detectLocalLanIpv4Address();
    this.cachedLanAddress = { value, expiresAt: nowMs + LAN_ADDRESS_CACHE_TTL_MS };
    return value;
  }

  getHostName(): string {
    return this.hostName;
  }

  private collectExpectedTailscaleProxyUrls(
    settings: CompanionSettingsRecord,
    extraPort?: number | null,
  ): string[] {
    const urls: string[] = [];
    const addPort = (port: number | null | undefined) => {
      if (typeof port === "number" && port > 0) {
        const url = `http://127.0.0.1:${port}`;
        if (!urls.includes(url)) {
          urls.push(url);
        }
      }
    };
    addPort(this.tailscaleCompanionPort);
    addPort(extraPort);
    addPort(this.options.e2eeGateway.getTunnelPort());
    addPort(this.tunnelPort);
    if (settings.cloudflaredMode.kind === "named") {
      addPort(settings.cloudflaredMode.tunnelPort);
    }
    return urls;
  }

  initialize(): Promise<CompanionTransportStatus> {
    return this.enqueue(async () => {
      if (this.closed) {
        throw new Error("Companion transport manager is closed");
      }
      this.cachedLanAddress = null;
      this.settings = this.options.mainDb.getCompanionSettings();
      const expectedTailscaleProxyUrls = this.collectExpectedTailscaleProxyUrls(this.settings);
      let staleServe8443 = false;
      let preverifiedDisableOwnership = false;
      if (!this.settings.tailscaleEnabled && expectedTailscaleProxyUrls.length > 0) {
        if (typeof this.options.tailscale.inspectServePortOwnership === "function") {
          const probe = await this.options.tailscale
            .inspectServePortOwnership(COMPANION_TAILSCALE_HTTPS_PORT, expectedTailscaleProxyUrls)
            .catch(() => ({ ownership: "unknown" as const, status: undefined }));
          if (probe.status) {
            this.options.setCachedTailscaleStatus(probe.status);
          }
          if (probe.ownership === "owned") {
            staleServe8443 = true;
            preverifiedDisableOwnership = true;
          }
        } else if (typeof this.options.tailscale.isServeProxyingTo === "function") {
          staleServe8443 =
            (await this.options.tailscale
              .isServeProxyingTo(COMPANION_TAILSCALE_HTTPS_PORT, expectedTailscaleProxyUrls)
              .catch(() => false)) === true;
        }
      }
      await this.applySettings(
        this.settings,
        this.settings.tailscaleEnabled || staleServe8443,
        preverifiedDisableOwnership,
      );
      this.lastCaffeinateActive = this.options.caffeinate.isActive();
      return this.emitChanges(true);
    });
  }

  configure(input: ConfigureCompanionTransportsInput): Promise<CompanionTransportStatus> {
    return this.enqueue(async () => {
      if (this.closed) {
        throw new Error("Companion transport manager is closed");
      }
      this.cachedLanAddress = null;
      const prev = this.settings;
      const candidateEnabled = input.cloudflaredEnabled ?? prev.cloudflaredEnabled;
      const rawMode = input.cloudflaredMode ?? prev.cloudflaredMode;
      const validatedMode =
        rawMode.kind === "named" && (candidateEnabled || input.cloudflaredMode?.kind === "named")
          ? validateAndNormalizeCloudflaredMode(rawMode)
          : rawMode;
      const next: CompanionSettingsRecord = {
        lanEnabled: input.lanEnabled ?? prev.lanEnabled,
        tailscaleEnabled: input.tailscaleEnabled ?? prev.tailscaleEnabled,
        cloudflaredEnabled: candidateEnabled,
        cloudflaredMode: validatedMode,
        sleepPolicy: input.sleepPolicy ?? prev.sleepPolicy,
        updatedAt: this.now(),
      };
      this.settings = this.options.mainDb.saveCompanionSettings(next);
      const shouldUpdateTailscale =
        input.tailscaleEnabled !== undefined ||
        (next.tailscaleEnabled && this.options.e2eeGateway.getTunnelPort() === null);
      await this.applySettings(next, shouldUpdateTailscale);
      return this.emitChanges(true);
    });
  }

  syncCaffeinate(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.pendingCaffeinateSync) {
      return this.pendingCaffeinateSync;
    }
    const syncPromise = this.enqueue(async () => {
      // Clear before reading active turns so coalescing only merges callers waiting
      // prior to execution; any state change arriving mid-sync schedules a fresh trailing sync.
      if (this.pendingCaffeinateSync === syncPromise) {
        this.pendingCaffeinateSync = null;
      }
      if (this.closed) {
        return;
      }
      await this.syncCaffeinateInternal();
      const active = this.options.caffeinate.isActive();
      if (active !== this.lastCaffeinateActive) {
        this.lastCaffeinateActive = active;
        this.options.onStatusUpdated?.(this.getStatus());
      }
    }).finally(() => {
      if (this.pendingCaffeinateSync === syncPromise) {
        this.pendingCaffeinateSync = null;
      }
    });
    this.pendingCaffeinateSync = syncPromise;
    return syncPromise;
  }

  getActiveRoutes(): readonly CompanionRouteEndpoint[] {
    const routes: CompanionRouteEndpoint[] = [];
    const lanPort = this.options.e2eeGateway.getLanPort();
    if (this.settings.lanEnabled && lanPort !== null) {
      const lanAddr = this.resolveLanAddress();
      if (lanAddr) {
        routes.push({
          kind: "lan",
          wsUrl: `ws://${lanAddr}:${lanPort}/ws`,
          label: "LAN Direct",
        });
      }
    }
    const tsStatus = this.options.getCachedTailscaleStatus();
    const tunnelPort = this.options.e2eeGateway.getTunnelPort();
    if (
      this.settings.tailscaleEnabled &&
      tunnelPort !== null &&
      this.tailscaleCompanionActive &&
      this.tailscaleCompanionPort === tunnelPort &&
      tsStatus?.running &&
      tsStatus.dnsName
    ) {
      routes.push({
        kind: "tailscale",
        wsUrl: `wss://${tsStatus.dnsName}:${COMPANION_TAILSCALE_HTTPS_PORT}/ws`,
        label: "Tailscale",
      });
    }
    const cfStatus = this.options.cloudflared.getStatus();
    if (this.settings.cloudflaredEnabled && cfStatus.ready && cfStatus.wsUrl) {
      routes.push({
        kind: "cloudflared",
        wsUrl: cfStatus.wsUrl,
        label: "Cloudflare Tunnel",
      });
    }
    return routes;
  }

  getStatus(): CompanionTransportStatus {
    const cf = this.options.cloudflared.getStatus();
    const mdns = this.options.mdns.getStatus();
    const lanPort = this.options.e2eeGateway.getLanPort();
    const tunnelPort = this.options.e2eeGateway.getTunnelPort();
    return {
      hostId: this.options.hostIdentity.hostId,
      hostName: this.hostName,
      hostPublicKeyBase64Url: this.options.hostIdentity.hostPublicKeyBase64Url,
      hostKeyFingerprint: this.options.hostIdentity.hostKeyFingerprint,
      lanEnabled: this.settings.lanEnabled,
      lanPort,
      ...(this.lanError !== undefined ? { lanError: this.lanError } : {}),
      mdnsActive: mdns.active,
      ...(mdns.error !== undefined ? { mdnsError: mdns.error } : {}),
      tailscaleEnabled: this.settings.tailscaleEnabled,
      cloudflaredEnabled: this.settings.cloudflaredEnabled,
      cloudflaredMode: this.settings.cloudflaredMode,
      cloudflaredRunning: cf.running,
      cloudflaredPublicUrl: cf.publicUrl,
      ...(cf.error !== undefined ? { cloudflaredError: cf.error } : {}),
      tunnelPort,
      ...(this.tunnelError !== undefined ? { tunnelError: this.tunnelError } : {}),
      sleepPolicy: this.settings.sleepPolicy,
      caffeinateActive: this.options.caffeinate.isActive(),
      activeRoutes: this.getActiveRoutes(),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearTailscaleRetry();
    this.clearTailscaleHealthCheck();
    this.unsubscribeCloudflared();
    this.unsubscribeMdns();
    this.options.mdns.cancelPendingRegistrationNow?.();
    await this.enqueue(async () => {
      await Promise.all([
        this.options.cloudflared.stop().catch(() => undefined),
        this.options.mdns.stop().catch(() => undefined),
        this.options.caffeinate.stop().catch(() => undefined),
        this.options.e2eeGateway.close().catch(() => undefined),
      ]);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private emitChanges(forceStatus = false): CompanionTransportStatus {
    const status = this.getStatus();
    const routesChanged = !routesEqual(this.lastRoutes, status.activeRoutes);
    if (routesChanged) {
      this.lastRoutes = status.activeRoutes;
      this.options.onRoutesUpdated?.(status.activeRoutes);
    }
    if (forceStatus || routesChanged) {
      this.options.onStatusUpdated?.(status);
    }
    return status;
  }

  private async syncCaffeinateInternal(): Promise<void> {
    const anyRemoteTransportEnabled =
      this.settings.lanEnabled ||
      this.settings.tailscaleEnabled ||
      this.settings.cloudflaredEnabled;
    await this.options.caffeinate.update({
      activeTurnCount: this.options.getActiveTurnCount(),
      anyRemoteTransportEnabled,
      sleepPolicy: this.settings.sleepPolicy,
    });
  }

  private async applySettings(
    settings: CompanionSettingsRecord,
    forceTailscaleSync: boolean,
    preverifiedDisableOwnership = false,
  ): Promise<void> {
    if (this.closed) {
      return;
    }
    const prevTunnelPort = this.options.e2eeGateway.getTunnelPort();
    const tunnelListenerEnabled = settings.cloudflaredEnabled || settings.tailscaleEnabled;
    const desiredTunnelPort =
      settings.cloudflaredEnabled && settings.cloudflaredMode.kind === "named"
        ? (settings.cloudflaredMode.tunnelPort ?? this.tunnelPort)
        : this.tunnelPort;

    try {
      await this.options.e2eeGateway.reconfigure({
        tunnelListenerEnabled,
        tunnelPort: desiredTunnelPort,
      });
      this.tunnelError = undefined;
    } catch (err) {
      this.tunnelError = errorMessage(err);
    }

    if (this.closed) {
      return;
    }

    try {
      await this.options.e2eeGateway.reconfigure({
        lanEnabled: settings.lanEnabled,
        lanPort: this.lanPort,
      });
      this.lanError = undefined;
    } catch (err) {
      this.lanError = errorMessage(err);
    }

    if (this.closed) {
      return;
    }

    const lanPort = this.options.e2eeGateway.getLanPort();
    const tunnelPort = this.options.e2eeGateway.getTunnelPort();

    const mergeTailscaleResultStatus = (result: {
      readonly status: TailscaleStatus;
      readonly error?: string;
    }): TailscaleStatus =>
      result.error !== undefined && result.status.error === undefined
        ? { ...result.status, error: result.error }
        : result.status;

    const mdnsTask =
      settings.lanEnabled && lanPort !== null
        ? this.options.mdns.start(lanPort, this.options.hostIdentity.hostId)
        : this.options.mdns.stop();

    const cloudflaredTask =
      settings.cloudflaredEnabled && tunnelPort !== null
        ? this.options.cloudflared.reconfigure({
            enabled: true,
            port: tunnelPort,
            mode: settings.cloudflaredMode,
          })
        : this.options.cloudflared.stop();

    const disableTailscaleCompanionServe = async (): Promise<void> => {
      const expectedUrls = this.collectExpectedTailscaleProxyUrls(settings, prevTunnelPort);
      if (
        !preverifiedDisableOwnership &&
        expectedUrls.length > 0 &&
        typeof this.options.tailscale.inspectServePortOwnership === "function"
      ) {
        const probe = await this.options.tailscale
          .inspectServePortOwnership(COMPANION_TAILSCALE_HTTPS_PORT, expectedUrls)
          .catch(() => ({ ownership: "unknown" as const, status: undefined }));
        if (probe.ownership === "unowned") {
          // Port 8443 is already inactive or now serves another user service: never delete it.
          if (probe.status) {
            this.options.setCachedTailscaleStatus(probe.status);
          }
          this.tailscaleCompanionActive = false;
          this.tailscaleCompanionPort = null;
          return;
        }
        if (probe.ownership === "unknown") {
          // Ownership could not be confirmed (e.g. Tailscale CLI/daemon error or unparseable status):
          // do NOT blindly run `serve --https=8443 off`, which could stop an unrelated user service.
          if (probe.status) {
            this.options.setCachedTailscaleStatus(probe.status);
          }
          if (!this.tailscaleCompanionActive) {
            this.tailscaleCompanionPort = null;
          }
          return;
        }
      }
      const result = await this.options.tailscale.configureServeForPort(
        false,
        0,
        COMPANION_TAILSCALE_HTTPS_PORT,
      );
      const confirmedInactive = result.portStatusConfirmed === true && !result.portActive;
      this.options.setCachedTailscaleStatus(
        confirmedInactive ? result.status : mergeTailscaleResultStatus(result),
      );
      const disablePending =
        !confirmedInactive && (result.portActive || result.error !== undefined);
      this.tailscaleCompanionActive = disablePending;
      if (!disablePending) {
        this.tailscaleCompanionPort = null;
      }
    };

    const tailscaleTask = (async () => {
      if (settings.tailscaleEnabled) {
        if (tunnelPort === null) {
          if (this.tailscaleCompanionActive) {
            await disableTailscaleCompanionServe();
          } else {
            this.tailscaleCompanionActive = false;
            this.tailscaleCompanionPort = null;
          }
        } else if (
          forceTailscaleSync ||
          !this.tailscaleCompanionActive ||
          prevTunnelPort !== tunnelPort ||
          this.tailscaleCompanionPort !== tunnelPort
        ) {
          await this.enableTailscaleCompanionServe(tunnelPort, settings, prevTunnelPort);
        }
      } else if (forceTailscaleSync || this.tailscaleCompanionActive) {
        await disableTailscaleCompanionServe();
      }
    })();

    await Promise.all([mdnsTask, cloudflaredTask, tailscaleTask]);

    if (this.closed) {
      return;
    }

    await this.syncCaffeinateInternal();
    this.lastCaffeinateActive = this.options.caffeinate.isActive();
    this.scheduleTailscaleRetryIfNeeded();
    this.scheduleTailscaleHealthCheckIfNeeded();
  }

  private async enableTailscaleCompanionServe(
    port: number,
    settings: CompanionSettingsRecord,
    prevPort?: number | null,
  ): Promise<void> {
    if (typeof this.options.tailscale.inspectServePortOwnership === "function") {
      const expectedUrls = this.collectExpectedTailscaleProxyUrls(settings, prevPort);
      const targetProxyUrl = `http://127.0.0.1:${port}`;
      const probe = await this.options.tailscale
        .inspectServePortOwnership(COMPANION_TAILSCALE_HTTPS_PORT, expectedUrls, targetProxyUrl)
        .catch(() => ({
          ownership: "unknown" as const,
          portActive: undefined,
          exactTargetActive: undefined,
          status: undefined,
        }));
      if (probe.ownership === "owned" && probe.exactTargetActive === true && probe.status) {
        this.options.setCachedTailscaleStatus(probe.status);
        this.tailscaleCompanionActive = true;
        this.tailscaleCompanionPort = port;
        return;
      }
      if (probe.ownership === "unowned" && probe.portActive === true) {
        if (probe.status) {
          this.options.setCachedTailscaleStatus({
            ...probe.status,
            error: TAILSCALE_PORT_CONFLICT_ERROR,
          });
        }
        this.tailscaleCompanionActive = false;
        this.tailscaleCompanionPort = null;
        return;
      }
      if (probe.ownership === "unknown") {
        // Ownership cannot be confirmed (e.g., tailscaled not ready or CLI error):
        // never overwrite port 8443 blindly; let retry backoff re-check once Tailscale is ready.
        if (probe.status) {
          this.options.setCachedTailscaleStatus(
            probe.status.error !== undefined
              ? probe.status
              : {
                  ...probe.status,
                  error: `Unable to verify Tailscale Serve port ${COMPANION_TAILSCALE_HTTPS_PORT} ownership.`,
                },
          );
        }
        this.tailscaleCompanionActive = false;
        this.tailscaleCompanionPort = null;
        return;
      }
    }

    const result = await this.options.tailscale.configureServeForPort(
      true,
      port,
      COMPANION_TAILSCALE_HTTPS_PORT,
    );
    const mergedStatus =
      result.error !== undefined && result.status.error === undefined
        ? { ...result.status, error: result.error }
        : result.status;
    this.options.setCachedTailscaleStatus(mergedStatus);
    this.tailscaleCompanionActive = result.portActive && result.error === undefined;
    this.tailscaleCompanionPort = this.tailscaleCompanionActive ? port : null;
  }

  private clearTailscaleRetry(): void {
    if (this.tailscaleRetryTimer !== null) {
      clearTimeout(this.tailscaleRetryTimer);
      this.tailscaleRetryTimer = null;
    }
    this.tailscaleRetryAttempts = 0;
  }

  private clearTailscaleHealthCheck(): void {
    if (this.tailscaleHealthCheckTimer !== null) {
      clearTimeout(this.tailscaleHealthCheckTimer);
      this.tailscaleHealthCheckTimer = null;
    }
  }

  private scheduleTailscaleHealthCheckIfNeeded(): void {
    const tunnelPort = this.options.e2eeGateway.getTunnelPort();
    if (
      this.closed ||
      !this.settings.tailscaleEnabled ||
      !this.tailscaleCompanionActive ||
      tunnelPort === null ||
      typeof this.options.tailscale.inspectServePortOwnership !== "function"
    ) {
      this.clearTailscaleHealthCheck();
      return;
    }
    if (this.tailscaleHealthCheckTimer !== null) {
      return;
    }
    this.tailscaleHealthCheckTimer = setTimeout(() => {
      this.tailscaleHealthCheckTimer = null;
      if (this.closed) {
        return;
      }
      void this.enqueue(async () => {
        if (this.closed || !this.settings.tailscaleEnabled || !this.tailscaleCompanionActive) {
          this.clearTailscaleHealthCheck();
          return;
        }
        const activeTunnelPort = this.options.e2eeGateway.getTunnelPort();
        if (activeTunnelPort === null) {
          this.clearTailscaleHealthCheck();
          return;
        }
        const expectedUrls = this.collectExpectedTailscaleProxyUrls(
          this.settings,
          activeTunnelPort,
        );
        const probe = await this.options.tailscale
          .inspectServePortOwnership(COMPANION_TAILSCALE_HTTPS_PORT, expectedUrls)
          .catch(() => ({
            ownership: "unknown" as const,
            portActive: undefined,
            status: undefined,
          }));
        if (this.closed || !this.settings.tailscaleEnabled || !this.tailscaleCompanionActive) {
          this.clearTailscaleHealthCheck();
          return;
        }
        if (probe.ownership === "owned") {
          if (probe.status) {
            this.options.setCachedTailscaleStatus(probe.status);
          }
          this.emitChanges(false);
          this.scheduleTailscaleHealthCheckIfNeeded();
          return;
        }
        if (probe.ownership === "unowned" && probe.portActive === false) {
          // Port 8443 serve mapping disappeared externally (e.g. tailscale serve reset / restart);
          // immediately re-publish it so mobile clients can reconnect without manual intervention.
          this.tailscaleCompanionActive = false;
          this.tailscaleCompanionPort = null;
          await this.enableTailscaleCompanionServe(activeTunnelPort, this.settings);
          this.emitChanges(true);
          if (this.tailscaleCompanionActive) {
            this.clearTailscaleRetry();
            this.scheduleTailscaleHealthCheckIfNeeded();
          } else {
            this.scheduleTailscaleRetryIfNeeded();
          }
          return;
        }
        if (probe.ownership === "unowned" && probe.portActive === true) {
          if (probe.status) {
            this.options.setCachedTailscaleStatus({
              ...probe.status,
              error: TAILSCALE_PORT_CONFLICT_ERROR,
            });
          }
          this.tailscaleCompanionActive = false;
          this.tailscaleCompanionPort = null;
          this.emitChanges(true);
          this.scheduleTailscaleRetryIfNeeded();
          return;
        }
        // Ownership unknown (e.g. tailscaled stopped or transient CLI hiccup):
        // reflect stopped daemon in cached status so unreachable routes are withdrawn, then re-check.
        if (probe.status && !probe.status.running) {
          this.options.setCachedTailscaleStatus(probe.status);
          this.emitChanges(false);
        }
        this.scheduleTailscaleHealthCheckIfNeeded();
      }).catch(() => {
        if (!this.closed) {
          this.scheduleTailscaleHealthCheckIfNeeded();
        }
      });
    }, this.tailscaleHealthCheckIntervalMs);
    this.tailscaleHealthCheckTimer.unref?.();
  }

  private scheduleTailscaleRetryIfNeeded(): void {
    const tunnelPort = this.options.e2eeGateway.getTunnelPort();
    if (
      this.closed ||
      !this.settings.tailscaleEnabled ||
      this.tailscaleCompanionActive ||
      tunnelPort === null
    ) {
      this.clearTailscaleRetry();
      return;
    }
    if (this.tailscaleRetryTimer !== null) {
      return;
    }
    const delayMs = Math.min(
      MAX_TAILSCALE_RETRY_DELAY_MS,
      this.tailscaleRetryBaseDelayMs * 2 ** Math.min(this.tailscaleRetryAttempts, 4),
    );
    this.tailscaleRetryAttempts += 1;
    this.tailscaleRetryTimer = setTimeout(() => {
      this.tailscaleRetryTimer = null;
      if (this.closed) {
        return;
      }
      void this.enqueue(async () => {
        if (this.closed || !this.settings.tailscaleEnabled || this.tailscaleCompanionActive) {
          this.clearTailscaleRetry();
          return;
        }
        const activeTunnelPort = this.options.e2eeGateway.getTunnelPort();
        if (activeTunnelPort === null) {
          this.clearTailscaleRetry();
          return;
        }
        await this.enableTailscaleCompanionServe(activeTunnelPort, this.settings);
        if (this.tailscaleCompanionActive) {
          this.clearTailscaleRetry();
          this.scheduleTailscaleHealthCheckIfNeeded();
          this.emitChanges(true);
        } else {
          this.scheduleTailscaleRetryIfNeeded();
        }
      }).catch(() => {
        if (!this.closed) {
          this.scheduleTailscaleRetryIfNeeded();
        }
      });
    }, delayMs);
    this.tailscaleRetryTimer.unref?.();
  }
}
