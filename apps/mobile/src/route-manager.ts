import type { CompanionRouteEndpoint, CompanionRouteKind } from "@anyprojects/contracts";
import type { MobileRouteTransport } from "@anyprojects/web";
import { openRouteHint, type RouteHintEnvelopeInput } from "./e2ee-transport.js";
import type { HostVault, PairedHostRecord, PendingPairingSession } from "./host-vault.js";
import type {
  AppPluginLike,
  NetworkPluginLike,
  PluginListenerHandleLike,
  ZeroconfPluginLike,
  ZeroconfServicePayload,
} from "./native-plugins.js";

const MDNS_SERVICE_TYPE = "_anyprojects._tcp";
const MDNS_SERVICE_TYPE_DOT = "_anyprojects._tcp.";
const MDNS_DOMAIN = "local.";
const ROUTE_FAILURE_COOLDOWN_MS = 15_000;

export interface ResolvedRouteCandidate {
  readonly transport: MobileRouteTransport;
  readonly kind: CompanionRouteKind | "custom";
  readonly wsUrl: string;
  readonly label: string;
  readonly source: "mdns" | "stored" | "custom";
}

export interface RouteManagerOptions {
  readonly vault: HostVault;
  readonly zeroconf: ZeroconfPluginLike;
  readonly network: NetworkPluginLike;
  readonly app: AppPluginLike;
  readonly onReconnectNeeded?: () => void;
  readonly onPresenceChange?: (isActive: boolean) => void;
  readonly now?: () => number;
}

function isValidEndpointForKind(endpoint: CompanionRouteEndpoint): boolean {
  if (!endpoint.wsUrl) {
    return false;
  }
  if (endpoint.kind === "lan") {
    return endpoint.wsUrl.startsWith("ws://") || endpoint.wsUrl.startsWith("wss://");
  }
  // Remote Tailscale & Cloudflare routes must always use TLS (wss://).
  return endpoint.wsUrl.startsWith("wss://");
}

function normalizeRouteList(raw: unknown): readonly CompanionRouteEndpoint[] {
  let list: unknown = raw;
  if (!Array.isArray(raw) && typeof raw === "object" && raw !== null) {
    list = (raw as { readonly routes?: unknown }).routes;
  }
  if (!Array.isArray(list)) {
    return [];
  }
  const out: CompanionRouteEndpoint[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const candidate = item as Partial<CompanionRouteEndpoint>;
    if (
      (candidate.kind === "lan" ||
        candidate.kind === "tailscale" ||
        candidate.kind === "cloudflared") &&
      typeof candidate.wsUrl === "string" &&
      typeof candidate.label === "string" &&
      isValidEndpointForKind(candidate as CompanionRouteEndpoint)
    ) {
      out.push({
        kind: candidate.kind,
        wsUrl: candidate.wsUrl,
        label: candidate.label,
      });
    }
  }
  return out;
}

function pickMdnsAddress(service: ZeroconfServicePayload): string | null {
  const ipv4s = service.ipv4Addresses ?? [];
  for (const ip of ipv4s) {
    if (ip && !ip.startsWith("169.254.") && !ip.startsWith("127.")) {
      return ip;
    }
  }
  if (ipv4s[0]) {
    return ipv4s[0];
  }
  const hostname = service.hostname?.trim();
  if (hostname) {
    return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  }
  const ipv6 = service.ipv6Addresses?.[0];
  if (ipv6) {
    return `[${ipv6}]`;
  }
  return null;
}

function toMdnsEndpoint(service: ZeroconfServicePayload): {
  readonly hostId: string;
  readonly endpoint: CompanionRouteEndpoint;
} | null {
  const hostId = service.txtRecord?.["hostId"]?.trim();
  const port = service.port;
  if (
    !hostId ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65_535
  ) {
    return null;
  }
  const host = pickMdnsAddress(service);
  if (!host) {
    return null;
  }
  return {
    hostId,
    endpoint: {
      kind: "lan",
      wsUrl: `ws://${host}:${port}/ws`,
      label: "Local (mDNS)",
    },
  };
}

function toMobileTransport(
  kind: CompanionRouteKind,
  source: "mdns" | "stored",
): MobileRouteTransport {
  if (kind === "lan") {
    return source === "mdns" ? "local_mdns" : "local_lan";
  }
  if (kind === "tailscale") {
    return "tailscale";
  }
  return "cloudflare";
}

function defaultLabelForTransport(transport: MobileRouteTransport): string {
  switch (transport) {
    case "local_mdns":
      return "Local (mDNS)";
    case "local_lan":
      return "Local LAN";
    case "tailscale":
      return "Tailscale";
    case "cloudflare":
      return "Cloudflare";
    case "relay":
      return "Custom";
  }
}

/**
 * Manages 3-tier route selection (`LAN (mDNS -> LAN IP) -> Tailscale -> cloudflared`),
 * push-delivered encrypted route hints, mDNS discovery, and app/network reconnect lifecycle.
 */
export class RouteManager {
  private readonly vault: HostVault;
  private readonly zeroconf: ZeroconfPluginLike;
  private readonly network: NetworkPluginLike;
  private readonly app: AppPluginLike;
  private readonly onReconnectNeeded: (() => void) | undefined;
  private readonly onPresenceChange: ((isActive: boolean) => void) | undefined;
  private readonly now: () => number;

  private readonly mdnsRoutesByHostId = new Map<string, CompanionRouteEndpoint>();
  private readonly failedRoutesUntil = new Map<string, number>();
  private readonly connectedHostIds = new Set<string>();
  private readonly listenerHandles: PluginListenerHandleLike[] = [];
  private started = false;
  private startGeneration = 0;
  private mdnsOpQueue: Promise<void> = Promise.resolve();
  private networkConnected = true;
  private appActive = true;
  private lastConnectedRouteByHostId = new Map<string, ResolvedRouteCandidate>();
  private readonly listeners = new Set<() => void>();

  constructor(options: RouteManagerOptions) {
    this.vault = options.vault;
    this.zeroconf = options.zeroconf;
    this.network = options.network;
    this.app = options.app;
    this.onReconnectNeeded = options.onReconnectNeeded;
    this.onPresenceChange = options.onPresenceChange;
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  isNetworkConnected(): boolean {
    return this.networkConnected;
  }

  isAppActive(): boolean {
    return this.appActive;
  }

  getDiscoveredMdnsRoute(hostId: string): CompanionRouteEndpoint | null {
    return this.mdnsRoutesByHostId.get(hostId) ?? null;
  }

  private enqueueMdnsOp<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.mdnsOpQueue.then(fn, fn);
    this.mdnsOpQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async removeHandles(handles: readonly PluginListenerHandleLike[]): Promise<void> {
    for (const handle of handles) {
      try {
        await handle.remove();
      } catch {
        // ignore listener removal errors
      }
    }
  }

  private async acquireListenerHandles(
    registrations: readonly (() => PluginListenerHandleLike | Promise<PluginListenerHandleLike>)[],
  ): Promise<PluginListenerHandleLike[]> {
    const settled = await Promise.allSettled(
      registrations.map((register) => Promise.resolve().then(register)),
    );
    const handles: PluginListenerHandleLike[] = [];
    let firstError: { readonly value: unknown } | null = null;
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        handles.push(outcome.value);
      } else if (firstError === null) {
        firstError = { value: outcome.reason };
      }
    }
    if (firstError !== null) {
      await this.removeHandles(handles);
      throw firstError.value;
    }
    return handles;
  }

  /** Queries initial network connectivity and foreground state before first socket mount. */
  async syncInitialState(): Promise<void> {
    const [nextNetworkConnected, nextAppActive] = await Promise.all([
      this.network
        .getStatus()
        .then((netStatus) => netStatus.connected)
        .catch(() => true),
      (this.app.getState?.() ?? Promise.resolve(undefined))
        .then((appState) => (appState ? appState.isActive : this.appActive))
        .catch(() => true),
    ]);
    const prevNetworkConnected = this.networkConnected;
    const prevAppActive = this.appActive;
    this.networkConnected = nextNetworkConnected;
    this.appActive = nextAppActive;
    if (nextAppActive !== prevAppActive) {
      this.onPresenceChange?.(nextAppActive);
    }
    if (nextNetworkConnected !== prevNetworkConnected || nextAppActive !== prevAppActive) {
      this.notify();
    }
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    const runGen = this.startGeneration + 1;
    this.startGeneration = runGen;
    this.started = true;

    try {
      const [nextNetworkConnected, nextAppActive] = await Promise.all([
        this.network
          .getStatus()
          .then((netStatus) => netStatus.connected)
          .catch(() => true),
        (this.app.getState?.() ?? Promise.resolve(undefined))
          .then((appState) => (appState ? appState.isActive : this.appActive))
          .catch(() => true),
      ]);
      if (!this.started || this.startGeneration !== runGen) {
        return;
      }
      const prevNetworkConnected = this.networkConnected;
      const prevAppActive = this.appActive;
      this.networkConnected = nextNetworkConnected;
      this.appActive = nextAppActive;
      if (nextAppActive !== prevAppActive) {
        this.onPresenceChange?.(nextAppActive);
      }
      if (nextNetworkConnected !== prevNetworkConnected || nextAppActive !== prevAppActive) {
        this.notify();
      }
      if (!this.started || this.startGeneration !== runGen) {
        return;
      }

      const handles = await this.acquireListenerHandles([
        () =>
          this.network.addListener("networkStatusChange", (status) => {
            if (!this.started || this.startGeneration !== runGen) {
              return;
            }
            const wasConnected = this.networkConnected;
            this.networkConnected = status.connected;
            // Network switches (e.g. Cellular -> Home Wi-Fi) invalidate old route failures.
            this.failedRoutesUntil.clear();
            this.notify();
            if (status.connected && !wasConnected) {
              this.reconnectNow();
            } else if (status.connected) {
              this.reconnectNow();
            }
          }),
        () =>
          this.app.addListener("appStateChange", (state) => {
            if (!this.started || this.startGeneration !== runGen) {
              return;
            }
            this.appActive = state.isActive;
            this.onPresenceChange?.(state.isActive);
            this.notify();
            if (state.isActive) {
              this.failedRoutesUntil.clear();
              this.reconnectNow();
            }
          }),
      ]);
      if (!this.started || this.startGeneration !== runGen) {
        await this.removeHandles(handles);
        return;
      }
      this.listenerHandles.push(...handles);
    } catch (err: unknown) {
      if (this.startGeneration === runGen) {
        this.started = false;
        this.startGeneration += 1;
      }
      throw err;
    }

    try {
      await this.startMdnsDiscovery(runGen);
    } catch {
      // Optional mDNS discovery must not tear down required network/app listeners.
    }
  }

  async stop(): Promise<void> {
    this.startGeneration += 1;
    if (!this.started) {
      return;
    }
    this.started = false;
    const handles = this.listenerHandles.splice(0, this.listenerHandles.length);
    const mdnsStop = this.enqueueMdnsOp(async () => {
      try {
        await this.zeroconf.unwatch?.({ type: MDNS_SERVICE_TYPE_DOT, domain: MDNS_DOMAIN });
      } catch {
        // ignore unwatch error
      }
      try {
        await this.zeroconf.stopDiscovery?.({ type: MDNS_SERVICE_TYPE, domain: "local" });
      } catch {
        // ignore stopDiscovery error
      }
    });
    await this.removeHandles(handles);
    await mdnsStop;
  }

  private async startMdnsDiscovery(runGen: number): Promise<void> {
    const handleServiceEvent = (
      action: "added" | "resolved" | "removed",
      service: ZeroconfServicePayload,
    ): void => {
      if (!this.started || this.startGeneration !== runGen) {
        return;
      }
      const hostId = service.txtRecord?.["hostId"]?.trim();
      if (!hostId) {
        return;
      }
      if (action === "removed") {
        if (this.mdnsRoutesByHostId.delete(hostId)) {
          this.notify();
        }
        return;
      }
      const parsed = toMdnsEndpoint(service);
      if (!parsed) {
        return;
      }
      const prev = this.mdnsRoutesByHostId.get(parsed.hostId);
      if (prev?.wsUrl === parsed.endpoint.wsUrl) {
        return;
      }
      this.mdnsRoutesByHostId.set(parsed.hostId, parsed.endpoint);
      this.failedRoutesUntil.delete(`${parsed.hostId}:${parsed.endpoint.wsUrl}`);
      this.notify();

      // If our active host just appeared on LAN mDNS while we were on a remote route, switch up!
      if (this.vault.getActiveHostId() === parsed.hostId) {
        const current = this.lastConnectedRouteByHostId.get(parsed.hostId);
        if (current?.transport !== "local_mdns") {
          this.reconnectNow();
        }
      }
    };

    const addZeroconfListener = this.zeroconf.addListener;
    if (addZeroconfListener) {
      const events: readonly (readonly [
        "serviceFound" | "serviceResolved" | "serviceRemoved",
        "added" | "resolved" | "removed",
      ])[] = [
        ["serviceFound", "added"],
        ["serviceResolved", "resolved"],
        ["serviceRemoved", "removed"],
      ];
      const handles = await this.acquireListenerHandles(
        events.map(
          ([eventName, action]) =>
            () =>
              addZeroconfListener.call(this.zeroconf, eventName, (svc) =>
                handleServiceEvent(action, svc),
              ),
        ),
      );
      if (!this.started || this.startGeneration !== runGen) {
        await this.removeHandles(handles);
        return;
      }
      this.listenerHandles.push(...handles);
    }

    await this.enqueueMdnsOp(async () => {
      if (!this.started || this.startGeneration !== runGen) {
        return;
      }
      if (this.zeroconf.watch) {
        await this.zeroconf.watch({ type: MDNS_SERVICE_TYPE_DOT, domain: MDNS_DOMAIN }, (event) =>
          handleServiceEvent(event.action, event.service),
        );
        if (!this.started || this.startGeneration !== runGen) {
          await this.zeroconf
            .unwatch?.({ type: MDNS_SERVICE_TYPE_DOT, domain: MDNS_DOMAIN })
            .catch(() => {});
        }
      } else if (this.zeroconf.startDiscovery) {
        await this.zeroconf.startDiscovery({ type: MDNS_SERVICE_TYPE, domain: "local" });
        if (!this.started || this.startGeneration !== runGen) {
          await this.zeroconf
            .stopDiscovery?.({ type: MDNS_SERVICE_TYPE, domain: "local" })
            .catch(() => {});
        }
      }
    });
  }

  reconnectNow(): void {
    this.onReconnectNeeded?.();
  }

  setHostConnected(hostId: string, connected: boolean): void {
    if (connected) {
      this.connectedHostIds.add(hostId);
    } else {
      this.connectedHostIds.delete(hostId);
    }
  }

  markRouteFailed(hostId: string, wsUrl: string): void {
    this.failedRoutesUntil.set(`${hostId}:${wsUrl}`, this.now() + ROUTE_FAILURE_COOLDOWN_MS);
    this.notify();
  }

  markRouteSucceeded(hostId: string, candidate: ResolvedRouteCandidate): void {
    this.failedRoutesUntil.delete(`${hostId}:${candidate.wsUrl}`);
    this.lastConnectedRouteByHostId.set(hostId, candidate);
    this.notify();
  }

  clearFailureCooldowns(hostId?: string): void {
    if (!hostId) {
      this.failedRoutesUntil.clear();
      return;
    }
    const prefix = `${hostId}:`;
    for (const key of this.failedRoutesUntil.keys()) {
      if (key.startsWith(prefix)) {
        this.failedRoutesUntil.delete(key);
      }
    }
  }

  getOrderedCandidatesForRoutes(
    hostId: string,
    storedRoutes: readonly CompanionRouteEndpoint[],
    preferredTransport: MobileRouteTransport | "auto" = "auto",
    customRouteUrl?: string,
  ): readonly ResolvedRouteCandidate[] {
    const rawCandidates: ResolvedRouteCandidate[] = [];

    const mdns = this.mdnsRoutesByHostId.get(hostId);
    if (mdns && isValidEndpointForKind(mdns)) {
      rawCandidates.push({
        transport: "local_mdns",
        kind: "lan",
        wsUrl: mdns.wsUrl,
        label: mdns.label || "Local (mDNS)",
        source: "mdns",
      });
    }

    const byKindPriority: readonly CompanionRouteKind[] = ["lan", "tailscale", "cloudflared"];
    for (const kind of byKindPriority) {
      for (const route of storedRoutes) {
        if (route.kind !== kind || !isValidEndpointForKind(route)) {
          continue;
        }
        const transport = toMobileTransport(kind, "stored");
        rawCandidates.push({
          transport,
          kind,
          wsUrl: route.wsUrl,
          label: route.label || defaultLabelForTransport(transport),
          source: "stored",
        });
      }
    }

    if (
      customRouteUrl &&
      (customRouteUrl.startsWith("ws://") || customRouteUrl.startsWith("wss://"))
    ) {
      rawCandidates.push({
        transport: "relay",
        kind: "custom",
        wsUrl: customRouteUrl,
        label: "Custom",
        source: "custom",
      });
    }

    if (preferredTransport !== "auto") {
      rawCandidates.sort((a, b) => {
        const aPref = a.transport === preferredTransport ? 0 : 1;
        const bPref = b.transport === preferredTransport ? 0 : 1;
        return aPref - bPref;
      });
    }

    const candidates: ResolvedRouteCandidate[] = [];
    const seenUrls = new Set<string>();
    for (const candidate of rawCandidates) {
      if (seenUrls.has(candidate.wsUrl)) {
        continue;
      }
      seenUrls.add(candidate.wsUrl);
      candidates.push(candidate);
    }

    return candidates;
  }

  selectBestRouteForHost(host: PairedHostRecord): ResolvedRouteCandidate | null {
    const candidates = this.getOrderedCandidatesForRoutes(
      host.hostId,
      host.routes,
      host.preferredTransport,
      host.customRouteUrl,
    );
    if (candidates.length === 0) {
      return null;
    }
    const nowMs = this.now();
    const isConnected = this.connectedHostIds.has(host.hostId);
    for (const candidate of candidates) {
      const blockedUntil = this.failedRoutesUntil.get(`${host.hostId}:${candidate.wsUrl}`);
      // Do not drop an active healthy fallback connection purely because an unreachable higher-priority
      // route's cooldown elapsed; network switches, app foregrounding, and mDNS discovery clear
      // failedRoutesUntil explicitly when promoting back to LAN.
      const blocked = blockedUntil !== undefined && (nowMs < blockedUntil || isConnected);
      if (!blocked) {
        return candidate;
      }
    }
    // If every candidate is in cooldown, pick the highest priority one to avoid starving.
    return candidates[0] ?? null;
  }

  selectBestRouteForActiveTarget(
    pendingOverride?: PendingPairingSession | null,
  ): ResolvedRouteCandidate | null {
    const pending =
      pendingOverride !== undefined ? pendingOverride : this.vault.getPendingPairing();
    if (pending) {
      const candidates = this.getOrderedCandidatesForRoutes(
        pending.qrPayload.hostId,
        pending.qrPayload.routes,
      );
      const nowMs = this.now();
      for (const candidate of candidates) {
        const blockedUntil = this.failedRoutesUntil.get(
          `${pending.qrPayload.hostId}:${candidate.wsUrl}`,
        );
        if (blockedUntil === undefined || nowMs >= blockedUntil) {
          return candidate;
        }
      }
      return candidates[0] ?? null;
    }
    const host = this.vault.getActiveHost();
    if (!host) {
      return null;
    }
    return this.selectBestRouteForHost(host);
  }

  async applyServerRoutes(
    hostId: string,
    routes: readonly CompanionRouteEndpoint[],
  ): Promise<void> {
    const valid = routes.filter(isValidEndpointForKind);
    await this.vault.updateRoutes(hostId, valid);
    this.notify();
  }

  /**
   * Decrypts a push notification's `encryptedRoutesHint` using the host's stored `routeHintKeyHex`
   * and updates the prioritized routes for `hostId`.
   */
  async applyEncryptedRouteHint(
    hostId: string,
    envelope: RouteHintEnvelopeInput | string,
  ): Promise<readonly CompanionRouteEndpoint[]> {
    const host = this.vault.getHost(hostId);
    if (!host) {
      throw new Error(`Unknown hostId for encryptedRoutesHint: ${hostId}`);
    }
    let parsedEnvelope: RouteHintEnvelopeInput;
    if (typeof envelope === "string") {
      parsedEnvelope = JSON.parse(envelope) as RouteHintEnvelopeInput;
    } else {
      parsedEnvelope = envelope;
    }
    if (
      "hostId" in parsedEnvelope &&
      parsedEnvelope.hostId !== undefined &&
      parsedEnvelope.hostId !== hostId
    ) {
      throw new Error("Route hint envelope hostId mismatch");
    }

    const decrypted = await openRouteHint<unknown>(host.routeHintKeyHex, parsedEnvelope);
    const routes = normalizeRouteList(decrypted);
    await this.vault.updateRoutes(hostId, routes);
    this.clearFailureCooldowns(hostId);
    this.notify();
    if (this.vault.getActiveHostId() === hostId) {
      this.reconnectNow();
    }
    return routes;
  }
}
