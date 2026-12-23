import {
  type DesktopHostConnection,
  type DesktopHostEndpoint,
  type DesktopHostErrorCode,
  type DesktopHostMutationResult,
  LOCAL_DESKTOP_HOST_ID,
  MAX_REMOTE_HOST_CONNECTIONS,
  type UpsertDesktopHostInput,
} from "@anyprojects/contracts";
import type { DesktopHostStore } from "./host-store.js";
import type { LocalPortAllocator } from "./local-port-allocator.js";
import { SshTunnelManager, type SshTunnelStatusUpdate } from "./ssh-tunnel.js";

type Intent = "display" | "explicit";
interface Connection {
  connectionGen: number;
  tunnel: SshTunnelManager | null;
  endpoint: DesktopHostEndpoint;
}

interface HostConnectionOptions {
  readonly store: DesktopHostStore;
  readonly allocator: LocalPortAllocator;
  readonly changed: () => void;
  readonly createTunnel?: (
    changed: (update: SshTunnelStatusUpdate) => void,
    allocator: LocalPortAllocator,
  ) => SshTunnelManager;
}

function failure(code: DesktopHostErrorCode, message: string): DesktopHostMutationResult {
  return { ok: false, code, message };
}

function unavailable(
  hostId: string,
  hostName: string,
  connectionGen: number,
  code?: DesktopHostErrorCode,
): DesktopHostEndpoint {
  return {
    hostId,
    hostName,
    connectionGen,
    isLocal: false,
    wsUrl: null,
    pairingToken: null,
    localToken: null,
    trustedWsOrigins: [],
    allowTailscaleWss: false,
    tunnelState: code ? "error" : "starting",
    ...(code ? { code, errorMessage: "Host credentials are unavailable." } : {}),
  };
}

/** リモートの接続意図はメモリ内だけで保持し、表示先だけを永続化する。 */
export class HostConnectionManager {
  // 予約は同期的に更新し、実際の接続・回収だけをホストごとに直列化する。
  private readonly intents = new Map<string, Intent>();
  private displayReleased: Promise<void> = Promise.resolve();
  private readonly connections = new Map<string, Connection>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly retiring = new Set<string>();
  private readonly removing = new Set<string>();
  private generation = 0;
  private disposal: Promise<void> | null = null;

  constructor(private readonly options: HostConnectionOptions) {}

  private enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(task);
    const cleanup = () => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    };
    const tail = result.then(cleanup, cleanup);
    this.queues.set(id, tail);
    return result;
  }

  list(): DesktopHostConnection[] {
    return Array.from(this.connections, ([hostId, { endpoint, connectionGen }]) => ({
      hostId,
      connectionGen,
      phase: endpoint.code ? "error" : endpoint.wsUrl ? "ready" : "connecting",
      ...(endpoint.code ? { code: endpoint.code } : {}),
    }));
  }

  displayEndpoint(id: string): DesktopHostEndpoint {
    const host = this.options.store.getHost(id);
    if (!host) return unavailable(id, id, 0, "credentials_unavailable");
    const entry = this.connections.get(id);
    return entry ? { ...entry.endpoint, hostName: host.name } : unavailable(id, host.name, 0);
  }

  getHostEndpoint(id: string): DesktopHostEndpoint | null {
    if (!this.intents.has(id)) return null;
    const endpoint = this.displayEndpoint(id);
    return !this.disposal && endpoint.wsUrl && !endpoint.code ? endpoint : null;
  }

  private check(id: string, replacingDisplay = false): DesktopHostMutationResult | null {
    if (this.disposal) return failure("disposed", "Desktop is stopping.");
    if (this.removing.has(id) || !this.options.store.getHost(id))
      return failure("unknown_host", "Unknown host.");
    const occupied = new Set(this.retiring);
    for (const [key, intent] of this.intents) {
      if (!replacingDisplay || intent === "explicit") occupied.add(key);
    }
    if (!occupied.has(id) && occupied.size >= MAX_REMOTE_HOST_CONNECTIONS)
      return failure("connection_limit", "Disconnect another host before connecting.");
    return null;
  }

  async selectHost(id: string): Promise<DesktopHostMutationResult> {
    const { store } = this.options;
    if (this.disposal) return failure("disposed", "Desktop is stopping.");
    if (id !== LOCAL_DESKTOP_HOST_ID) {
      const error = this.check(id, true);
      if (error) return error;
    }
    if (store.getActiveHostId() !== id) {
      const saved = store.selectHost(id);
      if (!saved.ok) return failure("unknown_host", saved.error);
    }
    // 保存と枠の確保を同じ同期区間で行い、旧表示の exit 後に新しい転送を開始する。
    for (const [previous, intent] of this.intents) {
      if (previous === id || intent !== "display") continue;
      this.intents.delete(previous);
      this.displayReleased = Promise.all([
        this.displayReleased,
        this.releaseDisplay(previous),
      ]).then(() => undefined);
    }
    if (id !== LOCAL_DESKTOP_HOST_ID) {
      if (!this.intents.has(id)) this.intents.set(id, "display");
      return this.connect(id, false, this.displayReleased);
    }
    await this.displayReleased;
    return { ok: true, hostId: id };
  }

  private releaseDisplay(id: string): Promise<void> {
    return this.enqueue(id, async () => {
      if (this.options.store.getActiveHostId() !== id && !this.intents.has(id))
        await this.close(id);
    });
  }

  connectHost(id: string): Promise<DesktopHostMutationResult> {
    const error = this.check(id);
    if (error) return Promise.resolve(error);
    const existing = this.intents.has(id);
    this.intents.set(id, "explicit");
    return this.connect(
      id,
      false,
      !existing && this.intents.size === MAX_REMOTE_HOST_CONNECTIONS
        ? this.displayReleased
        : undefined,
    );
  }

  reconnectHost(id: string): Promise<DesktopHostMutationResult> {
    const error = this.check(id);
    if (error) return Promise.resolve(error);
    if (!this.intents.has(id)) return this.connectHost(id);
    return this.connect(id, true);
  }

  private connect(
    id: string,
    restart = false,
    released?: Promise<void>,
  ): Promise<DesktopHostMutationResult> {
    const { store } = this.options;
    // 先にキューへ入った回収だけを待つ。A→B→A でも循環待ちにならない。
    return this.enqueue(id, async () => {
      if (released) await released;
      if (this.disposal) return failure("disposed", "Desktop is stopping.");
      if (this.removing.has(id) || !store.getHost(id))
        return failure("unknown_host", "Unknown host.");
      if (!this.intents.has(id)) return { ok: true, hostId: store.getActiveHostId() };
      let entry = this.connections.get(id);
      if (!entry) {
        entry = { connectionGen: 0, tunnel: null, endpoint: unavailable(id, id, 0) };
        this.connections.set(id, entry);
      }
      if (!restart && entry.connectionGen && !entry.endpoint.code) return { ok: true, hostId: id };
      const gen = ++this.generation;
      entry.connectionGen = gen;
      entry.endpoint = unavailable(id, id, gen);
      const old = entry.tunnel;
      entry.tunnel = null;
      if (old) {
        this.options.changed();
        await old.dispose();
      }
      if (entry.connectionGen !== gen || !this.intents.has(id))
        return { ok: true, hostId: store.getActiveHostId() };
      if (this.disposal || this.removing.has(id)) return failure("disposed", "Host is stopping.");
      const credentials = store.resolveCredentials(id);
      if (!credentials || credentials.credentialState === "unreadable") {
        entry.endpoint = unavailable(id, id, gen, "credentials_unavailable");
        this.options.changed();
        return failure("credentials_unavailable", "Host credentials are unavailable.");
      }
      const { host, token, tokenKind, credentialState } = credentials;
      const pairingToken = tokenKind === "pairing_token" ? token : null;
      const localToken = tokenKind === "local_token" ? token : null;
      if (host.transport.kind === "ws") {
        const { wsUrl } = host.transport;
        entry.endpoint = {
          ...entry.endpoint,
          wsUrl,
          pairingToken,
          localToken,
          trustedWsOrigins: [new URL(wsUrl).origin],
          allowTailscaleWss: true,
          tunnelState: "not_applicable",
        };
        this.options.changed();
      } else {
        const onStateChange = (update: SshTunnelStatusUpdate) => {
          if (
            this.disposal ||
            update.hostId !== id ||
            this.connections.get(id) !== entry ||
            entry.connectionGen !== gen
          )
            return;
          const ready = update.state === "connected" && update.wsUrl !== null;
          entry.endpoint = {
            ...unavailable(id, host.name, gen),
            tunnelState: update.state,
            ...(ready
              ? {
                  wsUrl: update.wsUrl,
                  pairingToken,
                  localToken:
                    localToken ?? (credentialState === "none" ? update.fetchedLocalToken : null),
                }
              : {}),
            ...(update.state === "error"
              ? { code: "tunnel_failed", errorMessage: update.errorMessage ?? "SSH tunnel failed." }
              : {}),
          };
          this.options.changed();
        };
        const { allocator, createTunnel } = this.options;
        entry.tunnel =
          createTunnel?.(onStateChange, allocator) ??
          new SshTunnelManager({ allocator, onStateChange });
        await entry.tunnel.activate(id, host.transport, {
          needAutoLocalToken: credentialState === "none" && host.transport.fetchRemoteLocalToken,
        });
      }
      return { ok: true, hostId: id };
    });
  }

  private async close(id: string): Promise<void> {
    const entry = this.connections.get(id);
    if (!entry) return;
    this.connections.delete(id);
    await entry.tunnel?.dispose();
    this.options.changed();
  }

  disconnectHost(id: string): Promise<DesktopHostMutationResult> {
    const { store } = this.options;
    if (id === LOCAL_DESKTOP_HOST_ID)
      return Promise.resolve(failure("invalid_host", "Cannot disconnect local host."));
    if (!store.getHost(id)) return Promise.resolve(failure("unknown_host", "Unknown host."));
    if (store.getActiveHostId() === id) store.selectHost(LOCAL_DESKTOP_HOST_ID);
    if (this.intents.delete(id)) this.retiring.add(id);
    return this.enqueue(id, async () => {
      try {
        await this.close(id);
      } finally {
        this.retiring.delete(id);
      }
      return { ok: true, hostId: id };
    });
  }

  async upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult> {
    const { store } = this.options;
    const id = input.id?.trim();
    if (this.disposal || (id && this.removing.has(id)))
      return failure("disposed", "Host is stopping.");
    const previous = id ? store.getHost(id) : null;
    const saved = store.upsertHost(input);
    if (!saved.ok) return failure("invalid_host", saved.error);
    const hostId = saved.host.id;
    const entry = this.connections.get(hostId);
    if (
      entry &&
      (previous?.sealedToken !== store.getHost(hostId)?.sealedToken ||
        JSON.stringify(previous?.transport) !== JSON.stringify(saved.host.transport))
    ) {
      entry.connectionGen = ++this.generation;
      entry.endpoint = unavailable(hostId, saved.host.name, entry.connectionGen);
      this.options.changed();
      return this.connect(hostId, true);
    }
    this.options.changed();
    return { ok: true, hostId };
  }

  async removeHost(id: string): Promise<DesktopHostMutationResult> {
    if (id === LOCAL_DESKTOP_HOST_ID) return failure("invalid_host", "Cannot remove local host.");
    if (!this.options.store.getHost(id) || this.removing.has(id))
      return failure("unknown_host", "Unknown host.");
    this.removing.add(id);
    if (this.intents.has(id)) this.retiring.add(id);
    this.intents.delete(id);
    try {
      return await this.enqueue(id, async () => {
        await this.close(id);
        const result = this.options.store.removeHost(id);
        if (!result.ok) return failure("unknown_host", result.error);
        this.options.changed();
        return { ok: true, hostId: this.options.store.getActiveHostId() };
      });
    } finally {
      this.removing.delete(id);
      this.retiring.delete(id);
    }
  }

  dispose(): Promise<void> {
    this.intents.clear();
    this.disposal ??= Promise.all(
      [...new Set([...this.connections.keys(), ...this.queues.keys()])].map((id) =>
        this.enqueue(id, () => this.close(id)),
      ),
    ).then(() => undefined);
    return this.disposal;
  }
}
