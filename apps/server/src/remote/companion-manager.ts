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
  readonly now?: () => number;
}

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
  private readonly getLanAddress: () => string | null;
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
    this.getLanAddress = options.getLanAddress ?? detectLocalLanIpv4Address;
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

  getHostName(): string {
    return this.hostName;
  }

  initialize(): Promise<CompanionTransportStatus> {
    return this.enqueue(async () => {
      if (this.closed) {
        throw new Error("Companion transport manager is closed");
      }
      this.settings = this.options.mainDb.getCompanionSettings();
      const staleServe8443 =
        !this.settings.tailscaleEnabled &&
        (await this.options.tailscale
          .isServePortActive?.(COMPANION_TAILSCALE_HTTPS_PORT)
          .catch(() => false)) === true;
      await this.applySettings(this.settings, this.settings.tailscaleEnabled || staleServe8443);
      this.lastRoutes = this.getActiveRoutes();
      this.lastCaffeinateActive = this.options.caffeinate.isActive();
      return this.getStatus();
    });
  }

  configure(input: ConfigureCompanionTransportsInput): Promise<CompanionTransportStatus> {
    return this.enqueue(async () => {
      if (this.closed) {
        throw new Error("Companion transport manager is closed");
      }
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
      const status = this.getStatus();
      this.emitChanges(true);
      return status;
    });
  }

  syncCaffeinate(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      await this.syncCaffeinateInternal();
      const active = this.options.caffeinate.isActive();
      if (active !== this.lastCaffeinateActive) {
        this.lastCaffeinateActive = active;
        this.options.onStatusUpdated?.(this.getStatus());
      }
    });
  }

  getActiveRoutes(): readonly CompanionRouteEndpoint[] {
    const routes: CompanionRouteEndpoint[] = [];
    const lanPort = this.options.e2eeGateway.getLanPort();
    if (this.settings.lanEnabled && lanPort !== null) {
      const lanAddr = this.getLanAddress();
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

  private emitChanges(forceStatus = false): void {
    const status = this.getStatus();
    const routesChanged = !routesEqual(this.lastRoutes, status.activeRoutes);
    if (routesChanged) {
      this.lastRoutes = status.activeRoutes;
      this.options.onRoutesUpdated?.(status.activeRoutes);
    }
    if (forceStatus || routesChanged) {
      this.options.onStatusUpdated?.(status);
    }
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
    if (settings.lanEnabled && lanPort !== null) {
      await this.options.mdns.start(lanPort, this.options.hostIdentity.hostId);
    } else {
      await this.options.mdns.stop();
    }

    if (this.closed) {
      return;
    }

    const tunnelPort = this.options.e2eeGateway.getTunnelPort();
    if (settings.cloudflaredEnabled && tunnelPort !== null) {
      await this.options.cloudflared.reconfigure({
        enabled: true,
        port: tunnelPort,
        mode: settings.cloudflaredMode,
      });
    } else {
      await this.options.cloudflared.stop();
    }

    if (this.closed) {
      return;
    }

    const mergeTailscaleResultStatus = (result: {
      readonly status: TailscaleStatus;
      readonly error?: string;
    }): TailscaleStatus =>
      result.error !== undefined && result.status.error === undefined
        ? { ...result.status, error: result.error }
        : result.status;

    if (settings.tailscaleEnabled) {
      if (tunnelPort === null) {
        if (this.tailscaleCompanionActive) {
          const result = await this.options.tailscale.configureServeForPort(
            false,
            0,
            COMPANION_TAILSCALE_HTTPS_PORT,
          );
          this.options.setCachedTailscaleStatus(mergeTailscaleResultStatus(result));
          this.tailscaleCompanionActive = result.portActive || result.error !== undefined;
        } else {
          this.tailscaleCompanionActive = false;
        }
        this.tailscaleCompanionPort = null;
      } else if (
        forceTailscaleSync ||
        !this.tailscaleCompanionActive ||
        prevTunnelPort !== tunnelPort ||
        this.tailscaleCompanionPort !== tunnelPort
      ) {
        const result = await this.options.tailscale.configureServeForPort(
          true,
          tunnelPort,
          COMPANION_TAILSCALE_HTTPS_PORT,
        );
        this.options.setCachedTailscaleStatus(mergeTailscaleResultStatus(result));
        this.tailscaleCompanionActive = result.portActive && result.error === undefined;
        this.tailscaleCompanionPort = this.tailscaleCompanionActive ? tunnelPort : null;
      }
    } else if (forceTailscaleSync || this.tailscaleCompanionActive) {
      const result = await this.options.tailscale.configureServeForPort(
        false,
        0,
        COMPANION_TAILSCALE_HTTPS_PORT,
      );
      this.options.setCachedTailscaleStatus(mergeTailscaleResultStatus(result));
      const disablePending = result.portActive || result.error !== undefined;
      this.tailscaleCompanionActive = disablePending;
      if (!disablePending) {
        this.tailscaleCompanionPort = null;
      }
    }

    if (this.closed) {
      return;
    }

    await this.syncCaffeinateInternal();
    this.lastCaffeinateActive = this.options.caffeinate.isActive();
  }
}
